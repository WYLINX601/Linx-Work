/**
 * Lexical pre-scan for AGENTS-style controlled blocks, run before Markdown parsing.
 * Markers count only on their own line and fenced code is skipped, so example
 * markers inside documentation never become protected ranges.
 */
import type { Root } from "mdast";
import remarkFrontmatter from "remark-frontmatter";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type MarkdownProtectedRangeStatus = "protected" | "opaque";

export interface MarkdownProtectedRange {
  readonly name: string;
  readonly status: MarkdownProtectedRangeStatus;
  readonly start: number;
  readonly end: number;
}

// The same syntax the source map parses with: YAML frontmatter is one node, so a
// fence inside a literal block can never open a code block that swallows the body.
const MARKDOWN_PROCESSOR = unified().use(remarkParse).use(remarkFrontmatter, ["yaml"]);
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

interface PositionedNode {
  readonly type?: string;
  readonly position?: {
    readonly start?: { readonly line?: number };
    readonly end?: { readonly line?: number };
  };
  readonly children?: ReadonlyArray<PositionedNode>;
}

/**
 * The 1-based lines the CommonMark parser assigns to code blocks. A fence inside
 * a list ends with the item, and a lexical pre-check misses list-first-line
 * fences, so trust the parser's node ranges unconditionally.
 */
function codeBlockLineNumbers(text: string): ReadonlySet<number> {
  const lines = new Set<number>();
  let tree: Root;
  try {
    tree = MARKDOWN_PROCESSOR.parse(text) as Root;
  } catch {
    return lines;
  }
  const visit = (node: PositionedNode): void => {
    if (node.type === "code") {
      const start = node.position?.start?.line;
      const end = node.position?.end?.line;
      if (typeof start === "number" && typeof end === "number") {
        for (let line = start; line <= end; line += 1) lines.add(line);
      }
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree as unknown as PositionedNode);
  return lines;
}

export function scanProtectedRanges(text: string): MarkdownProtectedRange[] {
  const ranges: MutableRange[] = [];
  const stack: OpenMarker[] = [];
  const codeLines = codeBlockLineNumbers(text);
  let opaqueFrom: number | null = null;
  let opaqueName = "";

  const lines = sourceLines(text);
  for (const [index, line] of lines.entries()) {
    // A fence inside a list ends with the list item; a lexical `fence` flag kept
    // scanning past the list and hid every later top-level marker. The CommonMark
    // parser knows the real code-block extent, including that list boundary.
    if (codeLines.has(index + 1)) continue;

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
