import type { JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import { markdownInlineSourceOffsets, markdownInlineTextPrefixLength } from "./MarkdownCodec";
import type { MarkdownEditorSerialization } from "./MarkdownPatchSerializer";

export interface MarkdownSourceRange {
  readonly start: number;
  readonly end: number;
}

interface TopLevelBlock {
  readonly index: number;
  readonly start: number;
  readonly node: ProseMirrorNode;
}

/**
 * Maps a ProseMirror selection to its exact Markdown source range using block
 * and inline positions so duplicate text elsewhere cannot capture the range.
 */
export function markdownSourceRangeForEditorSelection(
  doc: ProseMirrorNode,
  selection: { readonly from: number; readonly to: number },
  serialization: MarkdownEditorSerialization,
  markdown: string,
): MarkdownSourceRange | null {
  if (selection.from === selection.to) return null;
  const start = sourceOffsetForPosition(doc, selection.from, serialization, markdown, "start");
  const end = sourceOffsetForPosition(doc, selection.to, serialization, markdown, "end");
  if (start !== null && end !== null && end > start) return { start, end };
  return blockQuoteRange(doc, selection, serialization, markdown);
}

function sourceOffsetForPosition(
  doc: ProseMirrorNode,
  position: number,
  serialization: MarkdownEditorSerialization,
  markdown: string,
  edge: "start" | "end",
): number | null {
  const block = topLevelBlockAt(doc, position);
  if (block === null) return null;
  const range = serialization.blockRanges[block.index];
  if (range === undefined) return null;
  if (position <= block.start) {
    // An end position on the boundary belongs to the previous block; the next
    // block's range starts after the separator and would swallow it.
    if (edge === "end") {
      const previous = serialization.blockRanges[block.index - 1];
      if (previous !== undefined) return previous.end;
    }
    return range.start;
  }
  if (position >= block.start + block.node.nodeSize) return range.end;

  const source = markdown.slice(range.start, range.end);
  const contentStart = block.start + 1;
  let found: number | null = null;
  let cursor = 0;
  block.node.nodesBetween(0, block.node.content.size, (node, nodePosition) => {
    if (found !== null) return false;
    if (!node.isInline) return true;
    const absolute = contentStart + nodePosition;
    const offsets = markdownInlineSourceOffsets(node.toJSON() as JSONContent);
    const index = source.indexOf(offsets.source, cursor);
    if (index !== -1) cursor = index + offsets.source.length;
    if (node.isText) {
      if (position < absolute || position > absolute + node.nodeSize) return true;
      // A start boundary at the end of this text belongs to the following inline
      // node (for example the inner text of a bold span), not to its trailing edge.
      if (position === absolute + node.nodeSize && edge === "start") return true;
      if (index === -1) return false;
      const prefix = markdownInlineTextPrefixLength(node.text ?? "", position - absolute);
      found = range.start + index + offsets.textStart + prefix;
      return false;
    }
    if (position === absolute) {
      if (index !== -1) found = range.start + index + offsets.textStart;
      return false;
    }
    if (position === absolute + node.nodeSize) {
      if (index !== -1) found = range.start + index + offsets.textEnd;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * Falls back to the occurrence ordinal inside this block only when inline
 * marks prevent exact block-source alignment, never matching other blocks.
 */
function blockQuoteRange(
  doc: ProseMirrorNode,
  selection: { readonly from: number; readonly to: number },
  serialization: MarkdownEditorSerialization,
  markdown: string,
): MarkdownSourceRange | null {
  const block = topLevelBlockAt(doc, selection.from);
  if (block === null) return null;
  if (selection.to > block.start + block.node.nodeSize) return null;
  const range = serialization.blockRanges[block.index];
  if (range === undefined) return null;

  const contentStart = block.start + 1;
  const contentEnd = block.start + block.node.nodeSize - 1;
  const from = Math.max(contentStart, Math.min(selection.from, contentEnd));
  const to = Math.max(from, Math.min(selection.to, contentEnd));
  const quote = doc.textBetween(from, to, "\n");
  if (quote.trim().length === 0) return null;

  const before = doc.textBetween(contentStart, from, "\n");
  const ordinal = countOccurrences(before, quote);
  const source = markdown.slice(range.start, range.end);
  const index = nthOccurrence(source, quote, ordinal);
  if (index === -1) return null;
  return { start: range.start + index, end: range.start + index + quote.length };
}

function topLevelBlockAt(doc: ProseMirrorNode, position: number): TopLevelBlock | null {
  let offset = 0;
  let last: TopLevelBlock | null = null;
  for (let index = 0; index < doc.childCount; index += 1) {
    const node = doc.child(index);
    const end = offset + node.nodeSize;
    if (position >= offset && position < end) return { index, start: offset, node };
    last = { index, start: offset, node };
    offset = end;
  }
  return position === offset ? last : null;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function nthOccurrence(haystack: string, needle: string, ordinal: number): number {
  if (needle.length === 0 || ordinal < 0) return -1;
  let index = -1;
  let from = 0;
  for (let count = 0; count <= ordinal; count += 1) {
    index = haystack.indexOf(needle, from);
    if (index === -1) return -1;
    from = index + needle.length;
  }
  return index;
}
