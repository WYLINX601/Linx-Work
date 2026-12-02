import {
  headingPathAtOffset,
  selectionRangeLabel,
  type MarkdownDocument,
} from "./MarkdownDocument";

/** What the host and composer receive for a document selection. */
export interface MarkdownSelectionSnapshot {
  /** UTF-16 offsets into the current document text, BOM excluded. */
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quote: string;
  readonly headingPath: ReadonlyArray<string>;
  readonly rangeLabel: string;
}

/**
 * Freezes a selection against the current document text. Only non-empty
 * selections become context; the offsets are clamped to the document.
 */
export function markdownSelectionSnapshot(
  document: MarkdownDocument,
  startOffset: number,
  endOffset: number,
): MarkdownSelectionSnapshot | null {
  const start = Math.max(0, Math.min(Math.floor(startOffset), document.text.length));
  const end = Math.max(0, Math.min(Math.floor(endOffset), document.text.length));
  if (end <= start) return null;
  return {
    startOffset: start,
    endOffset: end,
    quote: document.text.slice(start, end),
    headingPath: headingPathAtOffset(document, start),
    rangeLabel: selectionRangeLabel(document.text, start, end),
  };
}
