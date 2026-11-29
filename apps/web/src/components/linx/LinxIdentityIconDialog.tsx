import type { EnvironmentId, LinxIdentityIcon, ProjectIconColor } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ImagePlusIcon, Trash2Icon } from "lucide-react";
import { createElement, useRef, useState } from "react";

import { m } from "../../i18n/messages";
import {
  filterProjectIconNames,
  firstEmoji,
  isValidProjectMonogram,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLORS,
  projectIconColorClassName,
} from "../../projectIconOptions";
import { cn } from "../../lib/utils";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { uploadAvatar } from "../../state/linx";
import { useAtomCommand } from "../../state/use-atom-command";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { isSupportedAvatarSource, MAX_AVATAR_SOURCE_BYTES } from "./avatarImage";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const DEFAULT_ICON = "bot";
const AVATAR_PIXEL_SIZE = 256;

type IconMode = LinxIdentityIcon["kind"];

function PickerIcon({ name }: { name: string }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { className: "size-5" }) : null;
}

function iconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/** Center-crops to a square and shrinks to 256 px before uploading, so a photo costs kilobytes. */
async function croppedAvatarBase64(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_PIXEL_SIZE;
    canvas.height = AVATAR_PIXEL_SIZE;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("Canvas is unavailable.");
    context.imageSmoothingQuality = "high";
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_PIXEL_SIZE,
      AVATAR_PIXEL_SIZE,
    );
    const toBlob = (type: string) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
    const blob = (await toBlob("image/webp")) ?? (await toBlob("image/png"));
    if (blob === null) throw new Error("The image could not be encoded.");
    return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    bitmap.close();
  }
}

export function LinxIdentityIconDialog({
  environmentId,
  kind,
  name,
  entityId,
  current,
  open,
  onOpenChange,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly kind: "expert" | "suite";
  readonly name: string;
  readonly entityId?: string | null | undefined;
  readonly current: LinxIdentityIcon | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelect: (icon: LinxIdentityIcon | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="w-full sm:w-[32rem]">
        {/* The popup mounts per open, so the draft below starts from `current` each time. */}
        <LinxIdentityIconDialogBody
          environmentId={environmentId}
          kind={kind}
          name={name}
          entityId={entityId}
          current={current}
          onClose={() => onOpenChange(false)}
          onSelect={onSelect}
        />
      </DialogPopup>
    </Dialog>
  );
}

function LinxIdentityIconDialogBody({
  environmentId,
  kind,
  name,
  entityId,
  current,
  onClose,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly kind: "expert" | "suite";
  readonly name: string;
  readonly entityId?: string | null | undefined;
  readonly current: LinxIdentityIcon | null;
  readonly onClose: () => void;
  readonly onSelect: (icon: LinxIdentityIcon | null) => void;
}) {
  const gt = useGT();
  const upload = useAtomCommand(uploadAvatar, { reportFailure: false });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<IconMode>(current?.kind ?? "image");
  const [uploaded, setUploaded] = useState<Extract<LinxIdentityIcon, { kind: "image" }> | null>(
    current?.kind === "image" ? current : null,
  );
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [iconName, setIconName] = useState<string>(
    current?.kind === "lucide" ? current.name : DEFAULT_ICON,
  );
  const [color, setColor] = useState<ProjectIconColor>(
    current?.kind === "lucide" || current?.kind === "monogram" ? current.color : "blue",
  );
  const [letters, setLetters] = useState(current?.kind === "monogram" ? current.text : "");
  const [emoji, setEmoji] = useState(current?.kind === "emoji" ? current.emoji : "💡");
  const [query, setQuery] = useState("");
  const [customEmoji, setCustomEmoji] = useState("");

  const icons = filterProjectIconNames(query);
  const selectedColorClassName = projectIconColorClassName(color);
  const monogram = letters.normalize("NFKC").trim().toUpperCase();
  const validMonogram = isValidProjectMonogram(monogram);
  const preview =
    mode === "image"
      ? uploaded
      : mode === "lucide"
        ? { kind: "lucide" as const, name: iconName, color }
        : mode === "emoji"
          ? { kind: "emoji" as const, emoji }
          : { kind: "monogram" as const, text: validMonogram ? monogram : name.slice(0, 2), color };

  const chooseFile = async (file: File | undefined) => {
    if (file === undefined) return;
    setUploadError(null);
    if (!isSupportedAvatarSource(file)) {
      setUploadError(gt("Choose a PNG, JPEG, or WebP image."));
      return;
    }
    if (file.size > MAX_AVATAR_SOURCE_BYTES) {
      setUploadError(gt("Choose an image smaller than 5 MiB."));
      return;
    }
    setUploading(true);
    try {
      const base64 = await croppedAvatarBase64(file);
      const result = await upload({ environmentId, input: { base64 } });
      if (result._tag === "Failure") {
        setUploadError(gt("The image could not be uploaded."));
      } else {
        setUploaded({ kind: "image", assetPath: result.value.assetPath });
        setMode("image");
      }
    } catch {
      setUploadError(gt("The image could not be read."));
    }
    setUploading(false);
  };

  const save = () => {
    if (mode === "image") {
      if (uploaded === null) {
        setUploadError(gt("Choose an image first."));
        return;
      }
      onSelect(uploaded);
    } else if (mode === "lucide") {
      onSelect({ kind: "lucide", name: iconName, color });
    } else if (mode === "emoji") {
      onSelect({ kind: "emoji", emoji });
    } else {
      if (!validMonogram) return;
      onSelect({ kind: "monogram", text: monogram, color });
    }
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Choose identity icon</T>
        </DialogTitle>
        <DialogDescription>
          <T>Upload a picture or pick an icon, emoji, or initials.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex min-h-0 flex-col">
        <div className="flex items-center gap-4">
          <LinxIdentityAvatar
            environmentId={environmentId}
            icon={preview}
            name={name}
            entityId={entityId}
            kind={kind}
            size="lg"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{name}</div>
            <div className="text-xs text-muted-foreground">
              {kind === "suite" ? gt("Suite identity") : gt("Expert identity")}
            </div>
          </div>
          {current !== null ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                onSelect(null);
                onClose();
              }}
            >
              <Trash2Icon className="size-3.5" />
              <T>Remove</T>
            </Button>
          ) : null}
        </div>

        <ToggleGroup
          aria-label={gt("Icon type")}
          variant="segmented"
          value={[mode]}
          onValueChange={(next) => {
            const value = next[0];
            if (
              value === "image" ||
              value === "lucide" ||
              value === "emoji" ||
              value === "monogram"
            )
              setMode(value);
          }}
        >
          <Toggle value="image">
            <T>Upload image</T>
          </Toggle>
          <Toggle value="lucide">
            <T>Icon</T>
          </Toggle>
          <Toggle value="emoji">
            <T>Emoji</T>
          </Toggle>
          <Toggle value="monogram">
            <T>Initials</T>
          </Toggle>
        </ToggleGroup>

        {mode === "image" ? (
          <div className="space-y-3 py-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                void chooseFile(file);
              }}
            />
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <ImagePlusIcon className="size-3.5" />
                )}
                <T>Choose image</T>
              </Button>
              {uploaded !== null ? (
                <span className="text-xs text-muted-foreground">
                  <T>Uploaded. Save to apply.</T>
                </span>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>PNG, JPEG, or WebP. Cropped to a square and scaled to 256 px.</T>
            </p>
            {uploadError !== null ? (
              <p className="text-xs text-error" role="alert">
                {uploadError}
              </p>
            ) : null}
          </div>
        ) : null}

        {mode !== "emoji" && mode !== "image" ? (
          <div>
            <div className="mb-2 text-xs font-medium text-muted-foreground">
              <T>Color</T>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt("Icon color")}>
              {PROJECT_ICON_COLORS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-label={m(option.label)}
                  aria-pressed={color === option.value}
                  className={cn(
                    "flex size-6 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    color === option.value && "border-foreground/64",
                  )}
                  onClick={() => setColor(option.value)}
                >
                  <span className={cn("size-4 rounded-full", option.swatchClassName)} />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {mode === "lucide" ? (
          <>
            <Input
              type="text"
              role="searchbox"
              value={query}
              aria-label={gt("Search icons")}
              placeholder={gt("Search all icons")}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            <div className="grid max-h-64 grid-cols-8 gap-1 overflow-y-auto p-0.5 sm:grid-cols-10">
              {icons.map((icon) => (
                <button
                  key={icon}
                  type="button"
                  aria-label={iconLabel(icon)}
                  aria-pressed={iconName === icon}
                  className={cn(
                    "flex aspect-square items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    iconName === icon && "border-border bg-accent",
                    selectedColorClassName,
                  )}
                  onClick={() => setIconName(icon)}
                >
                  <PickerIcon name={icon} />
                </button>
              ))}
            </div>
          </>
        ) : mode === "monogram" ? (
          <div className="flex items-center gap-4 py-2">
            <LinxIdentityAvatar
              environmentId={environmentId}
              icon={{ kind: "monogram", text: validMonogram ? monogram : "?", color }}
              name={name}
              entityId={entityId}
              kind={kind}
              size="lg"
            />
            <div className="flex-1 space-y-2">
              <label htmlFor="linx-icon-monogram" className="text-sm font-medium">
                <T>Initials</T>
              </label>
              <Input
                id="linx-icon-monogram"
                value={letters}
                onChange={(event) => setLetters(event.currentTarget.value)}
                aria-invalid={!validMonogram}
                autoComplete="off"
              />
              <p className="text-xs text-muted-foreground">
                <T>One or two letters or numbers.</T>
              </p>
            </div>
          </div>
        ) : mode === "emoji" ? (
          <>
            <div className="grid max-h-64 grid-cols-8 gap-1 overflow-y-auto p-0.5 sm:grid-cols-10">
              {PROJECT_EMOJIS.map((option) => (
                <button
                  key={option.emoji}
                  type="button"
                  aria-label={m(option.label)}
                  aria-pressed={emoji === option.emoji}
                  className={cn(
                    "flex aspect-square items-center justify-center rounded-md border border-transparent text-xl outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    emoji === option.emoji && "border-border bg-accent",
                  )}
                  onClick={() => setEmoji(option.emoji)}
                >
                  {option.emoji}
                </button>
              ))}
            </div>
            <Input
              value={customEmoji}
              aria-label={gt("Custom emoji")}
              placeholder={gt("Paste an emoji")}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setCustomEmoji(value);
                const nextEmoji = firstEmoji(value);
                if (nextEmoji) setEmoji(nextEmoji);
              }}
            />
          </>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button onClick={save} disabled={uploading || (mode === "monogram" && !validMonogram)}>
          <T>Save icon</T>
        </Button>
      </DialogFooter>
    </>
  );
}
