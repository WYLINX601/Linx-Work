import type { JSONContent } from "@tiptap/core";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import type {
  AlignType,
  Blockquote,
  Code,
  List,
  ListItem,
  PhrasingContent,
  RootContent,
  Table,
  TableCell,
  TableRow,
} from "mdast";

import type { MarkdownInlineHint } from "./MarkdownInlineHints";
import type { MarkdownDocument } from "./MarkdownDocument";
import {
  editMarkdownTableCell,
  escapeTableCellText,
  serializeMarkdownEditor,
  type MarkdownEditorSerialization,
} from "./MarkdownPatchSerializer";
import type { MarkdownSourceDocument, SourceBlock } from "./MarkdownSourceMap";

export const MARKDOWN_BLOCK_ID_ATTRIBUTE = "blockId";
export const MARKDOWN_BLOCK_NODE_TYPES = [
  "paragraph",
  "heading",
  "blockquote",
  "bulletList",
  "orderedList",
  "taskList",
  "codeBlock",
  "linxTable",
  "callout",
  "frontmatter",
  "htmlComment",
  "protectedBlock",
  "opaqueBlock",
  "mermaid",
  "footnoteDefinition",
  "horizontalRule",
] as const;
const BLOCK_NODE_TYPE_SET: ReadonlySet<string> = new Set(MARKDOWN_BLOCK_NODE_TYPES);
export interface MarkdownEditorContent {
  readonly content: ReadonlyArray<JSONContent>;
  /** The exact node built from each base block, used to detect real edits. */
  readonly baseNodes: ReadonlyMap<string, JSONContent>;
}

export interface MarkdownNodeSerializationOptions {
  readonly block?: SourceBlock | undefined;
  readonly baseNode?: JSONContent | undefined;
}

interface InlineContext {
  readonly block: SourceBlock;
  readonly hints: ReadonlyArray<MarkdownInlineHint>;
  readonly quoteDepth: number;
}

const CALLOUT_MARKER = /^\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*(.*)$/u;
const WIKILINK_BODY = /^\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]$/u;
const CONTROLLED_START = /<!--\s*([A-Za-z][A-Za-z0-9_.-]*)\s*:START\s*-->/u;
const MERMAID_LANGUAGES = new Set(["mermaid", "mmd"]);

/** Builds the Tiptap document for a parsed document, one top-level node per block. */
export function buildMarkdownEditorContent(document: MarkdownDocument): MarkdownEditorContent {
  const content: JSONContent[] = [];
  const baseNodes = new Map<string, JSONContent>();
  for (const block of document.blocks) {
    const node = withBlockId(
      withNestedBlockIds(editorNodeForBlock(document.source, block)),
      block.id,
    );
    content.push(node);
    baseNodes.set(block.id, node);
  }
  return { content, baseNodes };
}

/**
 * Compares the editor's top-level nodes with the nodes built from the base
 * document and rewrites only blocks whose JSON actually changed. Unchanged
 * blocks are copied from the base source by the patch serializer.
 */
export function serializeMarkdownEditorContent(
  document: MarkdownDocument,
  content: ReadonlyArray<JSONContent>,
  baseNodes: ReadonlyMap<string, JSONContent>,
): MarkdownEditorSerialization {
  const blocksById = new Map(document.blocks.map((block) => [block.id, block]));
  const snapshots = content.map((node) => {
    const blockId = blockIdOf(node);
    const block = blockId === null ? undefined : blocksById.get(blockId);
    const base = blockId === null ? undefined : baseNodes.get(blockId);
    const changed = base === undefined || !markdownJsonEqual(node, base);
    if (!changed) return { blockId, changed, markdown: "" };
    const toggle = block !== undefined && base !== undefined ? taskToggleChanges(node, base) : null;
    const taskText =
      toggle === null || block === undefined ? null : toggledTaskBlockText(document, block, toggle);
    return {
      blockId,
      changed,
      markdown: taskText ?? serializeMarkdownNode(node, { block, baseNode: base }),
    };
  });
  return serializeMarkdownEditor(document.source, snapshots);
}

interface TaskToggle {
  readonly index: number;
  readonly checked: boolean;
}

/**
 * Every checkbox the editor changed since the opening snapshot, provided nothing
 * else changed. The mounted editor keeps its base document across saves, so a
 * second click arrives as two changed checkboxes, not one.
 */
function taskToggleChanges(
  current: JSONContent,
  base: JSONContent,
): ReadonlyArray<TaskToggle> | null {
  if (current.type !== "taskList" || base.type !== "taskList") return null;
  if (!markdownJsonEqual(stripTaskChecked(current), stripTaskChecked(base))) return null;
  const currentChecks = collectTaskChecks(current);
  const baseChecks = collectTaskChecks(base);
  if (currentChecks.length !== baseChecks.length) return null;
  const changes: TaskToggle[] = [];
  for (let index = 0; index < currentChecks.length; index += 1) {
    if (currentChecks[index] === baseChecks[index]) continue;
    changes.push({ index, checked: currentChecks[index] === true });
  }
  return changes.length === 0 ? null : changes;
}

function collectTaskChecks(node: JSONContent): boolean[] {
  const checks: boolean[] = [];
  if (node.type === "taskItem" && !isPlainTaskMarker(node.attrs?.taskMarker)) {
    checks.push(node.attrs?.checked === true);
  }
  for (const child of node.content ?? []) checks.push(...collectTaskChecks(child));
  return checks;
}

/** A plain item inside a mixed task list: no checkbox, no `[ ]` in the source. */
function isPlainTaskMarker(value: unknown): boolean {
  return value === false || value === null;
}

function stripTaskChecked(node: JSONContent): JSONContent {
  return {
    ...node,
    ...(node.attrs !== undefined
      ? { attrs: { ...node.attrs, ...(node.type === "taskItem" ? { checked: undefined } : {}) } }
      : {}),
    ...(node.content !== undefined ? { content: node.content.map(stripTaskChecked) } : {}),
    ...(node.marks !== undefined
      ? {
          marks: node.marks.map((mark) =>
            mark.attrs !== undefined ? { ...mark, attrs: { ...mark.attrs } } : mark,
          ),
        }
      : {}),
  };
}

/**
 * Applies each checkbox edit as a one-character splice, keeping list bytes and
 * bullet markers intact; a literal `[x]` in item text cannot shift the index.
 */
function toggledTaskBlockText(
  document: MarkdownDocument,
  block: SourceBlock,
  toggles: ReadonlyArray<TaskToggle>,
): string | null {
  const markers = taskMarkerOffsets(block, document.text);
  let updated = document.text;
  for (const toggle of toggles) {
    const marker = markers[toggle.index];
    if (marker === undefined) return null;
    updated = setMarkdownTaskChecked(updated, marker.offset, toggle.checked);
  }
  return updated === document.text ? null : updated.slice(block.start, block.end);
}

interface TaskMarkerOffset {
  /** Absolute offset of the `[ ` group inside the document text. */
  readonly offset: number;
  readonly checked: boolean;
}

function taskMarkerOffsets(block: SourceBlock, text: string): TaskMarkerOffset[] {
  const markers: TaskMarkerOffset[] = [];
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    const candidate = node as {
      readonly type?: string;
      readonly checked?: unknown;
      readonly position?: { readonly start?: { readonly offset?: number } };
      readonly children?: ReadonlyArray<unknown>;
    };
    if (
      candidate.type === "listItem" &&
      typeof candidate.checked === "boolean" &&
      typeof candidate.position?.start?.offset === "number"
    ) {
      const start = candidate.position.start.offset;
      const marker = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(\[[ xX]\])/u.exec(text.slice(start));
      const group = marker?.[1];
      if (marker !== null && group !== undefined) {
        markers.push({
          offset: start + marker[0].length - group.length,
          checked: candidate.checked,
        });
      }
    }
    for (const child of candidate.children ?? []) visit(child);
  };
  if (block.ast !== null) visit(block.ast);
  return markers;
}

/** Serializes one top-level editor node back to Markdown. */
export function serializeMarkdownNode(
  node: JSONContent,
  options: MarkdownNodeSerializationOptions = {},
): string {
  const block = options.block;
  switch (node.type) {
    case "paragraph":
      return serializeInline(node.content ?? []);
    case "heading": {
      const level = Math.min(Math.max(Number(node.attrs?.level ?? 1), 1), 6);
      const text = serializeInline(node.content ?? []);
      return text.length === 0 ? `${"#".repeat(level)}` : `${"#".repeat(level)} ${text}`;
    }
    case "blockquote":
      return quoteBlock(serializeChildBlocks(node.content ?? []));
    case "callout":
      return serializeCallout(node);
    case "bulletList":
      return serializeList(node, block, false);
    case "orderedList":
      return serializeList(node, block, true);
    case "taskList":
      return serializeTaskList(node, block);
    case "codeBlock":
      return serializeCodeBlock(node);
    case "mermaid":
      return serializeMermaid(node);
    case "linxTable":
      return serializeTable(node, options);
    case "frontmatter":
    case "htmlComment":
    case "protectedBlock":
    case "opaqueBlock":
    case "footnoteDefinition":
      return typeof node.attrs?.raw === "string" ? node.attrs.raw : "";
    case "horizontalRule":
      return "---";
    default:
      return block?.raw ?? "";
  }
}

export function markdownJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => markdownJsonEqual(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => key in rightRecord && markdownJsonEqual(leftRecord[key], rightRecord[key]),
  );
}

function editorNodeForBlock(source: MarkdownSourceDocument, block: SourceBlock): JSONContent {
  const ast = block.ast;
  if (ast === null) {
    if (block.kind === "protected") {
      return {
        type: "protectedBlock",
        attrs: { raw: block.raw, name: protectedName(block.raw) },
      };
    }
    return { type: "opaqueBlock", attrs: { raw: block.raw } };
  }

  switch (ast.type) {
    case "yaml":
      return { type: "frontmatter", attrs: { raw: block.raw } };
    case "html":
      return block.type === "htmlComment"
        ? { type: "htmlComment", attrs: { raw: block.raw } }
        : { type: "opaqueBlock", attrs: { raw: block.raw } };
    case "paragraph":
      return { type: "paragraph", content: inlineContent(ast.children, block) };
    case "heading":
      return {
        type: "heading",
        attrs: { level: ast.depth },
        content: inlineContent(ast.children, block),
      };
    case "blockquote":
      return blockquoteNode(ast, block, source);
    case "list":
      return listNode(ast, block, source);
    case "code":
      return codeNode(ast, block);
    case "table":
      return tableNode(ast, block);
    case "footnoteDefinition":
      return {
        type: "footnoteDefinition",
        attrs: { label: ast.identifier, raw: block.raw },
      };
    case "thematicBreak":
      return { type: "horizontalRule" };
    default:
      return { type: "opaqueBlock", attrs: { raw: block.raw } };
  }
}

function withBlockId(node: JSONContent, blockId: string): JSONContent {
  return { ...node, attrs: { ...node.attrs, [MARKDOWN_BLOCK_ID_ATTRIBUTE]: blockId } };
}

/** Tiptap materializes the global `blockId` attribute on nested blocks too. */
function withNestedBlockIds(node: JSONContent): JSONContent {
  const withChildren: JSONContent =
    node.content === undefined ? node : { ...node, content: node.content.map(withNestedBlockIds) };
  if (node.type === undefined || !BLOCK_NODE_TYPE_SET.has(node.type)) return withChildren;
  return {
    ...withChildren,
    attrs: { ...node.attrs, [MARKDOWN_BLOCK_ID_ATTRIBUTE]: null },
  };
}

function blockIdOf(node: JSONContent): string | null {
  const value = node.attrs?.[MARKDOWN_BLOCK_ID_ATTRIBUTE];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function protectedName(raw: string): string {
  return CONTROLLED_START.exec(raw)?.[1] ?? "protected";
}

function inlineContent(
  children: ReadonlyArray<PhrasingContent>,
  block: SourceBlock,
  quoteDepth = 0,
): JSONContent[] {
  return inlineNodes(children, { block, hints: block.inlineHints, quoteDepth }, []);
}

interface MarkdownJsonMark {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
}

function inlineNodes(
  children: ReadonlyArray<PhrasingContent>,
  context: InlineContext,
  marks: ReadonlyArray<MarkdownJsonMark>,
): JSONContent[] {
  const nodes: JSONContent[] = [];
  for (const child of children) {
    switch (child.type) {
      case "text": {
        const start = child.position?.start.offset ?? context.block.start;
        nodes.push(...textNodes(child.value, start, context.hints, marks));
        break;
      }
      case "strong":
        nodes.push(...inlineNodes(child.children, context, [...marks, { type: "bold" }]));
        break;
      case "emphasis":
        nodes.push(...inlineNodes(child.children, context, [...marks, { type: "italic" }]));
        break;
      case "delete":
        nodes.push(...inlineNodes(child.children, context, [...marks, { type: "strike" }]));
        break;
      case "inlineCode":
        nodes.push({ type: "text", text: child.value, marks: [...marks, { type: "code" }] });
        break;
      case "link": {
        const linkMark: MarkdownJsonMark = {
          type: "link",
          attrs: {
            href: child.url,
            ...(child.title !== null && child.title !== undefined ? { title: child.title } : {}),
          },
        };
        nodes.push(...inlineNodes(child.children, context, [...marks, linkMark]));
        break;
      }
      case "break":
        nodes.push({ type: "hardBreak" });
        break;
      case "footnoteReference":
        nodes.push({
          type: "footnoteReference",
          attrs: {
            label: child.identifier,
            raw: `[^${child.label ?? child.identifier}]`,
          },
        });
        break;
      case "image":
        nodes.push({
          type: "image",
          attrs: {
            src: child.url,
            alt: child.alt ?? "",
            ...(child.title !== null && child.title !== undefined ? { title: child.title } : {}),
          },
        });
        break;
      case "linkReference":
      case "imageReference":
        // Reference-style syntax resolves through a definition elsewhere in the
        // document. Keep the exact source fragment so editing this paragraph cannot
        // silently drop `[label][id]` or `![alt][id]`.
        nodes.push({
          type: "referenceLink",
          attrs: {
            raw: inlineRaw(child, context) || reconstructReference(child),
            image: child.type === "imageReference",
          },
          ...(marks.length === 0 ? {} : { marks: [...marks] }),
        });
        break;
      case "html":
        nodes.push(
          ...textNodes(child.value, child.position?.start.offset ?? context.block.start, [], marks),
        );
        break;
      default:
        break;
    }
  }
  return nodes;
}

function textNodes(
  value: string,
  start: number,
  hints: ReadonlyArray<MarkdownInlineHint>,
  marks: ReadonlyArray<MarkdownJsonMark>,
): JSONContent[] {
  const end = start + value.length;
  const applicable = hints
    .filter(
      (hint) =>
        hint.kind !== "callout" && hint.start >= start && hint.end <= end && hint.end > hint.start,
    )
    .sort((left, right) => left.start - right.start || left.end - right.end);

  const nodes: JSONContent[] = [];
  let cursor = 0;
  const pushText = (text: string) => {
    if (text.length === 0) return;
    nodes.push(
      marks.length === 0 ? { type: "text", text } : { type: "text", text, marks: [...marks] },
    );
  };

  for (const hint of applicable) {
    const hintStart = hint.start - start;
    const hintEnd = hint.end - start;
    if (hintStart < cursor || hintEnd > value.length) continue;
    pushText(value.slice(cursor, hintStart));
    const raw = value.slice(hintStart, hintEnd);
    switch (hint.kind) {
      case "highlight": {
        const inner = raw.slice(2, -2);
        if (inner.length > 0) {
          nodes.push({
            type: "text",
            text: inner,
            marks: [...marks, { type: "highlight" }],
          });
        }
        break;
      }
      case "wikilink": {
        const body = WIKILINK_BODY.exec(raw);
        if (body?.[1] !== undefined) {
          nodes.push({
            type: "wikiLink",
            attrs: {
              target: body[1].trim(),
              alias: body[2]?.trim() ?? null,
              raw,
            },
          });
        } else {
          pushText(raw);
        }
        break;
      }
      case "obsidian-comment":
        nodes.push({ type: "obsidianComment", attrs: { raw } });
        break;
      default:
        pushText(raw);
        break;
    }
    cursor = hintEnd;
  }
  pushText(value.slice(cursor));
  return nodes;
}

function blockquoteNode(
  node: Blockquote,
  block: SourceBlock,
  source: MarkdownSourceDocument,
  quoteDepth = 1,
): JSONContent {
  const callout = calloutFromBlockquote(node);
  if (callout !== null) {
    const content: JSONContent[] = [];
    const first = node.children[0];
    if (first?.type === "paragraph") {
      const stripped = stripInlinePrefix(
        inlineContent(first.children, block, quoteDepth),
        callout.headerLength,
      );
      content.push({ type: "paragraph", content: stripped });
      const rest = node.children
        .slice(1)
        .map((child) => blockNode(child, block, source, quoteDepth));
      content.push(...rest);
    } else {
      content.push(...node.children.map((child) => blockNode(child, block, source, quoteDepth)));
    }
    return {
      type: "callout",
      attrs: {
        calloutType: callout.type,
        title: callout.title,
        fold: callout.fold,
      },
      content,
    };
  }
  return {
    type: "blockquote",
    content: node.children.map((child) => blockNode(child, block, source, quoteDepth)),
  };
}

function calloutFromBlockquote(
  node: Blockquote,
): { type: string; title: string; fold: string; headerLength: number } | null {
  const first = node.children[0];
  if (first?.type !== "paragraph") return null;
  const text = mdastInlineText(first.children);
  const firstLine = text.split("\n")[0] ?? "";
  const marker = CALLOUT_MARKER.exec(firstLine);
  if (marker?.[1] === undefined) return null;
  const headerLength = text.includes("\n") ? firstLine.length + 1 : text.length;
  return {
    type: marker[1].toLowerCase(),
    title: (marker[3] ?? "").trim(),
    fold: marker[2] ?? "",
    headerLength,
  };
}

function listNode(
  node: List,
  block: SourceBlock,
  source: MarkdownSourceDocument,
  quoteDepth = 0,
): JSONContent {
  const task = node.children.some(isTaskItem);
  const content = node.children.map((item) => listItemNode(item, task, block, source, quoteDepth));
  if (task) return { type: "taskList", content };
  return {
    type: node.ordered === true ? "orderedList" : "bulletList",
    attrs:
      node.ordered === true
        ? { start: typeof node.start === "number" ? node.start : 1, type: null }
        : {},
    content,
  };
}

function isTaskItem(item: ListItem): boolean {
  return typeof item.checked === "boolean";
}

function listItemNode(
  item: ListItem,
  task: boolean,
  block: SourceBlock,
  source: MarkdownSourceDocument,
  quoteDepth: number,
): JSONContent {
  const children = item.children.map((child) => blockNode(child, block, source, quoteDepth));
  if (task) {
    const checked = item.checked === true;
    if (children.length === 0) children.push({ type: "paragraph" });
    return {
      type: "taskItem",
      attrs: {
        checked,
        taskMarker: isTaskItem(item) ? true : null,
        sourceMarker: sourceListItemMarker(item, source),
      },
      content: children,
    };
  }
  if (children[0]?.type !== "paragraph") children.unshift({ type: "paragraph" });
  return { type: "listItem", content: children };
}

/** The exact delimiter this item used (`*`, `-`, `+`, `1.`, ...), before any edit. */
function sourceListItemMarker(item: ListItem, source: MarkdownSourceDocument): string | null {
  const offset = item.position?.start?.offset;
  if (typeof offset !== "number") return null;
  const lineEnd = source.text.indexOf("\n", offset);
  const line = source.text.slice(offset, lineEnd === -1 ? source.text.length : lineEnd);
  const match = /^([-+*]|\d{1,9}[.)])(?=\s|$)/u.exec(line);
  return match?.[1] ?? null;
}

function codeNode(node: Code, block: SourceBlock): JSONContent {
  const fence = block.hints.fence;
  const language = node.lang ?? "";
  if (MERMAID_LANGUAGES.has(language.toLowerCase())) {
    return {
      type: "mermaid",
      attrs: {
        code: node.value,
        fenceMarker: fence?.marker ?? "`",
        fenceLength: fence?.length ?? 3,
      },
    };
  }
  return {
    type: "codeBlock",
    attrs: {
      language,
      fenceMarker: fence?.marker ?? "`",
      fenceLength: fence?.length ?? 3,
    },
    content: node.value.length === 0 ? [] : [{ type: "text", text: node.value }],
  };
}

function tableNode(node: Table, block: SourceBlock): JSONContent {
  const align = normalizeAlign(node.align);
  return {
    type: "linxTable",
    attrs: { align },
    content: node.children.map((row) => tableRowNode(row, align, block)),
  };
}

function tableRowNode(
  row: TableRow,
  align: ReadonlyArray<AlignType>,
  block: SourceBlock,
): JSONContent {
  return {
    type: "linxTableRow",
    content: row.children.map((cell, columnIndex) =>
      tableCellNode(cell, columnIndex, align, block),
    ),
  };
}

function tableCellNode(
  cell: TableCell,
  columnIndex: number,
  align: ReadonlyArray<AlignType>,
  block: SourceBlock,
): JSONContent {
  return {
    type: "linxTableCell",
    attrs: { align: align[columnIndex] ?? null },
    content: inlineContent(cell.children, block).map((node) =>
      isTableCellLineBreak(node) ? { type: "hardBreak" } : node,
    ),
  };
}

/**
 * GFM has no physical line break inside a cell, so an editor line break round-trips as
 * `<br>`: the parser restores it and the serializer writes it back without splitting the row.
 */
function isTableCellLineBreak(node: JSONContent): boolean {
  return node.type === "text" && node.marks === undefined && /^<br\s*\/?>$/iu.test(node.text ?? "");
}

function normalizeAlign(
  align: ReadonlyArray<AlignType> | null | undefined,
): ReadonlyArray<AlignType> {
  return (align ?? []).map((value) => value ?? null);
}

function blockNode(
  node: RootContent,
  block: SourceBlock,
  source: MarkdownSourceDocument,
  quoteDepth: number,
): JSONContent {
  switch (node.type) {
    case "paragraph":
      return { type: "paragraph", content: inlineContent(node.children, block, quoteDepth) };
    case "heading":
      return {
        type: "heading",
        attrs: { level: node.depth },
        content: inlineContent(node.children, block, quoteDepth),
      };
    case "blockquote":
      return blockquoteNode(node, block, source, quoteDepth + 1);
    case "list":
      return listNode(node, block, source, quoteDepth);
    case "code":
      return codeNode(node, block);
    case "table":
      return tableNode(node, block);
    case "thematicBreak":
      return { type: "horizontalRule" };
    default: {
      const raw = rawSlice(source, node, block);
      if (node.type === "footnoteDefinition") {
        return { type: "footnoteDefinition", attrs: { label: node.identifier, raw } };
      }
      return { type: "opaqueBlock", attrs: { raw } };
    }
  }
}

function rawSlice(
  source: MarkdownSourceDocument,
  node: RootContent,
  fallback: SourceBlock,
): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start !== "number" || typeof end !== "number") return fallback.raw;
  return source.text.slice(start, end);
}

function inlineRaw(node: PhrasingContent, { block, quoteDepth }: InlineContext): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start !== "number" || typeof end !== "number") return "";
  const raw = block.raw.slice(start - block.start, end - block.start);
  if (quoteDepth === 0 || !raw.includes("\n")) return raw;
  // quoteBlock() writes the enclosing quote markers on each line.
  const prefix = new RegExp("(\r?\n)(?:[ \t]*>[ \t]?){1," + quoteDepth + "}", "gu");
  return raw.replace(prefix, "$1");
}

/** A best-effort spelling when the parser did not record source positions. */
function reconstructReference(
  node: Extract<PhrasingContent, { type: "linkReference" | "imageReference" }>,
): string {
  const label =
    node.type === "imageReference"
      ? (node.alt ?? node.label ?? node.identifier)
      : mdastInlineText(node.children) || (node.label ?? node.identifier);
  const prefix = node.type === "imageReference" ? "!" : "";
  switch (node.referenceType) {
    case "collapsed":
      return `${prefix}[${label}][]`;
    case "shortcut":
      return `${prefix}[${label}]`;
    default:
      return `${prefix}[${label}][${node.identifier}]`;
  }
}

function mdastInlineText(nodes: ReadonlyArray<PhrasingContent>): string {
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
        text += mdastInlineText(node.children);
        break;
      case "image":
      case "imageReference":
        text += node.alt ?? "";
        break;
      case "break":
        text += "\n";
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

function stripInlinePrefix(nodes: ReadonlyArray<JSONContent>, count: number): JSONContent[] {
  let remaining = Math.max(0, count);
  const stripped: JSONContent[] = [];
  for (const node of nodes) {
    if (remaining === 0) {
      stripped.push(node);
      continue;
    }
    if (node.type !== "text") {
      stripped.push(node);
      continue;
    }
    const text = node.text ?? "";
    if (text.length <= remaining) {
      remaining -= text.length;
      continue;
    }
    stripped.push({ ...node, text: text.slice(remaining) });
    remaining = 0;
  }
  return stripped;
}

function serializeChildBlocks(nodes: ReadonlyArray<JSONContent>): string {
  return nodes.map((node) => serializeMarkdownNode(node)).join("\n\n");
}

function quoteBlock(text: string): string {
  if (text.length === 0) return ">";
  return text
    .split("\n")
    .map((line) => (line.length === 0 ? ">" : `> ${line}`))
    .join("\n");
}

function serializeCallout(node: JSONContent): string {
  const type = String(node.attrs?.calloutType ?? "note");
  const title = typeof node.attrs?.title === "string" ? node.attrs.title : "";
  const fold = typeof node.attrs?.fold === "string" ? node.attrs.fold : "";
  const header = `> [!${type.toUpperCase()}]${fold}${title.length > 0 ? ` ${title}` : ""}`;
  const body = serializeChildBlocks(node.content ?? []);
  if (body.length === 0) return header;
  return `${header}\n${quoteBlock(body)}`;
}

function serializeList(
  node: JSONContent,
  block: SourceBlock | undefined,
  ordered: boolean,
): string {
  const items = node.content ?? [];
  const hint = block?.hints.list;
  const bulletMarker = hint !== undefined && !hint.ordered ? hint.marker : "-";
  const startValue =
    typeof node.attrs?.start === "number"
      ? node.attrs.start
      : hint !== undefined && hint.ordered
        ? Number.parseInt(hint.marker, 10)
        : 1;
  const delimiter = hint !== undefined && hint.ordered ? hint.marker.slice(-1) : ".";
  return items
    .map((item, index) => {
      const marker = ordered ? `${startValue + index}${delimiter}` : bulletMarker;
      return serializeListItem(item, marker);
    })
    .join("\n");
}

function serializeTaskList(node: JSONContent, block: SourceBlock | undefined): string {
  const hint = block?.hints.list;
  const bulletMarker = hint !== undefined && !hint.ordered ? hint.marker : "-";
  const startValue = hint !== undefined && hint.ordered ? Number.parseInt(hint.marker, 10) : 1;
  const delimiter = hint !== undefined && hint.ordered ? hint.marker.slice(-1) : ".";
  return (node.content ?? [])
    .map((item, index) => {
      // Every item, plain or task, keeps the marker it had in the source. A
      // whole-list rewrite must stay one list and stay ordered when it was.
      const fallback = hint?.ordered === true ? `${startValue + index}${delimiter}` : bulletMarker;
      const marker = originalTaskItemMarker(item) ?? fallback;
      if (isPlainTaskMarker(item.attrs?.taskMarker)) {
        return serializeListItem(item, marker);
      }
      // The checkbox is item content, so continuation blocks align under the list
      // marker itself, not under the checkbox.
      return serializeListItem(
        item,
        `${marker} [${item.attrs?.checked === true ? "x" : " "}]`,
        marker.length,
      );
    })
    .join("\n");
}

function originalTaskItemMarker(item: JSONContent): string | null {
  const marker = item.attrs?.sourceMarker;
  if (typeof marker !== "string") return null;
  return /^(?:[-+*]|\d{1,9}[.)])$/u.test(marker) ? marker : null;
}

function serializeListItem(item: JSONContent, marker: string, markerWidth = marker.length): string {
  const blocks = item.content ?? [];
  const [first, ...rest] = blocks;
  const firstText = first === undefined ? "" : serializeMarkdownNode(first);
  // Continuation lines belong to this item only when indented to its content
  // column: the real marker width plus one space (`10. ` is four). A fixed two
  // spaces tore mixed ordered lists into extra top-level lists.
  const indent = markerWidth + 1;
  const newline = firstText.indexOf("\n");
  let output = firstText.length === 0 ? marker : `${marker} ${firstText}`;
  if (newline !== -1) {
    output = `${marker} ${firstText.slice(0, newline + 1)}${indentBlock(firstText.slice(newline + 1), indent)}`;
  }
  for (const child of rest) {
    const text = serializeMarkdownNode(child);
    output += (child.type === "paragraph" ? "\n\n" : "\n") + indentBlock(text, indent);
  }
  return output;
}

function indentBlock(text: string, spaces: number): string {
  const indent = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length === 0 ? line : `${indent}${line}`))
    .join("\n");
}

function serializeCodeBlock(node: JSONContent): string {
  const marker = node.attrs?.fenceMarker === "~" ? "~" : "`";
  const baseLength = Math.max(3, Number(node.attrs?.fenceLength ?? 3));
  const language = typeof node.attrs?.language === "string" ? node.attrs.language : "";
  const content = (node.content ?? []).map((child) => child.text ?? "").join("");
  const length = Math.max(baseLength, longestRun(content, marker) + 1);
  return fence(marker.repeat(length), language, content);
}

function serializeMermaid(node: JSONContent): string {
  const marker = node.attrs?.fenceMarker === "~" ? "~" : "`";
  const baseLength = Math.max(3, Number(node.attrs?.fenceLength ?? 3));
  const code = typeof node.attrs?.code === "string" ? node.attrs.code : "";
  const length = Math.max(baseLength, longestRun(code, marker) + 1);
  return fence(marker.repeat(length), "mermaid", code);
}

/** The longest run of `character`, so a fence always outlives its own body. */
function longestRun(text: string, character: string): number {
  let longest = 0;
  let run = 0;
  for (const current of text) {
    run = current === character ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

function fence(boundary: string, info: string, content: string): string {
  const body = content.replace(/\r\n|\n/gu, "\n");
  const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
  return `${boundary}${info}\n${trimmed}\n${boundary}`;
}

function serializeTable(node: JSONContent, options: MarkdownNodeSerializationOptions): string {
  const rows = node.content ?? [];
  const align = Array.isArray(node.attrs?.align)
    ? (node.attrs.align as ReadonlyArray<AlignType>)
    : [];
  const singleCell = singleCellChange(node, options.baseNode);
  if (singleCell !== null && options.block !== undefined) {
    const text = singleCell.text;
    if (!/[\r\n]/u.test(text)) {
      return editMarkdownTableCell(options.block, {
        row: singleCell.row,
        column: singleCell.column,
        text,
      });
    }
  }

  const lines: string[] = [];
  const header = rows[0];
  const columnCount = Math.max(header?.content?.length ?? 0, align.length);
  const headerCells = cellTexts(header, columnCount);
  lines.push(formatTableRow(headerCells));
  lines.push(formatDelimiter(align, columnCount));
  for (const row of rows.slice(1)) {
    lines.push(formatTableRow(cellTexts(row, columnCount)));
  }
  return lines.join("\n");
}

function cellTexts(row: JSONContent | undefined, columnCount: number): string[] {
  const cells = row?.content ?? [];
  return Array.from({ length: columnCount }, (_, index) => {
    const cell = cells[index];
    return escapeTableCellText(serializeInline(cell?.content ?? [], { tableCell: true }));
  });
}

function formatTableRow(cells: ReadonlyArray<string>): string {
  return `| ${cells.join(" | ")} |`;
}

function formatDelimiter(align: ReadonlyArray<AlignType>, columnCount: number): string {
  const cells = Array.from({ length: columnCount }, (_, index) => {
    switch (align[index]) {
      case "left":
        return ":---";
      case "center":
        return ":---:";
      case "right":
        return "---:";
      default:
        return "---";
    }
  });
  return formatTableRow(cells);
}

function singleCellChange(
  node: JSONContent,
  baseNode: JSONContent | undefined,
): { readonly row: number; readonly column: number; readonly text: string } | null {
  if (baseNode?.type !== "linxTable") return null;
  const rows = node.content ?? [];
  const baseRows = baseNode.content ?? [];
  if (rows.length !== baseRows.length) return null;
  let changed: { row: number; column: number } | null = null;
  for (let row = 0; row < rows.length; row += 1) {
    const cells = rows[row]?.content ?? [];
    const baseCells = baseRows[row]?.content ?? [];
    if (cells.length !== baseCells.length) return null;
    for (let column = 0; column < cells.length; column += 1) {
      const cell = cells[column];
      const baseCell = baseCells[column];
      if (markdownJsonEqual(cell, baseCell)) continue;
      if (changed !== null) return null;
      changed = { row, column };
    }
  }
  if (changed === null) return null;
  const cell = rows[changed.row]?.content?.[changed.column];
  return {
    row: changed.row,
    column: changed.column,
    text: serializeInline(cell?.content ?? [], { tableCell: true }),
  };
}

interface InlineSerializationOptions {
  /** A cell is one physical table line, so `hardBreak` must not write a real newline. */
  readonly tableCell?: boolean;
}

function serializeInline(
  nodes: ReadonlyArray<JSONContent>,
  options: InlineSerializationOptions = {},
): string {
  const inline = nodes.map((node) => ({
    text: serializeInlineNode(node, options),
    marks: inlineMarks(node),
  }));
  let index = 0;
  const serializeRun = (depth: number, limit: number): string => {
    let output = "";
    while (index < limit) {
      const item = inline[index]!;
      const mark = item.marks[depth];
      if (mark === undefined) {
        output += item.text;
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < limit && markdownJsonEqual(mark, inline[end]?.marks[depth])) end += 1;
      output += wrapInlineMark(serializeRun(depth + 1, end), mark);
    }
    return output;
  };
  return serializeRun(0, inline.length);
}

const INLINE_MARK_ORDER = ["link", "bold", "italic", "strike", "highlight", "code"];

function inlineMarks(node: JSONContent): JSONContent[] {
  if (node.type !== "text" && node.type !== "referenceLink") return [];
  const marks = node.marks ?? [];
  return INLINE_MARK_ORDER.flatMap((type) => marks.find((mark) => mark.type === type) ?? []);
}

function serializeInlineNode(node: JSONContent, options: InlineSerializationOptions): string {
  switch (node.type) {
    case "text": {
      const text = node.text ?? "";
      return node.marks?.some((mark) => mark.type === "code") ? text : escapeMarkdownText(text);
    }
    case "hardBreak":
      return options.tableCell === true ? "<br>" : "\\\n";
    case "wikiLink":
      return typeof node.attrs?.raw === "string"
        ? node.attrs.raw
        : `[[${String(node.attrs?.target ?? "")}]]`;
    case "referenceLink":
      return typeof node.attrs?.raw === "string" ? node.attrs.raw : "";
    case "obsidianComment":
      return typeof node.attrs?.raw === "string" ? node.attrs.raw : "%% %%";
    case "footnoteReference":
      return typeof node.attrs?.raw === "string"
        ? node.attrs.raw
        : `[^${String(node.attrs?.label ?? "")}]`;
    case "image": {
      const alt = String(node.attrs?.alt ?? "");
      const src = formatMarkdownDestination(String(node.attrs?.src ?? ""));
      const title = typeof node.attrs?.title === "string" ? ` "${node.attrs.title}"` : "";
      return `![${alt}](${src}${title})`;
    }
    default:
      if (node.content !== undefined) return serializeInline(node.content, options);
      return node.text ?? "";
  }
}

function hasBalancedParens(value: string): boolean {
  let depth = 0;
  for (const character of value) {
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return depth === 0;
}

function formatMarkdownDestination(destination: string): string {
  if (destination.length === 0) return "";
  if (!/[\s\u0000-\u001F\u007F<>\\]/u.test(destination) && hasBalancedParens(destination)) {
    return destination;
  }
  return `<${destination.replace(/[\\<>]/gu, "\\$&")}>`;
}

function wrapInlineMark(text: string, mark: JSONContent): string {
  switch (mark.type) {
    case "code":
      return wrapCode(text);
    case "highlight":
      return `==${text}==`;
    case "strike":
      return `~~${text}~~`;
    case "italic":
      return `*${text}*`;
    case "bold":
      return `**${text}**`;
    case "link": {
      const href = formatMarkdownDestination(String(mark.attrs?.href ?? ""));
      const title = typeof mark.attrs?.title === "string" ? ` "${mark.attrs.title}"` : "";
      return `[${text}](${href}${title})`;
    }
    default:
      return text;
  }
}

export interface MarkdownInlineSourceOffsets {
  /** The exact Markdown this inline node serializes to. */
  readonly source: string;
  /** Offset of the first plain character inside `source` (after opening marks). */
  readonly textStart: number;
  /** Offset just past the last plain character, before closing marks. */
  readonly textEnd: number;
}

/**
 * Maps a Tiptap inline node to its Markdown spelling and to the offset of its
 * editable text inside that spelling. Used to bind editor selections to source
 * ranges without a global text search.
 */
export function markdownInlineSourceOffsets(node: JSONContent): MarkdownInlineSourceOffsets {
  const text = serializeInlineNode(node, {});
  const source = inlineMarks(node).reduceRight(wrapInlineMark, text);
  if (node.type !== "text") return { source, textStart: 0, textEnd: source.length };
  const textStart = markdownOpenLength(node, text);
  return { source, textStart, textEnd: textStart + text.length };
}

/** Length of the escaped Markdown for the first `plainLength` characters of `text`. */
export function markdownInlineTextPrefixLength(node: JSONContent, plainLength: number): number {
  return serializeInlineNode({ ...node, text: node.text?.slice(0, plainLength) ?? "" }, {}).length;
}

/** Opening wrapper length, in the same order the serializer nests them. */
function markdownOpenLength(node: JSONContent, escapedText: string): number {
  const marks = node.marks ?? [];
  const has = (type: string) => marks.some((mark) => mark.type === type);
  let length = 0;
  if (has("link")) length += 1; // [
  if (has("bold")) length += 2;
  if (has("italic")) length += 1;
  if (has("strike")) length += 2;
  if (has("highlight")) length += 2;
  if (has("code")) {
    const longest = Math.max(0, ...(escapedText.match(/`+/gu) ?? []).map((run) => run.length));
    length += longest + 1;
    if (needsCodeSpanPadding(escapedText)) length += 1;
  }
  return length;
}

function needsCodeSpanPadding(text: string): boolean {
  if (text.length === 0) return false;
  if (text.startsWith("`") || text.endsWith("`")) return true;
  return text.startsWith(" ") && text.endsWith(" ") && /[^ ]/u.test(text);
}

function wrapCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  const boundary = "`".repeat(longest + 1);
  const padded = needsCodeSpanPadding(text) ? ` ${text} ` : text;
  return `${boundary}${padded}${boundary}`;
}

function escapeMarkdownText(text: string): string {
  return text
    .replace(/\\/gu, "\\\\")
    .replace(/`/gu, "\\`")
    .replace(/([*_[\]])/gu, "\\$1")
    .replace(/^(\s*)(#{1,6}\s)/gmu, "$1\\$2")
    .replace(/^(\s*)([-+*]\s)/gmu, "$1\\$2")
    .replace(/^(\s*)(\d{1,9}[.)]\s)/gmu, "$1\\$2");
}
