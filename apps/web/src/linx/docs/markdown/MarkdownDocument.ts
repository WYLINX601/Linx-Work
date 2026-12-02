import type { Heading, PhrasingContent, RootContent } from "mdast";

import { findBlockAtOffset, parseMarkdownSource, type SourceBlock } from "./MarkdownSourceMap";

/** A heading in document order, used for outlines and selection context. */
export interface MarkdownHeading {
  /** 1–6, from the mdast node. */
  readonly level: number;
  readonly text: string;
  readonly blockId: string;
  /** UTF-16 offset of the heading block in the document text. */
  readonly start: number;
}

/**
 * A parsed Markdown source plus the derived structures the editor surface needs
 * for navigation and selection context. Offsets are UTF-16 and exclude the BOM.
 */
export interface MarkdownDocument {
  readonly text: string;
  readonly bom: boolean;
  readonly source: ReturnType<typeof parseMarkdownSource>;
  readonly blocks: ReadonlyArray<SourceBlock>;
  readonly headings: ReadonlyArray<MarkdownHeading>;
}

export function parseMarkdownDocument(source: string): MarkdownDocument {
  const parsed = parseMarkdownSource(source);
  const headings: MarkdownHeading[] = [];
  for (const block of parsed.blocks) {
    const ast = block.ast;
    if (ast?.type !== "heading") continue;
    headings.push({
      level: ast.depth,
      text: headingText(ast),
      blockId: block.id,
      start: block.start,
    });
  }
  return {
    text: parsed.text,
    bom: parsed.bom,
    source: parsed,
    blocks: parsed.blocks,
    headings,
  };
}

export function blockAtOffset(document: MarkdownDocument, offset: number): SourceBlock | undefined {
  return findBlockAtOffset(document.source, offset);
}

/**
 * Headings that precede an offset, outermost first. A selection inside a
 * heading includes that heading.
 */
export function headingPathAtOffset(
  document: MarkdownDocument,
  offset: number,
): ReadonlyArray<string> {
  const stack: MarkdownHeading[] = [];
  for (const heading of document.headings) {
    if (heading.start > offset) break;
    while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= heading.level) stack.pop();
    stack.push(heading);
  }
  return stack.map((heading) => heading.text);
}

export function outlineOf(document: MarkdownDocument): ReadonlyArray<MarkdownHeading> {
  return document.headings;
}

/** One-based line number for a UTF-16 offset, clamped to the document's lines. */
export function lineNumberAtOffset(text: string, offset: number): number {
  const limit = Math.min(Math.max(offset, 0), text.length);
  let line = 1;
  for (let index = 0; index < limit; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

/**
 * Human-readable range label for a selection. A caret and a same-line selection
 * share one line; an end that sits exactly on the next line's start does not
 * grow the label.
 */
export function selectionRangeLabel(text: string, startOffset: number, endOffset: number): string {
  const startLine = lineNumberAtOffset(text, startOffset);
  const endLine = lineNumberAtOffset(text, Math.max(startOffset, endOffset));
  return endLine > startLine ? `L${startLine} to L${endLine}` : `L${startLine}`;
}

function headingText(heading: Heading): string {
  return inlineText(heading.children).trim();
}

function inlineText(nodes: ReadonlyArray<PhrasingContent>): string {
  let text = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
      case "inlineCode":
        text += node.value;
        break;
      case "emphasis":
      case "strong":
      case "delete":
      case "link":
      case "linkReference":
        text += inlineText(node.children);
        break;
      case "image":
      case "imageReference":
        text += node.alt ?? "";
        break;
      case "break":
        text += " ";
        break;
      case "footnoteReference":
        text += `[^${node.identifier}]`;
        break;
      default:
        break;
    }
  }
  return text;
}

/** Plain text of a block's mdast content; scanner-owned blocks fall back to raw. */
export function blockText(block: SourceBlock): string {
  const ast = block.ast;
  if (ast === null) return block.raw;
  return nodeText(ast);
}

function nodeText(node: RootContent): string {
  switch (node.type) {
    case "paragraph":
    case "heading":
      return inlineText(node.children);
    case "tableCell":
      return inlineText(node.children);
    case "code":
    case "yaml":
    case "html":
      return node.value;
    default:
      if ("children" in node && Array.isArray(node.children)) {
        return node.children.map((child) => nodeText(child as RootContent)).join("\n");
      }
      return "";
  }
}
