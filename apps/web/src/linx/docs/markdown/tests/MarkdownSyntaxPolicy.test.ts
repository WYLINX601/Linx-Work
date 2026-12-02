import { describe, expect, it } from "vite-plus/test";

import { markdownSample } from "../MarkdownSamples.ts";
import { parseMarkdownSource } from "../MarkdownSourceMap.ts";
import {
  blockWritePolicy,
  isProtectedOrOpaqueBlock,
  isSupportedMarkdownImageMimeType,
  MARKDOWN_IMAGE_MIME_TYPES,
  MARKDOWN_WYSIWYG_MAX_FILE_BYTES,
  markdownImageExtension,
  markdownWritability,
} from "../MarkdownSyntaxPolicy.ts";

const SHA = "a".repeat(64);

describe("markdownWritability", () => {
  it("matches the 1 MiB read ceiling", () => {
    expect(MARKDOWN_WYSIWYG_MAX_FILE_BYTES).toBe(1024 * 1024);
  });

  it("allows a complete read with a digest and write scope", () => {
    expect(markdownWritability({ canWriteFiles: true, byteLength: 1024, sha256: SHA })).toEqual({
      writable: true,
      reason: null,
    });
  });

  it("rejects truncated, oversize and digest-less reads", () => {
    expect(
      markdownWritability({ canWriteFiles: true, byteLength: 10, sha256: SHA, truncated: true }),
    ).toEqual({ writable: false, reason: "truncated" });
    expect(
      markdownWritability({ canWriteFiles: true, byteLength: 1024 * 1024 + 1, sha256: SHA }),
    ).toEqual({ writable: false, reason: "too_large" });
    expect(markdownWritability({ canWriteFiles: true, byteLength: 10, sha256: null })).toEqual({
      writable: false,
      reason: "missing_revision",
    });
  });

  it("rejects environments without write access", () => {
    expect(markdownWritability({ canWriteFiles: false, byteLength: 10, sha256: SHA })).toEqual({
      writable: false,
      reason: "no_write_scope",
    });
  });
});

describe("block policy", () => {
  it("marks protected and opaque blocks read-only", () => {
    const document = parseMarkdownSource(markdownSample("agents-controlled").markdown);
    const protectedBlock = document.blocks.find((block) => block.kind === "protected");
    const paragraph = document.blocks.find((block) => block.type === "paragraph");
    if (protectedBlock === undefined || paragraph === undefined) {
      throw new Error("Sample is missing its expected blocks");
    }

    expect(blockWritePolicy(protectedBlock)).toBe("readonly");
    expect(isProtectedOrOpaqueBlock(protectedBlock)).toBe(true);
    expect(blockWritePolicy(paragraph)).toBe("editable");
    expect(isProtectedOrOpaqueBlock(paragraph)).toBe(false);
  });
});

describe("image policy", () => {
  it("accepts the four raster formats and rejects SVG", () => {
    for (const mime of MARKDOWN_IMAGE_MIME_TYPES) {
      expect(isSupportedMarkdownImageMimeType(mime)).toBe(true);
    }
    expect(isSupportedMarkdownImageMimeType("image/svg+xml")).toBe(false);
    expect(isSupportedMarkdownImageMimeType("application/pdf")).toBe(false);
  });

  it("maps MIME types to file extensions", () => {
    expect(markdownImageExtension("image/png")).toBe("png");
    expect(markdownImageExtension("image/jpeg")).toBe("jpg");
    expect(markdownImageExtension("image/webp")).toBe("webp");
    expect(markdownImageExtension("image/gif")).toBe("gif");
  });
});
