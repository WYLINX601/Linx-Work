export const MAX_AVATAR_SOURCE_BYTES = 5 * 1024 * 1024;

const SUPPORTED_AVATAR_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/** The editor refuses other formats before decoding them into an accepted one. */
export function isSupportedAvatarSource(file: { readonly type: string }): boolean {
  return SUPPORTED_AVATAR_MIME_TYPES.has(file.type);
}
