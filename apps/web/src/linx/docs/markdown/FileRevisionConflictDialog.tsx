import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import { msg } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { m } from "~/i18n/messages";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { cn } from "~/lib/utils";

export interface FileRevisionConflictDialogProps {
  readonly open: boolean;
  readonly filePath: string;
  /** The last revision both sides started from. */
  readonly baseContents: string;
  readonly localContents: string;
  readonly diskContents: string;
  /** Explains a disk version that is missing, still loading, or unreadable. */
  readonly notice?: string | null;
  /** A disk version that could not be read must not be adopted. */
  readonly adoptDisabled?: boolean;
  readonly onAdoptDisk: () => void | Promise<void>;
  readonly onKeepLocal: () => void | Promise<void>;
  /** Resolves false when the copy could not be created (for example it exists). */
  readonly onSaveCopy: (copyPath: string) => void | Promise<boolean>;
}

type Comparison = "local" | "disk";

/**
 * Three-way conflict view. Every action is explicit: the dialog never closes
 * itself and never merges, so a remote edit is never silently overwritten.
 */
export function FileRevisionConflictDialog({
  open,
  filePath,
  baseContents,
  localContents,
  diskContents,
  notice = null,
  adoptDisabled = false,
  onAdoptDisk,
  onKeepLocal,
  onSaveCopy,
}: FileRevisionConflictDialogProps) {
  const theme = useRenderedAppearance();
  const [comparison, setComparison] = useState<Comparison>("local");
  const [copyPath, setCopyPath] = useState(() => suggestConflictCopyPath(filePath));
  const [busy, setBusy] = useState<"adopt" | "keep" | "copy" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const showDiskComparison = comparison === "disk" && !adoptDisabled;
  const diff = open
    ? parseDiffFromFile(
        { name: filePath, contents: baseContents },
        {
          name: filePath,
          contents: showDiskComparison ? diskContents : localContents,
        },
      )
    : null;

  const run = async (action: "adopt" | "keep" | "copy", task: () => void | Promise<unknown>) => {
    if (busy !== null) return;
    setBusy(action);
    setError(null);
    await Promise.resolve()
      .then(task)
      .finally(() => {
        setBusy(null);
      });
  };

  const handleSaveCopy = () =>
    run("copy", async () => {
      const saved = await onSaveCopy(copyPath.trim());
      if (!saved) {
        setError(m(msg("The copy could not be created. Choose another file name and try again.")));
      }
    });

  return (
    <Dialog open={open} onOpenChange={() => undefined}>
      <DialogPopup className="max-w-5xl" data-linx-conflict-dialog>
        <DialogHeader>
          <DialogTitle>{m(msg("This document changed on disk"))}</DialogTitle>
          <DialogDescription>
            {m(
              msg(
                "Your local edits and the file on disk both changed since the last save. Pick which version to keep; nothing is merged automatically.",
              ),
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="min-h-0">
          <div className="flex flex-col gap-3">
            {notice === null ? null : (
              <p role="status" className="text-xs text-muted-foreground">
                {notice}
              </p>
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={showDiskComparison ? "ghost" : "secondary"}
                aria-pressed={!showDiskComparison}
                onClick={() => setComparison("local")}
              >
                {m(msg("Local changes"))}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={showDiskComparison ? "secondary" : "ghost"}
                aria-pressed={showDiskComparison}
                disabled={adoptDisabled}
                onClick={() => setComparison("disk")}
              >
                {m(msg("Disk version"))}
              </Button>
              <span className="ml-auto max-w-64 truncate text-xs text-muted-foreground">
                {filePath}
              </span>
            </div>
            <div className={cn("max-h-[45vh] overflow-auto rounded-lg border border-border")}>
              {diff === null ? null : (
                <FileDiff
                  fileDiff={diff}
                  options={{
                    diffStyle: "unified",
                    disableFileHeader: true,
                    theme: resolveDiffThemeName(theme),
                    preferredHighlighter: PREFERRED_HIGHLIGHTER,
                  }}
                />
              )}
            </div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="shrink-0">{m(msg("Copy path"))}</span>
              <Input
                value={copyPath}
                onChange={(event) => setCopyPath(event.target.value)}
                aria-label={m(msg("Copy path"))}
              />
            </label>
            {error === null ? null : (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy !== null || adoptDisabled}
            onClick={() => void run("adopt", onAdoptDisk)}
          >
            {m(msg("Use disk version"))}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy !== null}
            onClick={() => void run("keep", onKeepLocal)}
          >
            {m(msg("Keep local version"))}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy !== null}
            onClick={() => void handleSaveCopy()}
          >
            {m(msg("Save a copy"))}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** `notes/today.md` → `notes/today (conflict copy).md`. */
export function suggestConflictCopyPath(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const directory = slash === -1 ? "" : relativePath.slice(0, slash + 1);
  const fileName = slash === -1 ? relativePath : relativePath.slice(slash + 1);
  const dot = fileName.lastIndexOf(".");
  const stem = dot <= 0 ? fileName : fileName.slice(0, dot);
  const extension = dot <= 0 ? "" : fileName.slice(dot);
  return `${directory}${stem} (conflict copy)${extension}`;
}
