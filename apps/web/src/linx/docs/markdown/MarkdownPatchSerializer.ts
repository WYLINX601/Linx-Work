import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";

import type { MarkdownSourceDocument, SourceBlock } from "./MarkdownSourceMap";

// @effect-diagnostics-next-line extendsNativeError:off -- Pure codec; this error never crosses an Effect failure channel.
export class ReadonlyMarkdownBlockError extends Error {
  readonly blockId: string;

  constructor(blockId: string) {
    super(`Markdown block is read-only: ${blockId}`);
    this.name = "ReadonlyMarkdownBlockError";
    this.blockId = blockId;
  }
}

export interface MarkdownBlockEdit {
  readonly blockId: string;
  /** Replacement source for that block only. Untouched text keeps its bytes. */
  readonly text: string;
}

export interface MarkdownTableCellEdit {
  /** 0 is the header row; body rows start at 1. */
  readonly row: number;
  readonly column: number;
  readonly text: string;
}

interface TableCellSlice {
  readonly start: number;
  readonly end: number;
}

interface TableRowSlices {
  readonly cells: ReadonlyArray<TableCellSlice>;
}

/**
 * Splices edited blocks into the original source. Everything outside an edited
 * block, including whitespace between blocks and the BOM, comes from the
 * original text, so untouched blocks cannot drift.
 */
export function serializeMarkdownDocument(
  doc: MarkdownSourceDocument,
  edits: ReadonlyArray<MarkdownBlockEdit> = [],
): string {
  if (edits.length === 0) return doc.source;

  const byId = new Map(doc.blocks.map((block) => [block.id, block]));
  const resolved = edits.map((edit) => {
    const block = byId.get(edit.blockId);
    if (!block) throw new Error(`Unknown markdown block: ${edit.blockId}`);
    if (!block.editable) throw new ReadonlyMarkdownBlockError(edit.blockId);
    return { block, text: withBlockNewline(block, edit.text) };
  });
  resolved.sort((left, right) => left.block.start - right.block.start);

  let cursor = 0;
  let output = "";
  for (const { block, text } of resolved) {
    if (block.start < cursor) {
      throw new Error(`Overlapping markdown block edits at ${block.id}`);
    }
    output += doc.text.slice(cursor, block.start) + text;
    cursor = block.end;
  }
  output += doc.text.slice(cursor);
  return `${doc.bom ? "\uFEFF" : ""}${output}`;
}

/** Rebuilds one GFM table block with a single cell replaced. */
export function editMarkdownTableCell(block: SourceBlock, edit: MarkdownTableCellEdit): string {
  if (block.type !== "table" || !block.hints.table) {
    throw new Error(`Block is not a GFM table: ${block.id}`);
  }
  if (/[\r\n]/u.test(edit.text)) {
    throw new Error("A table cell cannot contain a line break");
  }

  const lines = block.raw.split(/\r?\n/u);
  const lineIndex = edit.row === 0 ? 0 : edit.row + 1;
  const line = lines[lineIndex];
  if (line === undefined) throw new Error(`Table row out of range: ${edit.row}`);

  const row = tableRowSlices(line);
  const cell = row.cells[edit.column];
  if (!cell) throw new Error(`Table column out of range: ${edit.column}`);

  const current = line.slice(cell.start, cell.end);
  const leading = /^\s*/u.exec(current)?.[0] ?? "";
  const trailing = /\s*$/u.exec(current)?.[0] ?? "";
  const replacement = `${leading}${escapeTableCellText(edit.text)}${trailing}`;
  lines[lineIndex] = line.slice(0, cell.start) + replacement + line.slice(cell.end);

  return lines.join(block.hints.newline === "crlf" ? "\r\n" : "\n");
}

/** Rebuilds a fenced code block, keeping its fence character, length, and info string. */
export function replaceCodeBlockContent(block: SourceBlock, content: string): string {
  const fence = block.hints.fence;
  if (block.type !== "code" || !fence) {
    throw new Error(`Block is not a fenced code block: ${block.id}`);
  }

  const newline = block.hints.newline === "crlf" ? "\r\n" : "\n";
  const normalized = content.replace(/\r\n|\n/gu, newline);
  for (const line of normalized.split("\n")) {
    const candidate = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (closesFence(candidate, fence.marker, fence.length)) {
      throw new Error("Code content closes the fence early");
    }
  }

  const open = `${fence.marker.repeat(fence.length)}${fence.info}`;
  const close = fence.marker.repeat(fence.length);
  const body = normalized === "" ? "" : `${normalized}${newline}`;
  return `${open}${newline}${body}${close}`;
}

/**
 * Single-click task toggle. The single-character edit stays in the shared
 * helper used by native checkbox taps, so the document needs no block rewrite.
 */
export function applyTaskCheckbox(
  doc: MarkdownSourceDocument,
  blockId: string,
  checked: boolean,
): string {
  const block = doc.blocks.find((candidate) => candidate.id === blockId);
  if (!block) throw new Error(`Unknown markdown block: ${blockId}`);
  if (!block.editable) return doc.source;

  const offset = taskMarkerOffset(block);
  if (offset === null) return doc.source;

  const text = setMarkdownTaskChecked(doc.text, block.start + offset, checked);
  if (text === doc.text) return doc.source;
  return `${doc.bom ? "\uFEFF" : ""}${text}`;
}

function taskMarkerOffset(block: SourceBlock): number | null {
  const match = /^[ \t]*(?:[-+*]|\d{1,9}[.)])\s+(\[[ xX]\])/mu.exec(block.raw);
  if (!match?.[1] || match.index === undefined) return null;
  return match.index + match[0].length - match[1].length;
}

function withBlockNewline(block: SourceBlock, text: string): string {
  if (text === block.raw) return block.raw;
  // Frontmatter keeps byte-identical sibling lines (including mixed line endings) from its own codec.
  if (block.kind === "frontmatter") return text;
  return block.hints.newline === "crlf"
    ? text.replace(/\r\n|\n/gu, "\r\n")
    : text.replace(/\r\n/gu, "\n");
}

function tableRowSlices(line: string): TableRowSlices {
  const boundaries = tableBoundaries(line);
  const segments: TableCellSlice[] = [];
  let from = 0;
  for (const boundary of boundaries) {
    segments.push({ start: from, end: boundary });
    from = boundary + 1;
  }
  segments.push({ start: from, end: line.length });

  const first = boundaries[0];
  if (first !== undefined && line.slice(0, first).trim() === "") segments.shift();
  const last = boundaries.at(-1);
  if (last !== undefined && line.slice(last + 1).trim() === "") segments.pop();
  return { cells: segments };
}

/**
 * Pipe positions outside backslash escapes. GFM splits a row on every unescaped
 * pipe, including one inside a code span, so tracking backticks here would let a
 * pair of literal backticks across two cells swallow a column separator. An even
 * run of backslashes leaves the pipe unescaped; only an odd run escapes it.
 */
function tableBoundaries(line: string): number[] {
  const boundaries: number[] = [];
  let backslashes = 0;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === "|" && backslashes % 2 === 0) boundaries.push(index);
    backslashes = 0;
  }
  return boundaries;
}

/**
 * Escapes the pipes a table cell would otherwise split. A pipe preceded by an even
 * run of backslashes is still a separator (the backslashes encode literals), so it
 * needs one more backslash; only an odd run already escapes it.
 */
export function escapeTableCellText(text: string): string {
  let output = "";
  let backslashes = 0;
  for (const character of text) {
    if (character === "\\") {
      backslashes += 1;
      output += character;
      continue;
    }
    if (character === "|" && backslashes % 2 === 0) output += "\\|";
    else output += character;
    backslashes = 0;
  }
  return output;
}

function closesFence(line: string, marker: "`" | "~", length: number): boolean {
  const trimmed = line.replace(/^ {0,3}/u, "").trimEnd();
  if (trimmed.length < length) return false;
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== marker) return false;
  }
  return true;
}

export interface MarkdownEditorBlockSnapshot {
  /** The base block this editor node came from; null marks a block the user added. */
  readonly blockId: string | null;
  /** Serialized replacement; ignored when the node is unchanged. */
  readonly markdown: string;
  readonly changed: boolean;
}

export interface MarkdownEditorBlockRange {
  readonly blockId: string | null;
  /** UTF-16 offsets into the serialized text, BOM excluded. */
  readonly start: number;
  readonly end: number;
}

export interface MarkdownEditorSerialization {
  readonly markdown: string;
  readonly blockRanges: ReadonlyArray<MarkdownEditorBlockRange>;
}

interface SpliceOperation {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Rewrites the source from a whole-editor snapshot. Every unchanged original
 * block is copied from the base source (its raw bytes, including the whitespace
 * between blocks); only changed, removed, and added blocks are spliced.
 */
export function serializeMarkdownEditor(
  doc: MarkdownSourceDocument,
  snapshots: ReadonlyArray<MarkdownEditorBlockSnapshot>,
): MarkdownEditorSerialization {
  validateReadonlyEditorBlocks(doc, snapshots);
  const byId = new Map(doc.blocks.map((block) => [block.id, block]));
  const present = new Set<string>();
  const emittedText: string[] = [];
  const operations: SpliceOperation[] = [];

  for (const snapshot of snapshots) {
    if (snapshot.blockId === null) {
      emittedText.push(withDocumentNewline(doc, snapshot.markdown));
      continue;
    }
    const block = byId.get(snapshot.blockId);
    if (block === undefined) {
      // A block pasted from another document still carries that document's id.
      // Treat it as a new block instead of failing the whole save.
      emittedText.push(withDocumentNewline(doc, snapshot.markdown));
      continue;
    }
    if (snapshot.changed && !block.editable) throw new ReadonlyMarkdownBlockError(snapshot.blockId);
    present.add(block.id);
    const text = withBlockNewline(block, snapshot.markdown);
    if (snapshot.changed && text !== block.raw) {
      operations.push({ start: block.start, end: block.end, text });
      emittedText.push(text);
    } else {
      emittedText.push(block.raw);
    }
  }

  // Consecutive removed blocks become one deletion run: two block-size splices that meet
  // inside the same separator would otherwise overlap and abort the save.
  let missingRun: SourceBlock[] = [];
  const flushMissingRun = () => {
    if (missingRun.length === 0) return;
    const first = missingRun[0];
    const last = missingRun[missingRun.length - 1];
    if (first === undefined || last === undefined) {
      missingRun = [];
      return;
    }
    let start = first.start;
    let end = last.end;
    const next = doc.blocks[last.index + 1];
    const previous = doc.blocks[first.index - 1];
    if (next !== undefined) {
      end = next.start;
    } else if (previous !== undefined) {
      start = previous.end;
    }
    operations.push({ start, end, text: "" });
    missingRun = [];
  };
  for (const block of doc.blocks) {
    if (!present.has(block.id)) {
      missingRun.push(block);
      continue;
    }
    flushMissingRun();
  }
  flushMissingRun();

  // New blocks (and blocks whose foreign id is not in the base) attach after the
  // nearest preceding original block, so their position survives edits to others.
  const insertions = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const snapshot of snapshots) {
    if (snapshot.blockId !== null && byId.has(snapshot.blockId)) {
      anchor = snapshot.blockId;
      continue;
    }
    const group = insertions.get(anchor) ?? [];
    group.push(withDocumentNewline(doc, snapshot.markdown));
    insertions.set(anchor, group);
  }
  const blockSep = doc.newline === "crlf" ? "\r\n\r\n" : "\n\n";
  for (const [anchorId, texts] of insertions) {
    const joined = texts.join(blockSep);
    if (anchorId === null) {
      if (joined.length === 0) continue;
      operations.push({
        start: 0,
        end: 0,
        text: doc.text.length === 0 ? joined : `${joined}${blockSep}`,
      });
      continue;
    }
    const block = byId.get(anchorId);
    if (block === undefined) continue;
    operations.push({ start: block.end, end: block.end, text: `${blockSep}${joined}` });
  }

  operations.sort((left, right) => left.start - right.start || left.end - right.end);
  let output = "";
  let cursor = 0;
  for (const operation of operations) {
    if (operation.start < cursor) {
      throw new Error(`Overlapping markdown editor edits at ${operation.start}`);
    }
    output += doc.text.slice(cursor, operation.start) + operation.text;
    cursor = Math.max(cursor, operation.end);
  }
  output += doc.text.slice(cursor);

  const blockRanges: MarkdownEditorBlockRange[] = [];
  let searchFrom = 0;
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index];
    const text = emittedText[index];
    if (snapshot === undefined || text === undefined) continue;
    const start = output.indexOf(text, searchFrom);
    if (start === -1) continue;
    blockRanges.push({ blockId: snapshot.blockId, start, end: start + text.length });
    searchFrom = start + text.length;
  }

  return { markdown: `${doc.bom ? "﻿" : ""}${output}`, blockRanges };
}

/**
 * The editor may not drop, clone, or reorder a block it is not allowed to edit. Those blocks
 * serialize from their original bytes, so a missing one becomes a deletion splice and a
 * duplicate silently collides; both would corrupt the source. Refuse the patch instead.
 */
function validateReadonlyEditorBlocks(
  doc: MarkdownSourceDocument,
  snapshots: ReadonlyArray<MarkdownEditorBlockSnapshot>,
): void {
  const readonlyRank = new Map<string, number>();
  for (const block of doc.blocks) {
    if (!block.editable) readonlyRank.set(block.id, readonlyRank.size);
  }
  if (readonlyRank.size === 0) return;

  const byId = new Map(doc.blocks.map((block) => [block.id, block]));
  const seen = new Set<string>();
  let lastRank = -1;
  for (const snapshot of snapshots) {
    if (snapshot.blockId === null) continue;
    const block = byId.get(snapshot.blockId);
    if (block === undefined) continue;
    const rank = readonlyRank.get(block.id);
    if (rank === undefined) continue;
    if (seen.has(block.id) || rank < lastRank) throw new ReadonlyMarkdownBlockError(block.id);
    seen.add(block.id);
    lastRank = rank;
  }
  for (const blockId of readonlyRank.keys()) {
    if (!seen.has(blockId)) throw new ReadonlyMarkdownBlockError(blockId);
  }
}

function withDocumentNewline(doc: MarkdownSourceDocument, text: string): string {
  return doc.newline === "crlf" ? text.replace(/\r\n|\n/gu, "\r\n") : text.replace(/\r\n/gu, "\n");
}
