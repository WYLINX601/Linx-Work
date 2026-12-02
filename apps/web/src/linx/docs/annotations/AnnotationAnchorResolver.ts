import {
  ANNOTATION_CONTEXT_LENGTH,
  ANNOTATION_MAX_QUOTE_LENGTH,
  type AnnotationRecord,
} from "./annotationSchema.ts";

const MAX_ANCHOR_CANDIDATES = 1024;

export interface AnnotationAnchorSnapshot {
  readonly headingPath: readonly string[];
  readonly approxCharOffset: number;
  readonly exact: string;
  readonly prefix: string;
  readonly suffix: string;
}

export interface AnnotationAnchorCandidate {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly score: number;
  readonly headingPath: readonly string[];
}

export type AnnotationResolution =
  | {
      readonly state: "anchored";
      readonly annotationId: string;
      readonly startOffset: number;
      readonly endOffset: number;
      readonly strategy: "heading" | "unique-exact" | "exact+context";
      readonly score: number;
    }
  | {
      readonly state: "ambiguous";
      readonly annotationId: string;
      readonly candidates: readonly AnnotationAnchorCandidate[];
    }
  | {
      readonly state: "orphaned";
      readonly annotationId: string;
    };

export type AnnotationAnchorErrorReason = "invalid_range" | "quote_too_long";

// @effect-diagnostics-next-line extendsNativeError:off -- synchronous callers throw on invalid ranges; there is no Effect failure channel here.
export class AnnotationAnchorError extends Error {
  constructor(
    readonly reason: AnnotationAnchorErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "AnnotationAnchorError";
  }
}

interface HeadingEntry {
  readonly path: readonly string[];
  readonly lineStart: number;
  readonly sectionEnd: number;
}

interface Line {
  readonly start: number;
  readonly text: string;
}

function documentLines(documentText: string): ReadonlyArray<Line> {
  const lines: Line[] = [];
  let start = 0;
  while (start <= documentText.length) {
    const newline = documentText.indexOf("\n", start);
    const end = newline === -1 ? documentText.length : newline;
    const line = documentText.slice(start, end);
    lines.push({ start, text: line.endsWith("\r") ? line.slice(0, -1) : line });
    if (newline === -1) break;
    start = newline + 1;
  }
  return lines;
}

interface Fence {
  readonly marker: "`" | "~";
  readonly length: number;
}

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

function fenceChange(line: string, fence: Fence | null): Fence | null | undefined {
  const match = FENCE_PATTERN.exec(line);
  if (match === null) return undefined;
  const run = match[1] ?? "";
  const marker = run[0];
  if (marker !== "`" && marker !== "~") return undefined;
  if (fence === null) return { marker, length: run.length };
  if (marker !== fence.marker || run.length < fence.length) return undefined;
  return null;
}

const ATX_HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;

function headingText(raw: string): string {
  return raw.replace(/[ \t]+#+[ \t]*$/, "").trim();
}

function headingEntries(documentText: string): ReadonlyArray<HeadingEntry> {
  const headings: Array<{
    level: number;
    text: string;
    path: readonly string[];
    lineStart: number;
  }> = [];
  const stack: Array<{ level: number; text: string }> = [];
  let fence: Fence | null = null;

  for (const line of documentLines(documentText)) {
    const nextFence = fenceChange(line.text, fence);
    if (nextFence !== undefined) {
      fence = nextFence;
      continue;
    }
    if (fence !== null) continue;

    const match = ATX_HEADING.exec(line.text);
    if (match === null) continue;
    const level = (match[1] ?? "").length;
    const text = headingText(match[2] ?? "");
    while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
    stack.push({ level, text });
    headings.push({
      level,
      text,
      path: stack.map((heading) => heading.text),
      lineStart: line.start,
    });
  }

  return headings.map((heading, index) => {
    let sectionEnd = documentText.length;
    for (const candidate of headings.slice(index + 1)) {
      if (candidate.level <= heading.level) {
        sectionEnd = candidate.lineStart;
        break;
      }
    }
    return { path: heading.path, lineStart: heading.lineStart, sectionEnd };
  });
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

export function headingPathAtOffset(documentText: string, offset: number): ReadonlyArray<string> {
  return headingPathInEntries(headingEntries(documentText), offset);
}

function headingPathInEntries(
  entries: ReadonlyArray<HeadingEntry>,
  offset: number,
): ReadonlyArray<string> {
  let path: ReadonlyArray<string> = [];
  for (const entry of entries) {
    if (offset >= entry.lineStart && offset < entry.sectionEnd) path = entry.path;
  }
  return path;
}

function findOccurrences(
  documentText: string,
  exact: string,
  start: number,
  end: number,
): number[] {
  if (exact.length === 0) return [];
  const occurrences: number[] = [];
  let index = documentText.indexOf(exact, start);
  while (index !== -1 && index + exact.length <= end) {
    occurrences.push(index);
    if (occurrences.length > MAX_ANCHOR_CANDIDATES) break;
    index = documentText.indexOf(exact, index + 1);
  }
  return occurrences;
}

function commonSuffixLength(left: string, right: string): number {
  let length = 0;
  while (
    length < left.length &&
    length < right.length &&
    left[left.length - 1 - length] === right[right.length - 1 - length]
  ) {
    length += 1;
  }
  return length;
}

function commonPrefixLength(left: string, right: string): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) {
    length += 1;
  }
  return length;
}

function contextScore(
  documentText: string,
  startOffset: number,
  endOffset: number,
  prefix: string,
  suffix: string,
): number {
  const actualPrefix = documentText.slice(Math.max(0, startOffset - prefix.length), startOffset);
  const actualSuffix = documentText.slice(
    endOffset,
    Math.min(documentText.length, endOffset + suffix.length),
  );
  return commonSuffixLength(actualPrefix, prefix) + commonPrefixLength(actualSuffix, suffix);
}

function anchored(
  annotationId: string,
  startOffset: number,
  endOffset: number,
  strategy: Extract<AnnotationResolution, { state: "anchored" }>["strategy"],
  score: number,
): AnnotationResolution {
  return { state: "anchored", annotationId, startOffset, endOffset, strategy, score };
}

export function resolveAnnotationAnchor(
  annotation: AnnotationRecord,
  documentText: string,
): AnnotationResolution {
  if (annotation.exact.length === 0) {
    return { state: "orphaned", annotationId: annotation.id };
  }

  const headings = headingEntries(documentText);
  if (annotation.headingPath.length > 0) {
    const occurrences = headings
      .filter((entry) => samePath(entry.path, annotation.headingPath))
      .flatMap((entry) =>
        findOccurrences(documentText, annotation.exact, entry.lineStart, entry.sectionEnd),
      );
    const unique = [...new Set(occurrences)].sort((left, right) => left - right);
    if (unique.length === 1) {
      const startOffset = unique[0] ?? 0;
      return anchored(
        annotation.id,
        startOffset,
        startOffset + annotation.exact.length,
        "heading",
        0,
      );
    }
  }

  const occurrences = findOccurrences(documentText, annotation.exact, 0, documentText.length);
  const truncated = occurrences.length > MAX_ANCHOR_CANDIDATES;
  if (truncated) occurrences.pop();
  const candidates = occurrences.map((startOffset) => {
    const endOffset = startOffset + annotation.exact.length;
    return {
      startOffset,
      endOffset,
      score: contextScore(
        documentText,
        startOffset,
        endOffset,
        annotation.prefix,
        annotation.suffix,
      ),
      headingPath: headingPathInEntries(headings, startOffset),
    };
  });

  if (candidates.length === 0) {
    return { state: "orphaned", annotationId: annotation.id };
  }
  if (candidates.length === 1) {
    const candidate = candidates[0]!;
    return anchored(
      annotation.id,
      candidate.startOffset,
      candidate.endOffset,
      "unique-exact",
      candidate.score,
    );
  }

  const ranked = [...candidates].sort(
    (left, right) => right.score - left.score || left.startOffset - right.startOffset,
  );
  const top = ranked[0]!;
  const second = ranked[1]!;
  if (!truncated && top.score > second.score) {
    return anchored(annotation.id, top.startOffset, top.endOffset, "exact+context", top.score);
  }
  return { state: "ambiguous", annotationId: annotation.id, candidates: ranked };
}

export function resolveAnnotations(
  annotations: ReadonlyArray<AnnotationRecord>,
  documentText: string,
): ReadonlyArray<AnnotationResolution> {
  return annotations.map((annotation) => resolveAnnotationAnchor(annotation, documentText));
}

export function captureAnnotationAnchor(
  documentText: string,
  startOffset: number,
  endOffset: number,
): AnnotationAnchorSnapshot {
  if (
    !Number.isInteger(startOffset) ||
    !Number.isInteger(endOffset) ||
    startOffset < 0 ||
    endOffset > documentText.length ||
    startOffset >= endOffset
  ) {
    throw new AnnotationAnchorError(
      "invalid_range",
      "The annotation range must be a non-empty selection inside the document.",
    );
  }
  const exact = documentText.slice(startOffset, endOffset);
  if (exact.length > ANNOTATION_MAX_QUOTE_LENGTH) {
    throw new AnnotationAnchorError(
      "quote_too_long",
      `An annotation quote cannot exceed ${ANNOTATION_MAX_QUOTE_LENGTH} characters.`,
    );
  }
  return {
    headingPath: headingPathAtOffset(documentText, startOffset),
    approxCharOffset: startOffset,
    exact,
    prefix: documentText.slice(Math.max(0, startOffset - ANNOTATION_CONTEXT_LENGTH), startOffset),
    suffix: documentText.slice(
      endOffset,
      Math.min(documentText.length, endOffset + ANNOTATION_CONTEXT_LENGTH),
    ),
  };
}

export function reanchorAnnotation(
  annotation: AnnotationRecord,
  documentText: string,
  startOffset: number,
  endOffset: number,
  updatedAt: string,
): AnnotationRecord {
  return {
    ...annotation,
    ...captureAnnotationAnchor(documentText, startOffset, endOffset),
    updatedAt,
  };
}
