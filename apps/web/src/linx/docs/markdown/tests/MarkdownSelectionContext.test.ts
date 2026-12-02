import { describe, expect, it } from "vite-plus/test";

import {
  blockAtOffset,
  blockText,
  headingPathAtOffset,
  lineNumberAtOffset,
  outlineOf,
  parseMarkdownDocument,
  selectionRangeLabel,
} from "../MarkdownDocument.ts";
import { markdownSelectionSnapshot } from "../MarkdownSelectionContext.ts";

const source = [
  "# 项目说明",
  "",
  "开篇。",
  "",
  "## 安装",
  "",
  "运行安装脚本。",
  "",
  "### 细节",
  "",
  "安装细节。",
  "",
  "## 使用",
  "",
  "使用说明。",
  "",
].join("\n");

describe("MarkdownDocument navigation", () => {
  it("builds an outline in document order", () => {
    const document = parseMarkdownDocument(source);

    expect(outlineOf(document).map((heading) => [heading.level, heading.text])).toEqual([
      [1, "项目说明"],
      [2, "安装"],
      [3, "细节"],
      [2, "使用"],
    ]);
  });

  it("returns the nested heading path for an offset", () => {
    const document = parseMarkdownDocument(source);
    const offset = source.indexOf("安装细节");

    expect(headingPathAtOffset(document, offset)).toEqual(["项目说明", "安装", "细节"]);
    expect(headingPathAtOffset(document, source.indexOf("使用说明"))).toEqual(["项目说明", "使用"]);
  });

  it("counts lines and labels selection ranges", () => {
    const document = parseMarkdownDocument(source);
    const start = source.indexOf("运行安装脚本");

    expect(lineNumberAtOffset(document.text, start)).toBe(7);
    expect(selectionRangeLabel(document.text, start, start + 4)).toBe("L7");
    expect(selectionRangeLabel(document.text, start, source.indexOf("安装细节") + 2)).toBe(
      "L7 to L11",
    );
  });

  it("treats headings inside fenced code as code, not navigation", () => {
    const document = parseMarkdownDocument("# 真标题\n\n```\n# 假标题\n```\n");

    expect(outlineOf(document).map((heading) => heading.text)).toEqual(["真标题"]);
  });

  it("finds the block at an offset and exposes its plain text", () => {
    const document = parseMarkdownDocument(source);
    const offset = source.indexOf("运行安装脚本");
    const block = blockAtOffset(document, offset);

    expect(block?.type).toBe("paragraph");
    expect(block === undefined ? null : blockText(block)).toBe("运行安装脚本。");
  });
});

describe("markdownSelectionSnapshot", () => {
  it("freezes the quote, heading path and range label", () => {
    const document = parseMarkdownDocument(source);
    const start = source.indexOf("安装细节");
    const snapshot = markdownSelectionSnapshot(document, start, start + "安装细节".length);

    expect(snapshot).toEqual({
      startOffset: start,
      endOffset: start + 4,
      quote: "安装细节",
      headingPath: ["项目说明", "安装", "细节"],
      rangeLabel: "L11",
    });
  });

  it("returns null for empty and out-of-range selections", () => {
    const document = parseMarkdownDocument(source);

    expect(markdownSelectionSnapshot(document, 12, 12)).toBeNull();
    expect(markdownSelectionSnapshot(document, -5, -1)).toBeNull();
  });

  it("clamps offsets past the end of the document", () => {
    const document = parseMarkdownDocument("短句。\n");
    const snapshot = markdownSelectionSnapshot(document, 0, 10_000);

    expect(snapshot?.endOffset).toBe(document.text.length);
    expect(snapshot?.quote).toBe(document.text);
  });
});
