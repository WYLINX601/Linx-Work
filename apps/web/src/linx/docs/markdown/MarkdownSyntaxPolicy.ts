import type { SourceBlock } from "./MarkdownSourceMap";

/** Documents above this size stay out of the WYSIWYG writer, matching the 1 MiB read default. */
export const MARKDOWN_WYSIWYG_MAX_FILE_BYTES = 1024 * 1024;

export const MARKDOWN_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type MarkdownImageMimeType = (typeof MARKDOWN_IMAGE_MIME_TYPES)[number];

export type MarkdownReadOnlyReason =
  | "no_write_scope"
  | "too_large"
  | "missing_revision"
  | "truncated";

export interface MarkdownWritability {
  readonly writable: boolean;
  readonly reason: MarkdownReadOnlyReason | null;
}

/**
 * A document becomes writable only when the environment can write, the read was
 * complete, and the server supplied the digest that anchors CAS saves.
 */
export function markdownWritability(input: {
  readonly canWriteFiles: boolean;
  readonly byteLength: number;
  readonly sha256: string | null;
  readonly truncated?: boolean;
}): MarkdownWritability {
  if (input.truncated === true) return { writable: false, reason: "truncated" };
  if (input.byteLength > MARKDOWN_WYSIWYG_MAX_FILE_BYTES) {
    return { writable: false, reason: "too_large" };
  }
  if (input.sha256 === null) return { writable: false, reason: "missing_revision" };
  if (!input.canWriteFiles) return { writable: false, reason: "no_write_scope" };
  return { writable: true, reason: null };
}

export function isSupportedMarkdownImageMimeType(mimeType: string): boolean {
  return (MARKDOWN_IMAGE_MIME_TYPES as ReadonlyArray<string>).includes(mimeType.toLowerCase());
}

export function markdownImageExtension(mimeType: MarkdownImageMimeType): string {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
  }
}

/**
 * Protected and opaque blocks never produce a write patch. The editor renders
 * them as read-only atoms; the raw-source guard enforces the same rule.
 */
export function blockWritePolicy(block: SourceBlock): "editable" | "readonly" {
  return block.editable ? "editable" : "readonly";
}

export function isProtectedOrOpaqueBlock(block: SourceBlock): boolean {
  return block.kind === "protected" || block.kind === "opaque";
}
