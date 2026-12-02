import type { AlignType, Root, RootContent } from "mdast";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { collectInlineHints, type MarkdownInlineHint } from "./MarkdownInlineHints";
import {
  scanProtectedRanges,
  type MarkdownProtectedRange,
  type MarkdownProtectedRangeStatus,
} from "./MarkdownProtectedRanges";

export type MarkdownNewlineStyle = "lf" | "crlf";

export type MarkdownBlockKind = "markdown" | "frontmatter" | "protected" | "opaque";

export interface MarkdownFenceHint {
  readonly marker: "`" | "~";
  readonly length: number;
  readonly info: string;
}

export interface MarkdownTableHint {
  readonly columnCount: number;
  readonly align: ReadonlyArray<AlignType>;
}

export interface MarkdownListHint {
  readonly marker: string;
  readonly ordered: boolean;
}

export interface MarkdownBlockStyleHints {
  readonly newline: MarkdownNewlineStyle;
  readonly fence?: MarkdownFenceHint;
  readonly table?: MarkdownTableHint;
  readonly list?: MarkdownListHint;
}

export interface SourceBlock {
  /** Stable within one parsed base document; edits address blocks by this id. */
  readonly id: string;
  readonly index: number;
  readonly kind: MarkdownBlockKind;
  /** mdast node type, or `protected` / `opaque` for scanner-owned spans. */
  readonly type: string;
  /** UTF-16 offset into `MarkdownSourceDocument.text` (the BOM is excluded). */
  readonly start: number;
  /** UTF-16 end offset, exclusive. */
  readonly end: number;
  readonly raw: string;
  readonly fingerprint: string;
  readonly editable: boolean;
  readonly hints: MarkdownBlockStyleHints;
  readonly inlineHints: ReadonlyArray<MarkdownInlineHint>;
  /** The mdast node for scanner-owned spans is null; ranges own their whole block. */
  readonly ast: RootContent | null;
}

export interface MarkdownSourceDocument {
  /** The original source, BOM included. */
  readonly source: string;
  /** Offset space for every block; the BOM never enters front-end editing text. */
  readonly text: string;
  readonly bom: boolean;
  readonly newline: MarkdownNewlineStyle;
  readonly blocks: ReadonlyArray<SourceBlock>;
  readonly ranges: ReadonlyArray<MarkdownProtectedRange>;
}

const MARKDOWN_PROCESSOR = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkFrontmatter, ["yaml"]);

const HTML_COMMENT = /^<!--[\s\S]*-->$/u;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})([^\n]*)/u;
const LIST_MARKER = /^ {0,3}([-+*]|\d{1,9}[.)])\s/u;

interface NodeSpan {
  readonly node: RootContent;
  readonly start: number;
  readonly end: number;
}

interface MutableRange {
  name: string;
  status: MarkdownProtectedRangeStatus;
  start: number;
  end: number;
}

interface MutableBlock {
  readonly kind: MarkdownBlockKind;
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly editable: boolean;
  readonly hints: MarkdownBlockStyleHints;
  readonly inlineHints: ReadonlyArray<MarkdownInlineHint>;
  readonly ast: RootContent | null;
}

export function parseMarkdownSource(source: string): MarkdownSourceDocument {
  const bom = source.startsWith("\uFEFF");
  const text = bom ? source.slice(1) : source;
  const newline = dominantNewline(text);
  const tree = MARKDOWN_PROCESSOR.parse(text) as Root;
  const spans = topLevelSpans(tree);
  const ranges = expandRangesWithNodes(scanProtectedRanges(text), spans);
  const absorbed = new Set<NodeSpan>();
  for (const range of ranges) {
    for (const span of spans) {
      if (span.end > range.start && span.start < range.end) absorbed.add(span);
    }
  }

  const blocks: MutableBlock[] = [];
  for (const range of ranges) {
    blocks.push(rangeBlock(text, range, newline));
  }
  for (const span of spans) {
    if (!absorbed.has(span)) blocks.push(nodeBlock(text, span, newline));
  }
  blocks.sort((left, right) => left.start - right.start || left.end - right.end);

  const sourceBlocks: SourceBlock[] = blocks.map((block, index) => ({
    id: `block-${index}`,
    index,
    kind: block.kind,
    type: block.type,
    start: block.start,
    end: block.end,
    raw: block.raw,
    fingerprint: fingerprint(block.raw),
    editable: block.editable,
    hints: block.hints,
    inlineHints: block.inlineHints,
    ast: block.ast,
  }));

  return { source, text, bom, newline, blocks: sourceBlocks, ranges };
}

export function findBlockAtOffset(
  doc: MarkdownSourceDocument,
  offset: number,
): SourceBlock | undefined {
  return doc.blocks.find((block) => block.start <= offset && offset < block.end);
}

function topLevelSpans(tree: Root): NodeSpan[] {
  const spans: NodeSpan[] = [];
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (typeof start === "number" && typeof end === "number" && start < end) {
      spans.push({ node, start, end });
    }
  }
  return spans;
}

/**
 * A controlled block can contain several top-level nodes. Expand each range to
 * cover them so the block boundary stays stable, then merge ranges that collide.
 */
function expandRangesWithNodes(
  ranges: ReadonlyArray<MarkdownProtectedRange>,
  spans: ReadonlyArray<NodeSpan>,
): MutableRange[] {
  const expanded: MutableRange[] = ranges.map((range) => ({ ...range }));
  let changed = true;
  while (changed) {
    changed = false;
    for (const range of expanded) {
      for (const span of spans) {
        if (span.end <= range.start || span.start >= range.end) continue;
        if (span.start < range.start || span.end > range.end) {
          range.start = Math.min(range.start, span.start);
          range.end = Math.max(range.end, span.end);
          changed = true;
        }
      }
    }
    expanded.sort((left, right) => left.start - right.start || left.end - right.end);
    for (let index = 0; index < expanded.length - 1; index += 1) {
      const current = expanded[index];
      const next = expanded[index + 1];
      if (!current || !next || next.start >= current.end) continue;
      current.end = Math.max(current.end, next.end);
      if (next.status === "opaque") current.status = "opaque";
      expanded.splice(index + 1, 1);
      index -= 1;
      changed = true;
    }
  }
  return expanded;
}

function rangeBlock(
  text: string,
  range: MutableRange,
  documentNewline: MarkdownNewlineStyle,
): MutableBlock {
  const raw = text.slice(range.start, range.end);
  return {
    kind: range.status,
    type: range.status,
    start: range.start,
    end: range.end,
    raw,
    editable: false,
    hints: { newline: blockNewline(raw, documentNewline) },
    inlineHints: [],
    ast: null,
  };
}

function nodeBlock(
  text: string,
  span: NodeSpan,
  documentNewline: MarkdownNewlineStyle,
): MutableBlock {
  const { node } = span;
  const raw = text.slice(span.start, span.end);
  const htmlComment = node.type === "html" && HTML_COMMENT.test(node.value.trim());
  const kind = blockKind(node, htmlComment);
  const editable = kind === "markdown" || kind === "frontmatter";

  return {
    kind,
    type: htmlComment ? "htmlComment" : node.type,
    start: span.start,
    end: span.end,
    raw,
    editable,
    hints: styleHints(node, raw, documentNewline),
    inlineHints:
      editable && node.type !== "yaml" && node.type !== "code" && node.type !== "html"
        ? collectInlineHints(raw, span.start)
        : [],
    ast: node,
  };
}

function blockKind(node: RootContent, htmlComment: boolean): MarkdownBlockKind {
  if (node.type === "yaml") return "frontmatter";
  if (node.type === "html" && !htmlComment) return "opaque";
  return "markdown";
}

function styleHints(
  node: RootContent,
  raw: string,
  documentNewline: MarkdownNewlineStyle,
): MarkdownBlockStyleHints {
  const hints: MarkdownBlockStyleHints = { newline: blockNewline(raw, documentNewline) };
  if (node.type === "code") {
    const fence = fenceHint(raw);
    return fence ? { ...hints, fence } : hints;
  }
  if (node.type === "table") {
    const align = node.align ?? [];
    return { ...hints, table: { columnCount: align.length, align } };
  }
  if (node.type === "list") {
    const list = listHint(raw);
    return list ? { ...hints, list } : hints;
  }
  return hints;
}

function fenceHint(raw: string): MarkdownFenceHint | undefined {
  const match = FENCE_LINE.exec(raw);
  if (!match?.[1]) return undefined;
  return {
    marker: match[1][0] === "~" ? "~" : "`",
    length: match[1].length,
    info: (match[2] ?? "").trim(),
  };
}

function listHint(raw: string): MarkdownListHint | undefined {
  const match = LIST_MARKER.exec(raw);
  const marker = match?.[1];
  if (!marker) return undefined;
  return { marker, ordered: /^\d/u.test(marker) };
}

/**
 * Restores a textarea's LF-normalized source to the document's newline style.
 * A controlled block keeps its original bytes even in a mixed-line-ending file:
 * normalizing the whole document would rewrite a CRLF block inside an LF file
 * and make an edit outside the block look like damage inside it.
 */
export function normalizeRawSourceLineEndings(base: MarkdownSourceDocument, raw: string): string {
  const lf = raw.replace(/\r\n?/gu, "\n");
  const newline = base.newline === "crlf" ? "\r\n" : "\n";
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  // Locate real controlled blocks in the normalized text with the scanner.
  // A plain byte search would also match an identical sample inside a code
  // fence or prose and rewrite those bytes with the block's CRLF endings.
  const currentRanges = scanProtectedRanges(lf);
  let searchIndex = 0;
  for (const range of scanProtectedRanges(base.text)) {
    const baseRaw = base.text.slice(range.start, range.end);
    const baseLf = baseRaw.replace(/\r\n?/gu, "\n");
    if (baseLf.length === 0) continue;
    const index = currentRanges.findIndex(
      (candidate, candidateIndex) =>
        candidateIndex >= searchIndex &&
        candidate.name === range.name &&
        candidate.status === range.status,
    );
    if (index === -1) continue;
    searchIndex = index + 1;
    const current = currentRanges[index];
    // A user edit inside the block reaches the protected-block guard; the
    // normalizer leaves those bytes alone instead of fabricating a match.
    if (current === undefined || lf.slice(current.start, current.end) !== baseLf) continue;
    replacements.push({ start: current.start, end: current.end, text: baseRaw });
  }

  let output = "";
  let cursor = 0;
  for (const replacement of replacements) {
    output += lf.slice(cursor, replacement.start).replace(/\n/gu, newline);
    output += replacement.text;
    cursor = replacement.end;
  }
  return output + lf.slice(cursor).replace(/\n/gu, newline);
}

function dominantNewline(text: string): MarkdownNewlineStyle {
  let crlf = 0;
  let lf = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "\n") continue;
    if (text[index - 1] === "\r") crlf += 1;
    else lf += 1;
  }
  return crlf > lf ? "crlf" : "lf";
}

function blockNewline(raw: string, fallback: MarkdownNewlineStyle): MarkdownNewlineStyle {
  let crlf = 0;
  let lf = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] !== "\n") continue;
    if (raw[index - 1] === "\r") crlf += 1;
    else lf += 1;
  }
  if (crlf === 0 && lf === 0) return fallback;
  return crlf > lf ? "crlf" : "lf";
}

function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
