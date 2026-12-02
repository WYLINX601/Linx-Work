import { scanProtectedRanges } from "./MarkdownProtectedRanges";
import type { MarkdownSourceDocument } from "./MarkdownSourceMap";

export type MarkdownProtectedViolationStatus = "modified" | "missing";

export interface MarkdownProtectedViolation {
  readonly name: string;
  readonly status: MarkdownProtectedViolationStatus;
  /** UTF-16 range in the base document. */
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly baseRaw: string;
  /** The current scanner range with the same name, when the markers still exist. */
  readonly currentStart: number | null;
  readonly currentEnd: number | null;
  readonly currentStatus: "protected" | "opaque" | null;
}

export interface MarkdownProtectedGuardResult {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<MarkdownProtectedViolation>;
}

export interface MarkdownProtectedRepairResult {
  readonly text: string;
  readonly repaired: ReadonlyArray<string>;
  readonly unresolved: ReadonlyArray<string>;
}

interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const CONTROLLED_MARKER_LINE = /^ {0,3}<!--\s*([A-Za-z][A-Za-z0-9_.-]*)\s*:(START|END)\s*-->\s*$/u;

/**
 * Checks every paired controlled range from the last confirmed disk revision
 * against the source being edited. A block still containing its exact original
 * bytes is healthy even when edits elsewhere shifted its offsets.
 */
export function evaluateProtectedRanges(
  base: MarkdownSourceDocument,
  currentText: string,
): MarkdownProtectedGuardResult {
  const violations: MarkdownProtectedViolation[] = [];
  const currentRanges = scanProtectedRanges(currentText);

  for (const range of base.ranges) {
    const baseRaw = base.text.slice(range.start, range.end);
    if (findIntactRange(currentText, baseRaw) !== null) continue;
    const current = currentRanges.find((candidate) => candidate.name === range.name);
    violations.push({
      name: range.name,
      status: current === undefined ? "missing" : "modified",
      baseStart: range.start,
      baseEnd: range.end,
      baseRaw,
      currentStart: current?.start ?? null,
      currentEnd: current?.end ?? null,
      currentStatus: current?.status ?? null,
    });
  }

  return { ok: violations.length === 0, violations };
}

export function guardProtectedRanges(base: MarkdownSourceDocument, currentText: string): boolean {
  return evaluateProtectedRanges(base, currentText).ok;
}

/**
 * The original bytes are intact only when the matched copy also ends its line:
 * appending text after the END marker makes the boundary invalid.
 */
function findIntactRange(text: string, raw: string): number | null {
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(raw, from);
    if (index === -1) return null;
    const after = index + raw.length;
    const newline = text.indexOf("\n", after);
    const lineRest = text.slice(after, newline === -1 ? text.length : newline);
    if (/^[ \t\r]*$/u.test(lineRest)) return index;
    from = index + 1;
  }
  return null;
}

/**
 * Restores damaged controlled blocks while leaving text outside them alone.
 * Anchors: the marker pair, then the first surviving line after the block; an
 * unlocatable block is reported, never guessed.
 */
export function repairProtectedRanges(
  base: MarkdownSourceDocument,
  currentText: string,
): MarkdownProtectedRepairResult {
  const { violations } = evaluateProtectedRanges(base, currentText);
  if (violations.length === 0) {
    return { text: currentText, repaired: [], unresolved: [] };
  }

  const replacements: Replacement[] = [];
  const repaired: string[] = [];
  const unresolved: string[] = [];

  for (const violation of violations) {
    const replacement = repairReplacement(base, currentText, violation);
    if (replacement === null) {
      unresolved.push(violation.name);
      continue;
    }
    replacements.push(replacement);
    repaired.push(violation.name);
  }

  if (replacements.length === 0) return { text: currentText, repaired, unresolved };

  replacements.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Replacement[] = [];
  for (const replacement of replacements) {
    const previous = merged.at(-1);
    if (previous !== undefined && replacement.start < previous.end) {
      // Two same-name ranges cannot overlap; merge defensively so the splice stays valid.
      if (replacement.end > previous.end) {
        merged[merged.length - 1] = {
          start: previous.start,
          end: replacement.end,
          text: previous.text,
        };
      }
      continue;
    }
    merged.push(replacement);
  }

  let text = "";
  let cursor = 0;
  for (const replacement of merged) {
    text += currentText.slice(cursor, replacement.start) + replacement.text;
    cursor = replacement.end;
  }
  text += currentText.slice(cursor);
  return { text, repaired, unresolved };
}

function repairReplacement(
  base: MarkdownSourceDocument,
  currentText: string,
  violation: MarkdownProtectedViolation,
): Replacement | null {
  // Only a paired range proves both markers are intact; a stray opaque END must
  // not be trusted as the block boundary.
  if (
    violation.currentStatus === "protected" &&
    violation.currentStart !== null &&
    violation.currentEnd !== null
  ) {
    return {
      start: violation.currentStart,
      end: violation.currentEnd,
      text: violation.baseRaw,
    };
  }

  const opening = findMarkerLine(currentText, violation.name, "START", 0, true);
  if (opening !== null) {
    const closing = findMarkerLine(currentText, violation.name, "END", opening.end, true);
    if (closing !== null) {
      return { start: opening.start, end: closing.end, text: violation.baseRaw };
    }
    // The END marker is gone. Everything up to the first surviving line that
    // followed the block in the base revision is the damaged span.
    const anchor = firstSurvivingLineAfter(base, violation.baseEnd, currentText, opening.end);
    if (anchor !== null) {
      return { start: opening.start, end: anchor, text: violation.baseRaw };
    }
    // The following line may also have been freshly written. Ending the repair
    // at the block's last surviving inner line still restores the block and
    // leaves everything after it alone.
    const inner = lastInnerLineAfter(violation.baseRaw, currentText, opening.end);
    if (inner !== null) {
      return { start: opening.start, end: inner, text: violation.baseRaw };
    }
    return null;
  }

  // The START marker is gone but an END marker may still mark the block's tail.
  // Rewind to the block's first inner line when it survived, so the repair
  // replaces the block instead of duplicating it.
  const closing = findMarkerLine(currentText, violation.name, "END", 0, true);
  if (closing === null) return null;
  const inner = lastInnerLineBefore(violation.baseRaw, currentText, closing.start);
  return { start: inner ?? closing.start, end: closing.end, text: violation.baseRaw };
}

function lastInnerLineBefore(baseRaw: string, currentText: string, before: number): number | null {
  const lines = baseRaw.split(/\r?\n/u);
  for (let index = lines.length - 2; index > 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (line.length === 0) continue;
    const found = currentText.lastIndexOf(line, before);
    if (found === -1) continue;
    let start = found;
    while (start > 0 && (currentText[start - 1] === " " || currentText[start - 1] === "\t")) {
      start -= 1;
    }
    return start;
  }
  return null;
}

interface LineMarker {
  readonly start: number;
  readonly end: number;
}

function findMarkerLine(
  text: string,
  name: string,
  kind: "START" | "END",
  from = 0,
  tolerant = false,
): LineMarker | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = tolerant ? new RegExp(`<!--\\s*${escaped}\\s*:\\s*${kind}\\s*-->`, "u") : null;
  let offset = Math.max(0, from);
  while (offset <= text.length) {
    const newline = text.indexOf("\n", offset);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(offset, end).replace(/\r$/u, "");
    const marker = CONTROLLED_MARKER_LINE.exec(line);
    if (marker?.[1] === name && marker[2] === kind) {
      return { start: offset, end };
    }
    if (pattern !== null && pattern.test(line)) {
      return { start: offset, end };
    }
    if (newline === -1) break;
    offset = newline + 1;
  }
  return null;
}

/**
 * The last inner line of the base block that still survives after the opening
 * marker. Returns the line end, so a repair can replace the block up to it.
 */
function lastInnerLineAfter(baseRaw: string, currentText: string, after: number): number | null {
  const lines = baseRaw.split(/\r?\n/u);
  for (let index = lines.length - 2; index > 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (line.length === 0) continue;
    const found = currentText.indexOf(line, after);
    if (found === -1) continue;
    return found + line.length;
  }
  return null;
}

/**
 * The first non-empty line after the base block that still appears verbatim in
 * the current source. It bounds a repair when the END marker was destroyed.
 */
function firstSurvivingLineAfter(
  base: MarkdownSourceDocument,
  baseEnd: number,
  currentText: string,
  searchFrom: number,
): number | null {
  const tail = base.text.slice(baseEnd);
  const lines = tail.split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const index = currentText.indexOf(trimmed, searchFrom);
    if (index === -1) continue;
    // Trim leading whitespace so the restored block keeps its own boundary.
    let start = index;
    while (
      start > searchFrom &&
      (currentText[start - 1] === " " || currentText[start - 1] === "\t")
    ) {
      start -= 1;
    }
    return start;
  }
  return null;
}
