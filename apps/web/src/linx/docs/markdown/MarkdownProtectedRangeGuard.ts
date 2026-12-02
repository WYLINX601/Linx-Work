import { scanProtectedRanges, sourceLinesOutsideCode } from "./MarkdownProtectedRanges";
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
 * Checks every controlled range from the last confirmed disk revision; the
 * scanner's exact range sequence must match, not a copy of the bytes elsewhere.
 */
export function evaluateProtectedRanges(
  base: MarkdownSourceDocument,
  currentText: string,
): MarkdownProtectedGuardResult {
  const violations: MarkdownProtectedViolation[] = [];
  // Both sides use the same lexical scan: the base ranges from `parseMarkdownSource`
  // are expanded to cover their mdast nodes, and comparing those wider spans with
  // plain scanner ranges would flag a legitimate, byte-identical block as damaged.
  const baseRanges = scanProtectedRanges(base.text);
  const currentRanges = scanProtectedRanges(currentText);
  const rangeCount = Math.max(baseRanges.length, currentRanges.length);

  for (let index = 0; index < rangeCount; index += 1) {
    const range = baseRanges[index];
    const current = currentRanges[index];
    if (range === undefined) {
      // A controlled range the confirmed revision never had (a copy pasted or
      // typed into the source) changes the boundary landscape and is refused.
      if (current === undefined) continue;
      const sameName = baseRanges.find((candidate) => candidate.name === current.name);
      violations.push({
        name: current.name,
        status: "modified",
        baseStart: sameName?.start ?? current.start,
        baseEnd: sameName?.end ?? current.end,
        baseRaw:
          sameName === undefined
            ? currentText.slice(current.start, current.end)
            : base.text.slice(sameName.start, sameName.end),
        currentStart: current.start,
        currentEnd: current.end,
        currentStatus: current.status,
      });
      continue;
    }

    const baseRaw = base.text.slice(range.start, range.end);
    if (
      current !== undefined &&
      current.name === range.name &&
      current.status === range.status &&
      currentText.slice(current.start, current.end) === baseRaw
    ) {
      continue;
    }
    const candidate =
      current?.name === range.name
        ? current
        : currentRanges.find((candidateRange) => candidateRange.name === range.name);
    violations.push({
      name: range.name,
      status: candidate === undefined ? "missing" : "modified",
      baseStart: range.start,
      baseEnd: range.end,
      baseRaw,
      currentStart: candidate?.start ?? null,
      currentEnd: candidate?.end ?? null,
      currentStatus: candidate?.status ?? null,
    });
  }

  return { ok: violations.length === 0, violations };
}

export function guardProtectedRanges(base: MarkdownSourceDocument, currentText: string): boolean {
  return evaluateProtectedRanges(base, currentText).ok;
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

  const markerLines = sourceLinesOutsideCode(currentText);
  for (const violation of violations) {
    const replacement = repairReplacement(base.text, currentText, markerLines, violation);
    if (replacement === null) {
      unresolved.push(violation.name);
      continue;
    }
    replacements.push(replacement);
    repaired.push(violation.name);
  }

  if (unresolved.length > 0) return { text: currentText, repaired: [], unresolved };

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

  // Never hand the editor a "restored" source that still contains a damaged range: a
  // boundary that was joined to the next line would otherwise pass into the save.
  const verification = evaluateProtectedRanges(base, text);
  if (!verification.ok) {
    const stillDamaged = new Set(verification.violations.map((violation) => violation.name));
    return {
      text: currentText,
      repaired: [],
      unresolved: [...stillDamaged],
    };
  }
  return { text, repaired, unresolved };
}

function repairReplacement(
  baseText: string,
  currentText: string,
  markerLines: ReturnType<typeof sourceLinesOutsideCode>,
  violation: MarkdownProtectedViolation,
): Replacement | null {
  // An intact marker pair can still straddle user text if a marker moved.
  if (
    violation.currentStatus === "protected" &&
    violation.currentStart !== null &&
    violation.currentEnd !== null
  ) {
    return pairedReplacement(
      baseText,
      currentText,
      violation,
      violation.currentStart,
      violation.currentEnd,
    );
  }

  const opening = findMarkerLine(markerLines, violation.name, "START");
  if (opening !== null) {
    const closing = findMarkerLine(markerLines, violation.name, "END", opening.end);
    if (closing !== null) {
      return pairedReplacement(baseText, currentText, violation, opening.start, closing.end);
    }
    // An END marker still exists, but shares its line with bytes outside the block
    // (`<!-- name:END --> trailing`). Its real boundary is unknowable: falling back
    // to the inner lines would insert a second END and leave the first one behind.
    if (markerLineExists(markerLines, violation.name, "END")) return null;
    // The END marker is gone. End the repair at the last surviving inner line that
    // provably belongs to this block: everything after it, including lines the user
    // wrote after the block, stays untouched.
    const inner = lastInnerLineAfter(violation.baseRaw, currentText, opening.end);
    if (inner !== null) {
      return { start: opening.start, end: inner, text: violation.baseRaw };
    }
    return null;
  }

  // A START marker that shares its line with leading body text (`prefix <!-- name:START -->`)
  // is not a boundary: replacing that whole line would delete the user's text. The same
  // applies to the missing-START path below, which would otherwise insert a second START.
  if (markerLineExists(markerLines, violation.name, "START")) return null;

  // The START marker is gone but an END marker may still mark the block's tail.
  // Rewind only to the first inner line when the block's complete inner content
  // survives immediately before END; searching further back would let an identical
  // body line elsewhere capture the repair and delete unrelated paragraphs.
  const closing = findMarkerLine(markerLines, violation.name, "END");
  if (closing === null) return null;
  const inner = firstInnerLineBefore(violation.baseRaw, currentText, closing.start);
  if (inner === null) return null;
  return { start: inner, end: closing.end, text: violation.baseRaw };
}

function nonEmptyTrimmedLines(text: string): ReadonlyArray<string> {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function leadingRunLength(lines: ReadonlyArray<string>, target: string): number {
  let count = 0;
  while (count < lines.length && lines[count] === target) count += 1;
  return count;
}

function trailingRunLength(lines: ReadonlyArray<string>, target: string): number {
  let count = 0;
  while (count < lines.length && lines[lines.length - 1 - count] === target) count += 1;
  return count;
}

function pairedReplacement(
  baseText: string,
  currentText: string,
  violation: MarkdownProtectedViolation,
  start: number,
  end: number,
): Replacement | null {
  const baseInner = violation.baseRaw
    .split(/\r?\n/u)
    .slice(1, -1)
    .map((line) => line.trim());
  const currentInner = currentText.slice(start, end).split(/\r?\n/u).slice(1, -1);
  if (currentInner.length > baseInner.length) return null;

  const baseBeforeLines = nonEmptyTrimmedLines(baseText.slice(0, violation.baseStart));
  const baseAfterLines = nonEmptyTrimmedLines(baseText.slice(violation.baseEnd));
  const currentBeforeLines = nonEmptyTrimmedLines(currentText.slice(0, start));
  const currentAfterLines = nonEmptyTrimmedLines(currentText.slice(end));

  // A moved marker can capture an outside line without growing the range if an
  // inner line was also removed. Treat newly captured outside text as ambiguous.
  const originalInner = new Set(baseInner);
  const outside = new Set([...baseBeforeLines, ...baseAfterLines]);
  for (const line of currentInner) {
    const text = line.trim();
    if (text.length > 0 && !originalInner.has(text) && outside.has(text)) return null;
  }

  // When both sides of a marker boundary changed at once (including when a
  // duplicate adjacent outside line lost a copy right next to the marker), the
  // boundary is unprovable: the marker may have moved past edited outside text.
  const baseInnerNonEmpty = baseInner.filter((line) => line.length > 0);
  const currentInnerNonEmpty = currentInner
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const baseLastBefore = baseBeforeLines.at(-1);
  if (
    baseLastBefore !== undefined &&
    trailingRunLength(currentBeforeLines, baseLastBefore) <
      trailingRunLength(baseBeforeLines, baseLastBefore) &&
    currentInnerNonEmpty[0] !== baseInnerNonEmpty[0]
  ) {
    return null;
  }
  const baseFirstAfter = baseAfterLines[0];
  if (
    baseFirstAfter !== undefined &&
    leadingRunLength(currentAfterLines, baseFirstAfter) <
      leadingRunLength(baseAfterLines, baseFirstAfter) &&
    currentInnerNonEmpty.at(-1) !== baseInnerNonEmpty.at(-1)
  ) {
    return null;
  }

  return { start, end, text: violation.baseRaw };
}

/** The start of the complete inner block when it sits contiguously before END. */
function firstInnerLineBefore(baseRaw: string, currentText: string, before: number): number | null {
  const innerLines = baseRaw.split(/\r?\n/u).slice(1, -1);
  if (innerLines.length === 0) return null;
  let lineStart = before;
  for (let index = innerLines.length - 1; index >= 0; index -= 1) {
    if (lineStart <= 0 || currentText[lineStart - 1] !== "\n") return null;
    const lineEnd = lineStart - 1;
    const previousNewline = currentText.lastIndexOf("\n", lineEnd - 1);
    lineStart = previousNewline === -1 ? 0 : previousNewline + 1;
    const line = currentText.slice(lineStart, lineEnd).replace(/\r$/u, "");
    if (line !== innerLines[index]) return null;
  }
  return lineStart;
}

interface LineMarker {
  readonly start: number;
  readonly end: number;
}

function findMarkerLine(
  lines: ReturnType<typeof sourceLinesOutsideCode>,
  name: string,
  kind: "START" | "END",
  from = 0,
): LineMarker | null {
  const pattern = markerPattern(name, kind);
  for (const { text, start, end } of lines) {
    if (start < from) continue;
    const marker = CONTROLLED_MARKER_LINE.exec(text);
    if (marker?.[1] === name && marker[2] === kind) return { start, end };

    const inline = pattern.exec(text);
    if (inline === null) continue;
    const before = text.slice(0, inline.index);
    const after = text.slice(inline.index + inline[0].length);
    // A marker joined to surrounding body text makes the boundary ambiguous.
    if (before.trim().length > 0 || (kind === "END" && after.trim().length > 0)) {
      return null;
    }
    return { start, end };
  }
  return null;
}

function markerPattern(name: string, kind: "START" | "END"): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`<!--\\s*${escaped}\\s*:\\s*${kind}\\s*-->`, "u");
}

function markerLineExists(
  lines: ReturnType<typeof sourceLinesOutsideCode>,
  name: string,
  kind: "START" | "END",
): boolean {
  const pattern = markerPattern(name, kind);
  return lines.some(({ text }) => pattern.test(text));
}

/**
 * The end of the original inner lines when all of them still follow START
 * contiguously; a missing END is only repairable inside that complete prefix.
 */
function lastInnerLineAfter(baseRaw: string, currentText: string, after: number): number | null {
  const innerLines = baseRaw.split(/\r?\n/u).slice(1, -1);
  if (innerLines.length === 0) return null;
  let offset = after;
  let lastEnd: number | null = null;
  for (const expected of innerLines) {
    if (offset >= currentText.length || currentText[offset] !== "\n") return null;
    const lineStart = offset + 1;
    const newline = currentText.indexOf("\n", lineStart);
    const contentEnd = newline === -1 ? currentText.length : newline;
    const line = currentText.slice(lineStart, contentEnd).replace(/\r$/u, "");
    if (line !== expected) return null;
    lastEnd = currentText[contentEnd - 1] === "\r" ? contentEnd - 1 : contentEnd;
    offset = contentEnd;
  }
  return lastEnd;
}
