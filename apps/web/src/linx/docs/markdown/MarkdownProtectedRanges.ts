/**
 * Lexical pre-scan for AGENTS-style controlled blocks, run before Markdown parsing.
 * Markers count only on their own line and fenced code is skipped, so example
 * markers inside documentation never become protected ranges.
 */
export type MarkdownProtectedRangeStatus = "protected" | "opaque";

export interface MarkdownProtectedRange {
  readonly name: string;
  readonly status: MarkdownProtectedRangeStatus;
  readonly start: number;
  readonly end: number;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/u;
const CONTROLLED_MARKER = /^ {0,3}<!--\s*([A-Za-z][A-Za-z0-9_.-]*)\s*:(START|END)\s*-->\s*$/u;

interface SourceLine {
  /** Line content without the trailing `\r\n` / `\n`. */
  readonly text: string;
  /** Offset of the line content in the source text. */
  readonly start: number;
}

interface OpenMarker {
  readonly name: string;
  readonly start: number;
}

interface MutableRange {
  name: string;
  status: MarkdownProtectedRangeStatus;
  start: number;
  end: number;
}

function sourceLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let offset = 0;
  while (offset <= text.length) {
    const newline = text.indexOf("\n", offset);
    const contentEnd = newline === -1 ? text.length : newline;
    const rawLine = text.slice(offset, contentEnd);
    lines.push({
      text: rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine,
      start: offset,
    });
    if (newline === -1) break;
    offset = newline + 1;
  }
  return lines;
}

function fenceOpening(line: string): { readonly char: "`" | "~"; readonly length: number } | null {
  const match = FENCE_OPEN.exec(line);
  if (!match?.[1]) return null;
  const fence = match[1];
  const info = match[2] ?? "";
  // CommonMark forbids backticks in a backtick fence's info string.
  if (fence[0] === "`" && info.includes("`")) return null;
  return { char: fence[0] === "~" ? "~" : "`", length: fence.length };
}

function closesFence(line: string, fence: { readonly char: "`" | "~"; readonly length: number }) {
  const match = FENCE_CLOSE.exec(line);
  if (!match?.[1] || match[1][0] !== fence.char) return false;
  return match[1].length >= fence.length;
}

export function scanProtectedRanges(text: string): MarkdownProtectedRange[] {
  const ranges: MutableRange[] = [];
  const stack: OpenMarker[] = [];
  let fence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  let opaqueFrom: number | null = null;
  let opaqueName = "";

  for (const line of sourceLines(text)) {
    if (fence) {
      if (closesFence(line.text, fence)) fence = null;
      continue;
    }

    const opening = fenceOpening(line.text);
    if (opening) {
      fence = opening;
      continue;
    }

    const marker = CONTROLLED_MARKER.exec(line.text);
    if (!marker?.[1] || !marker[2]) continue;
    const name = marker[1];
    const markerStart = line.start + (marker.index ?? 0);
    const markerEnd = markerStart + marker[0].length;

    if (opaqueFrom !== null) continue;

    if (marker[2] === "START") {
      stack.push({ name, start: markerStart });
      continue;
    }

    const top = stack.at(-1);
    if (!top) {
      // An END without a START cannot be trusted; keep just that line read-only.
      ranges.push({ name, status: "opaque", start: markerStart, end: markerEnd });
      continue;
    }

    if (top.name === name) {
      stack.pop();
      ranges.push({ name, status: "protected", start: top.start, end: markerEnd });
      continue;
    }

    const crossedAt = stack.findLastIndex((entry) => entry.name === name);
    if (crossedAt >= 0) {
      // Crossed pairs make every later boundary ambiguous. Stay conservative:
      // the rest of the document is one opaque, read-only span.
      opaqueFrom = stack[crossedAt]?.start ?? markerStart;
      opaqueName = name;
      stack.length = 0;
    } else {
      ranges.push({ name, status: "opaque", start: markerStart, end: markerEnd });
    }
  }

  if (opaqueFrom === null && stack.length > 0) {
    // An unclosed START leaves the remainder without a trustworthy boundary.
    opaqueFrom = stack[0]?.start ?? 0;
    opaqueName = stack[0]?.name ?? "";
  }
  if (opaqueFrom !== null) {
    ranges.push({ name: opaqueName, status: "opaque", start: opaqueFrom, end: text.length });
  }

  return normalizeRanges(ranges);
}

function normalizeRanges(ranges: ReadonlyArray<MutableRange>): MarkdownProtectedRange[] {
  const sorted = [...ranges].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  const protectedRanges = sorted.filter((range) => range.status === "protected");
  return sorted
    .filter(
      (range) =>
        range.status === "protected" ||
        !protectedRanges.some(
          (protecting) => range.start >= protecting.start && range.end <= protecting.end,
        ),
    )
    .map((range) => ({
      name: range.name,
      status: range.status,
      start: range.start,
      end: range.end,
    }));
}
