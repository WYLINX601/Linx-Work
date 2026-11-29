import type { EnvironmentId, LinxIdentityIcon } from "@t3tools/contracts";
import { BotIcon, UsersRoundIcon } from "lucide-react";
import { createElement, useState, type ReactNode } from "react";

import { useAssetUrlState } from "../../assets/assetUrls";
import { lucideIconByName } from "../../lib/lucideIconByName";
import { cn } from "../../lib/utils";
import { deriveProjectIdentity } from "../../projectIdentity";
import { projectIconColorClassName } from "../../projectIconColors";

export type LinxIdentityAvatarSize = "xs" | "sm" | "md" | "lg";

const SIZE_CLASS: Record<LinxIdentityAvatarSize, string> = {
  xs: "size-4",
  sm: "size-5",
  md: "size-[22px]",
  lg: "size-11",
};

const GLYPH_CLASS: Record<LinxIdentityAvatarSize, string> = {
  xs: "text-[7px]",
  sm: "text-[9px]",
  md: "text-[10px]",
  lg: "text-sm",
};

const RADIUS_CLASS: Record<LinxIdentityAvatarSize, string> = {
  xs: "rounded-[5px]",
  sm: "rounded-[5px]",
  md: "rounded-[6px]",
  lg: "rounded-xl",
};

/** Resolves only for image icons, so every other icon skips the asset pipeline entirely. */
function LinxIdentityAvatarImage({
  environmentId,
  assetPath,
  fallback,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly assetPath: string;
  readonly fallback: ReactNode;
}) {
  const asset = useAssetUrlState(environmentId, { _tag: "linx-avatar", assetPath });
  // Held per URL, so a re-signed or replaced image gets a fresh chance to load.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = asset._tag === "Success" && asset.url !== failedUrl ? asset.url : null;
  return url === null ? (
    fallback
  ) : (
    <img
      src={url}
      alt=""
      draggable={false}
      className="size-full object-cover"
      onError={() => setFailedUrl(url)}
    />
  );
}

/**
 * An Expert or Suite identity tile. Experts are round and Suites are softly square, so the two
 * read apart at a glance. Missing, broken, or unloadable icons fall back to a deterministic
 * monogram rather than a broken image.
 */
export function LinxIdentityAvatar({
  environmentId,
  icon,
  name,
  entityId,
  kind,
  size = "sm",
  className,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly icon: LinxIdentityIcon | null | undefined;
  readonly name: string | null | undefined;
  /** The stable identity behind the fallback color; a rename must not recolor it. */
  readonly entityId?: string | null | undefined;
  readonly kind: "expert" | "suite";
  readonly size?: LinxIdentityAvatarSize;
  readonly className?: string;
}) {
  const identity = deriveProjectIdentity(
    name?.trim() || entityId || (kind === "suite" ? "suite" : "expert"),
  );
  const colorIdentity = deriveProjectIdentity(
    entityId || name?.trim() || (kind === "suite" ? "suite" : "expert"),
  );
  const color =
    icon !== null && icon !== undefined && icon.kind !== "emoji" && icon.kind !== "image"
      ? icon.color
      : colorIdentity.color;
  const LucideGlyph = icon?.kind === "lucide" ? (lucideIconByName(icon.name) ?? null) : null;

  const glyph: ReactNode =
    icon?.kind === "emoji" ? (
      <span className={cn("leading-none", GLYPH_CLASS[size])}>{icon.emoji}</span>
    ) : LucideGlyph !== null ? (
      createElement(LucideGlyph, {
        className: size === "lg" ? "size-6" : size === "md" ? "size-3.5" : "size-3",
        strokeWidth: 1.75,
      })
    ) : icon?.kind === "monogram" ? (
      <span
        className={cn(
          "font-mono leading-none font-bold",
          GLYPH_CLASS[size],
          projectIconColorClassName(icon.color),
        )}
      >
        {icon.text}
      </span>
    ) : name !== null && name !== undefined && name.trim().length > 0 ? (
      <span className={cn("font-mono leading-none font-bold", GLYPH_CLASS[size])}>
        {identity.monogram}
      </span>
    ) : kind === "suite" ? (
      <UsersRoundIcon className="size-[55%]" strokeWidth={1.75} />
    ) : (
      <BotIcon className="size-[55%]" strokeWidth={1.75} />
    );

  return (
    <span
      aria-hidden="true"
      data-linx-identity-avatar={kind}
      data-linx-identity-size={size}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden bg-muted/50 align-middle select-none",
        "ring-1 ring-inset ring-foreground/10",
        SIZE_CLASS[size],
        kind === "expert" ? "rounded-full" : RADIUS_CLASS[size],
        projectIconColorClassName(color),
        className,
      )}
      style={{ backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)" }}
    >
      {icon?.kind === "image" ? (
        <LinxIdentityAvatarImage
          key={`${environmentId ?? "none"}:${icon.assetPath}`}
          environmentId={environmentId}
          assetPath={icon.assetPath}
          fallback={glyph}
        />
      ) : (
        glyph
      )}
    </span>
  );
}
