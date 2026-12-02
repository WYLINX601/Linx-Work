import type { JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import { markdownInlineSourceOffsets, markdownInlineTextPrefixLength } from "./MarkdownCodec";
import type { MarkdownEditorSerialization } from "./MarkdownPatchSerializer";
import { parseMarkdownSource } from "./MarkdownSourceMap";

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
  const visibleRanges = visibleTextRanges(source);
  let found: number | null = null;
  let cursor = 0;
  block.node.nodesBetween(0, block.node.content.size, (node, nodePosition) => {
    if (found !== null) return false;
    if (!node.isInline) return true;
    const absolute = contentStart + nodePosition;
    const json = node.toJSON() as JSONContent;
    const offsets = markdownInlineSourceOffsets(json);
    if (node.isText) {
      // Matching only inside mdast text nodes keeps a link destination such as
      // `(same)` from capturing a selection whose visible text quotes `same`.
      const needle = offsets.source.slice(offsets.textStart, offsets.textEnd);
      const index = visibleIndexOf(source, needle, cursor, visibleRanges);
      if (index !== -1) cursor = index + needle.length;
      if (position < absolute || position > absolute + node.nodeSize) return true;
      // A start boundary at the end of this text belongs to the following inline
      // node (for example the inner text of a bold span), not to its trailing edge.
      if (position === absolute + node.nodeSize && edge === "start") return true;
      if (index === -1) return false;
      const prefix = markdownInlineTextPrefixLength(json, position - absolute);
      found = range.start + index + prefix;
      return false;
    }
    // A marked inline atom may share delimiters with neighboring text.
    let spelling = offsets.source;
    let index = source.indexOf(spelling, cursor);
    if (index === -1 && node.marks.length > 0) {
      spelling = markdownInlineSourceOffsets({ ...json, marks: [] }).source;
      index = source.indexOf(spelling, cursor);
    }
    if (index !== -1) cursor = index + spelling.length;
    if (position === absolute) {
      if (index !== -1) found = range.start + index + offsets.textStart;
      return false;
    }
    if (position === absolute + node.nodeSize) {
      if (index !== -1) found = range.start + index + spelling.length;
      return false;
    }
    return true;
  });
  return found;
}

/** The first occurrence of `needle` wholly inside one of the visible text ranges. */
function visibleIndexOf(
  source: string,
  needle: string,
  from: number,
  ranges: ReadonlyArray<TextRange>,
): number {
  if (needle.length === 0) return -1;
  for (const range of ranges) {
    const start = Math.max(from, range.start);
    if (start + needle.length > range.end) continue;
    const index = source.indexOf(needle, start);
    if (index !== -1 && index + needle.length <= range.end) return index;
  }
  return -1;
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
  const index = nthOccurrenceInVisibleText(source, quote, ordinal);
  if (index === -1) return null;
  return { start: range.start + index, end: range.start + index + quote.length };
}

interface TextRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Source ranges of the block's mdast visible text nodes. Searching inside them skips
 * link and image destinations and the syntax delimiters around marks, so a
 * link target such as `(second)` can never capture a selection whose visible
 * text quoted `__second__`.
 */
export function visibleTextRanges(source: string): TextRange[] {
  const ranges: TextRange[] = [];
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    const candidate = node as {
      readonly type?: string;
      readonly position?: {
        readonly start?: { readonly offset?: number };
        readonly end?: { readonly offset?: number };
      };
      readonly children?: ReadonlyArray<unknown>;
    };
    const start = candidate.position?.start?.offset;
    const end = candidate.position?.end?.offset;
    if (
      (candidate.type === "text" || candidate.type === "inlineCode") &&
      typeof start === "number" &&
      typeof end === "number"
    ) {
      ranges.push({ start, end });
      return;
    }
    if (candidate.type === "code" && typeof start === "number" && typeof end === "number") {
      // The editor renders a code block's body, not its fence lines; a selection
      // inside the block must search the body bytes rather than the whole node.
      const body = fencedCodeBodyRange(source, start, end);
      if (body !== null) ranges.push(body);
      return;
    }
    for (const child of candidate.children ?? []) visit(child);
  };
  for (const block of parseMarkdownSource(source).blocks) {
    if (block.ast !== null) visit(block.ast);
  }
  return ranges;
}

/** The body bytes of a fenced code node, excluding its opening and closing fences. */
function fencedCodeBodyRange(source: string, start: number, end: number): TextRange | null {
  const raw = source.slice(start, end);
  const firstNewline = raw.indexOf("\n");
  if (firstNewline === -1) return null;
  const opening = raw.slice(0, firstNewline).replace(/\r$/u, "");
  const openingMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(opening);
  const marker = openingMatch?.[1];
  if (!marker) return null;
  if (marker[0] === "`" && (openingMatch[2] ?? "").includes("`")) return null;

  const lastNewline = raw.lastIndexOf("\n");
  const hasClosingLine = lastNewline > firstNewline;
  const closing = hasClosingLine ? raw.slice(lastNewline + 1).replace(/\r$/u, "") : "";
  const closingMatch = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(closing);
  const closes =
    hasClosingLine &&
    closingMatch?.[1] !== undefined &&
    closingMatch[1][0] === marker[0] &&
    closingMatch[1].length >= marker.length;
  // An unclosed fence that ends the file right after one newline still has a body:
  // `[firstNewline + 1, nodeEnd)` is every byte after the opening fence line.
  const bodyEnd = closes ? start + lastNewline : end;
  const bodyStart = start + firstNewline + 1;
  return bodyEnd > bodyStart ? { start: bodyStart, end: bodyEnd } : null;
}

/** How many times `quote` starts inside visible text before `beforeOffset`. */
export function visibleTextOrdinalBefore(
  source: string,
  quote: string,
  beforeOffset: number,
  ranges: ReadonlyArray<TextRange> = visibleTextRanges(source),
): number {
  if (quote.length === 0) return 0;
  let count = 0;
  for (const range of ranges) {
    if (range.start >= beforeOffset) break;
    let from = range.start;
    while (from + quote.length <= range.end) {
      const index = source.indexOf(quote, from);
      if (index === -1 || index + quote.length > range.end || index >= beforeOffset) break;
      count += 1;
      // Overlapping occurrences: the editor side advances one character at a
      // time, so a repeated character run ("aaaa" quoting "aa") must count the
      // same way on both sides or the highlight lands on the wrong pair.
      from = index + 1;
    }
  }
  return count;
}

/** Whether the quote at `offset` lies inside visible text rather than link syntax. */
export function visibleTextContains(
  ranges: ReadonlyArray<TextRange>,
  offset: number,
  length: number,
): boolean {
  return ranges.some((range) => offset >= range.start && offset + length <= range.end);
}

function nthOccurrenceInVisibleText(source: string, quote: string, ordinal: number): number {
  if (quote.length === 0 || ordinal < 0) return -1;
  let count = 0;
  for (const range of visibleTextRanges(source)) {
    let from = range.start;
    while (from + quote.length <= range.end) {
      const index = source.indexOf(quote, from);
      if (index === -1 || index + quote.length > range.end) break;
      if (count === ordinal) return index;
      count += 1;
      from = index + quote.length;
    }
  }
  return -1;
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
