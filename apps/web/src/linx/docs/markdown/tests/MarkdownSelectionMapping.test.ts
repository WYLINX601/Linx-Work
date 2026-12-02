import { getSchema } from "@tiptap/core";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { describe, expect, it } from "vite-plus/test";

import { buildMarkdownEditorContent, serializeMarkdownEditorContent } from "../MarkdownCodec";
import { parseMarkdownDocument } from "../MarkdownDocument";
import { createMarkdownEditorExtensions } from "../MarkdownEditorExtensions";
import {
  markdownSourceRangeForEditorSelection,
  visibleTextRanges,
} from "../MarkdownSelectionMapping";

function setup(source: string) {
  const document = parseMarkdownDocument(source);
  const { content, baseNodes } = buildMarkdownEditorContent(document);
  const serialization = serializeMarkdownEditorContent(document, content, baseNodes);
  const schema = getSchema(createMarkdownEditorExtensions());
  const doc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
  return { serialization, doc };
}

function paragraphSelection(
  doc: ProseMirrorNode,
  paragraphIndex: number,
  textOffset: number,
  length: number,
): { readonly from: number; readonly to: number } {
  let selected: number | null = null;
  let index = 0;
  doc.forEach((_node, nodeOffset) => {
    if (index === paragraphIndex) selected = nodeOffset;
    index += 1;
  });
  if (selected === null) throw new Error(`Missing paragraph ${paragraphIndex}`);
  const from = selected + 1 + textOffset;
  return { from, to: from + length };
}

describe("markdownSourceRangeForEditorSelection", () => {
  it("maps duplicate paragraph text to the selected occurrence, not the first", () => {
    const source = "# 标题\n\n重复文本。\n\n重复文本。\n";
    const { serialization, doc } = setup(source);
    const second = source.lastIndexOf("重复文本。");
    const selection = paragraphSelection(doc, 2, 0, "重复文本。".length);

    expect(markdownSourceRangeForEditorSelection(doc, selection, serialization, source)).toEqual({
      start: second,
      end: second + "重复文本。".length,
    });
  });

  it("maps a selection crossing an inline bold mark to the inner text", () => {
    const source = "这是 **粗体**文字。\n";
    const { serialization, doc } = setup(source);
    const selection = paragraphSelection(doc, 0, "这是 ".length, "粗体文字".length);
    const start = source.indexOf("粗体");
    const end = source.indexOf("文字") + "文字".length;

    expect(markdownSourceRangeForEditorSelection(doc, selection, serialization, source)).toEqual({
      start,
      end,
    });
  });

  it("keeps a selection inside one block when identical text exists later", () => {
    const source = "第一段 重复。\n\n第二段 重复。\n";
    const { serialization, doc } = setup(source);
    const first = source.indexOf("重复。");
    const selection = paragraphSelection(doc, 0, "第一段 ".length, "重复。".length);

    expect(markdownSourceRangeForEditorSelection(doc, selection, serialization, source)).toEqual({
      start: first,
      end: first + "重复。".length,
    });
  });

  it("binds a bold selection to visible text instead of a link destination", () => {
    const source = "# [first](second) __second__\n";
    const { serialization, doc } = setup(source);
    const selection = paragraphSelection(doc, 0, "first ".length, "second".length);

    expect(markdownSourceRangeForEditorSelection(doc, selection, serialization, source)).toEqual({
      start: 20,
      end: 26,
    });
  });

  it("binds trailing text to its visible occurrence after an equal link destination", () => {
    const source = "# [x](<same>)same\n";
    const { serialization, doc } = setup(source);
    const selection = paragraphSelection(doc, 0, "x".length, "same".length);

    expect(markdownSourceRangeForEditorSelection(doc, selection, serialization, source)).toEqual({
      start: source.lastIndexOf("same"),
      end: source.lastIndexOf("same") + "same".length,
    });
  });

  it("maps an unterminated fence body when the file ends without a trailing newline", () => {
    const source = "```\n代码";

    expect(visibleTextRanges(source)).toEqual([{ start: 4, end: source.length }]);
  });

  it("maps a selection inside a fenced code block to its source body", () => {
    const source = "# T\n\n```\nabc\n```\n";
    const { serialization, doc } = setup(source);
    let codeBlockStart: number | null = null;
    let index = 0;
    doc.forEach((_node, offset) => {
      if (index === 1) codeBlockStart = offset;
      index += 1;
    });
    if (codeBlockStart === null) throw new Error("Missing code block");
    const start = source.indexOf("abc");

    expect(
      markdownSourceRangeForEditorSelection(
        doc,
        { from: codeBlockStart + 1, to: codeBlockStart + 4 },
        serialization,
        source,
      ),
    ).toEqual({ start, end: start + "abc".length });
  });
});
