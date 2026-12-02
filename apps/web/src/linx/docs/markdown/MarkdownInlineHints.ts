/**
 * Lightweight inline hints for syntax the base remark pipeline leaves as text:
 * `==highlight==`, `[[wikilink]]`, `%%comment%%`, and callout markers. Hints
 * carry absolute UTF-16 offsets into the block's source slice; they never
 * change block boundaries, so the patch serializer can stay byte-exact.
 */
export type MarkdownInlineHintKind = "highlight" | "wikilink" | "obsidian-comment" | "callout";

export interface MarkdownInlineHint {
  readonly kind: MarkdownInlineHintKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const HIGHLIGHT = /==(?=\S)[^\n]*?\S==/gu;
const WIKILINK = /\[\[[^\]\n]+\]\]/gu;
const OBSIDIAN_COMMENT = /%%[\s\S]*?%%/gu;
const CALLOUT = /^ {0,3}>\s*\[![^\]\n]+\][^\n]*/gmu;

export function collectInlineHints(raw: string, absoluteStart: number): MarkdownInlineHint[] {
  const masked = maskInlineCode(raw);
  const hints: MarkdownInlineHint[] = [];
  const add = (kind: MarkdownInlineHintKind, start: number, end: number) => {
    hints.push({
      kind,
      start: absoluteStart + start,
      end: absoluteStart + end,
      text: raw.slice(start, end),
    });
  };

  for (const match of masked.matchAll(HIGHLIGHT)) {
    if (match.index !== undefined) add("highlight", match.index, match.index + match[0].length);
  }
  for (const match of masked.matchAll(WIKILINK)) {
    if (match.index !== undefined) add("wikilink", match.index, match.index + match[0].length);
  }
  for (const match of masked.matchAll(OBSIDIAN_COMMENT)) {
    if (match.index !== undefined) {
      add("obsidian-comment", match.index, match.index + match[0].length);
    }
  }
  for (const match of masked.matchAll(CALLOUT)) {
    if (match.index !== undefined) add("callout", match.index, match.index + match[0].length);
  }

  return hints.sort((left, right) => left.start - right.start || left.end - right.end);
}

/** Replaces inline code spans with spaces so their contents never match a hint. */
function maskInlineCode(raw: string): string {
  const masked = raw.split("");
  let index = 0;
  while (index < raw.length) {
    if (raw[index] !== "`") {
      index += 1;
      continue;
    }
    let runLength = 1;
    while (raw[index + runLength] === "`") runLength += 1;
    const close = closingBacktickRun(raw, index + runLength, runLength);
    if (close === -1) {
      index += runLength;
      continue;
    }
    for (let cursor = index; cursor < close + runLength; cursor += 1) {
      const character = masked[cursor];
      if (character !== "\n" && character !== "\r") masked[cursor] = " ";
    }
    index = close + runLength;
  }
  return masked.join("");
}

function closingBacktickRun(text: string, from: number, runLength: number): number {
  let index = from;
  while (index < text.length) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let run = 1;
    while (text[index + run] === "`") run += 1;
    if (run === runLength) return index;
    index += run;
  }
  return -1;
}
