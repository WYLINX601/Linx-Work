import { LINX_AVATAR_MAX_BYTES, LinxIdentityIcon } from "@t3tools/contracts";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { LinxDependencyMissingError, type LinxResourcePathError } from "./Errors.ts";

const LINX_AVATAR_MAX_DIMENSION = 2048;

const StoredIconJson = Schema.fromJsonString(LinxIdentityIcon);
const decodeStoredIconJson = Schema.decodeUnknownOption(StoredIconJson);
const encodeStoredIconJson = Schema.encodeSync(StoredIconJson);

/** A saved icon that no longer decodes reads as unset instead of failing the whole list. */
export function parseStoredIcon(raw: string | null): LinxIdentityIcon | null {
  if (raw === null) return null;
  try {
    return Option.getOrNull(decodeStoredIconJson(raw));
  } catch {
    return null;
  }
}

export function encodeStoredIcon(icon: LinxIdentityIcon): string {
  return encodeStoredIconJson(icon);
}

export interface AvatarImageFormat {
  readonly extension: "png" | "jpg" | "webp";
  readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
}

const PNG_FORMAT: AvatarImageFormat = { extension: "png", mimeType: "image/png" };
const JPEG_FORMAT: AvatarImageFormat = { extension: "jpg", mimeType: "image/jpeg" };
const WEBP_FORMAT: AvatarImageFormat = { extension: "webp", mimeType: "image/webp" };

const AVATAR_FORMATS: Readonly<Record<string, AvatarImageFormat>> = {
  png: PNG_FORMAT,
  jpg: JPEG_FORMAT,
  webp: WEBP_FORMAT,
};

export function avatarFormatForExtension(extension: string): AvatarImageFormat | null {
  return AVATAR_FORMATS[extension.toLowerCase()] ?? null;
}

function hasMagicPrefix(bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46];
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50];

/**
 * Identifies an avatar by its leading bytes. Clients may not be trusted for a MIME type or
 * file name, and SVG stays out: it can carry script.
 */
export function sniffAvatarImage(bytes: Uint8Array): AvatarImageFormat | null {
  if (bytes.byteLength < 12 || bytes.byteLength > LINX_AVATAR_MAX_BYTES) return null;
  const format = hasMagicPrefix(bytes, PNG_MAGIC)
    ? PNG_FORMAT
    : hasMagicPrefix(bytes, JPEG_MAGIC)
      ? JPEG_FORMAT
      : hasMagicPrefix(bytes, RIFF_MAGIC) && hasMagicPrefix(bytes.subarray(8), WEBP_MAGIC)
        ? WEBP_FORMAT
        : null;
  if (format === null) return null;
  const dimensions = readImageDimensions(bytes);
  return dimensions !== null &&
    dimensions.width >= 1 &&
    dimensions.height >= 1 &&
    dimensions.width <= LINX_AVATAR_MAX_DIMENSION &&
    dimensions.height <= LINX_AVATAR_MAX_DIMENSION
    ? format
    : null;
}

/** Fails a save whose image icon points at bytes that are missing or no longer match. */
export const validateIconForSave = Effect.fn("IdentityIcon.validateForSave")(function* (
  icon: LinxIdentityIcon | null | undefined,
  resources: {
    readonly read: (
      relativePath: string,
    ) => Effect.Effect<Uint8Array, LinxResourcePathError | PlatformError.PlatformError>;
  },
) {
  if (icon?.kind !== "image") return;
  yield* resources.read(icon.assetPath).pipe(
    Effect.mapError(
      () =>
        new LinxDependencyMissingError({
          entity: "avatar",
          id: icon.assetPath,
          category: "avatar-missing",
        }),
    ),
  );
});
