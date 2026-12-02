import { describe, expect, it } from "vite-plus/test";

import { MARKDOWN_SAMPLES, markdownSample } from "../MarkdownSamples";
import {
  findBlockAtOffset,
  parseMarkdownSource,
  type MarkdownSourceDocument,
  type SourceBlock,
} from "../MarkdownSourceMap";

const editable = (doc: MarkdownSourceDocument) => doc.blocks.filter((block) => block.editable);

function expectContiguousSourceMap(doc: MarkdownSourceDocument) {
  let cursor = 0;
  for (const block of doc.blocks) {
    expect(block.raw).toBe(doc.text.slice(block.start, block.end));
    expect(block.start).toBeGreaterThanOrEqual(cursor);
    // Everything between two blocks is the original whitespace run, never content.
    expect(doc.text.slice(cursor, block.start)).toMatch(/^\s*$/u);
    cursor = block.end;
  }
  expect(doc.text.slice(cursor)).toMatch(/^\s*$/u);
}

function rawStartsWith(block: SourceBlock, prefix: string) {
  return block.raw.startsWith(prefix);
}

describe("MarkdownSourceMap over the twelve benchmark samples", () => {
  it("ships exactly the required benchmark categories", () => {
    expect(MARKDOWN_SAMPLES.map((sample) => sample.id)).toEqual([
      "agents-controlled",
      "yaml-frontmatter",
      "line-endings",
      "utf8-bom",
      "cjk-emoji",
      "gfm-table",
      "nested-lists",
      "code-fences",
      "highlight",
      "wikilink",
      "obsidian-comment",
      "raw-html",
    ]);
  });

  it.each(MARKDOWN_SAMPLES.map((sample) => [sample.id, sample] as const))(
    "maps %s onto contiguous UTF-16 block ranges",
    (_id, sample) => {
      const doc = parseMarkdownSource(sample.markdown);

      expect(doc.bom).toBe(sample.markdown.startsWith("\uFEFF"));
      expect(doc.text.startsWith("\uFEFF")).toBe(false);
      expect(doc.text).toBe(doc.bom ? sample.markdown.slice(1) : sample.markdown);
      expectContiguousSourceMap(doc);
      expect(doc.blocks.length).toBeGreaterThan(0);
    },
  );
});

describe("controlled block scanner", () => {
  it("keeps paired AGENTS markers inside one read-only block", () => {
    const doc = parseMarkdownSource(markdownSample("agents-controlled").markdown);
    const protectedBlocks = doc.blocks.filter((block) => block.kind === "protected");

    expect(protectedBlocks).toHaveLength(1);
    expect(protectedBlocks[0]?.editable).toBe(false);
    expect(protectedBlocks[0]?.raw.startsWith("<!-- AGENTS:START -->")).toBe(true);
    expect(protectedBlocks[0]?.raw.endsWith("<!-- AGENTS:END -->")).toBe(true);
    expect(protectedBlocks[0]?.raw).toContain("- 修改前先读 `AGENTS.md`");
    expect(doc.ranges).toEqual([
      {
        name: "AGENTS",
        status: "protected",
        start: protectedBlocks[0]?.start,
        end: protectedBlocks[0]?.end,
      },
    ]);
  });

  it("keeps text outside a controlled block editable", () => {
    const doc = parseMarkdownSource(markdownSample("agents-controlled").markdown);
    const paragraphs = editable(doc).filter((block) => block.type === "paragraph");

    expect(paragraphs.map((block) => block.raw)).toEqual(["以上约定由维护者管理。"]);
    expect(editable(doc).some((block) => block.raw === "<!-- AGENTS:START -->")).toBe(false);
  });

  it("marks an unclosed controlled block opaque through the end of the document", () => {
    const doc = parseMarkdownSource(markdownSample("raw-html").markdown);
    const unclosed = doc.text.indexOf("<!-- SAFE:START -->");
    const opaque = findBlockAtOffset(doc, unclosed);

    expect(opaque?.kind).toBe("opaque");
    expect(opaque?.editable).toBe(false);
    expect(opaque?.start).toBe(unclosed);
    expect(opaque?.end).toBe(doc.text.length);
    expect(findBlockAtOffset(doc, doc.text.indexOf("后续内容"))?.kind).toBe("opaque");
  });

  it("treats crossed START/END pairs as opaque for the rest of the document", () => {
    const source = [
      "<!-- A:START -->",
      "<!-- B:START -->",
      "内容",
      "<!-- A:END -->",
      "尾部",
      "",
    ].join("\n");
    const doc = parseMarkdownSource(source);
    const opaque = doc.blocks.find((block) => block.kind === "opaque");

    expect(opaque?.start).toBe(0);
    expect(opaque?.end).toBe(doc.text.length);
    expect(opaque?.editable).toBe(false);
    expect(doc.ranges).toEqual([{ name: "A", status: "opaque", start: 0, end: doc.text.length }]);
  });

  it("ignores controlled markers inside fenced code blocks", () => {
    const source = [
      "```md",
      "<!-- FAKE:START -->",
      "<!-- FAKE:END -->",
      "```",
      "",
      "正文。",
      "",
    ].join("\n");
    const doc = parseMarkdownSource(source);

    expect(doc.ranges).toEqual([]);
    expect(doc.blocks.map((block) => block.type)).toEqual(["code", "paragraph"]);
    expect(doc.blocks[0]?.raw).toContain("<!-- FAKE:START -->");
  });

  it("keeps a stray END marker read-only without swallowing later content", () => {
    const source = ["<!-- X:END -->", "", "正常段落。", ""].join("\n");
    const doc = parseMarkdownSource(source);

    expect(doc.blocks[0]?.kind).toBe("opaque");
    expect(doc.blocks[0]?.raw).toBe("<!-- X:END -->");
    expect(doc.blocks[1]?.kind).toBe("markdown");
    expect(doc.blocks[1]?.editable).toBe(true);
  });
});

describe("block model hints", () => {
  it("keeps YAML frontmatter as one editable block with its fences and key order", () => {
    const doc = parseMarkdownSource(markdownSample("yaml-frontmatter").markdown);
    const [frontmatter] = doc.blocks;

    expect(frontmatter?.kind).toBe("frontmatter");
    expect(frontmatter?.editable).toBe(true);
    expect(frontmatter?.raw.startsWith("---\ntitle: 发布计划 # 保留行内注释")).toBe(true);
    expect(frontmatter?.raw.endsWith("\n---")).toBe(true);
    expect(frontmatter?.raw.indexOf("title:")).toBeLessThan(
      frontmatter?.raw.indexOf("owner:") ?? 0,
    );
  });

  it("keeps CRLF and lone-LF blocks distinguishable in a mixed document", () => {
    const doc = parseMarkdownSource(markdownSample("line-endings").markdown);
    const middle = doc.blocks.find((block) => block.raw.includes("LF 第二行"));

    expect(doc.newline).toBe("crlf");
    expect(middle?.hints.newline).toBe("lf");
    expect(doc.blocks[0]?.hints.newline).toBe("crlf");
  });

  it("records fence marker, length, and info string", () => {
    const doc = parseMarkdownSource(markdownSample("code-fences").markdown);

    expect(doc.blocks.map((block) => block.hints.fence)).toEqual([
      { marker: "`", length: 3, info: "ts" },
      { marker: "`", length: 4, info: "md" },
      { marker: "~", length: 3, info: "python" },
    ]);
  });

  it("records GFM table alignment", () => {
    const doc = parseMarkdownSource(markdownSample("gfm-table").markdown);
    const table = doc.blocks.find((block) => block.type === "table");

    expect(table?.hints.table).toEqual({
      columnCount: 3,
      align: ["left", "center", "right"],
    });
  });

  it("records the list marker and orderedness", () => {
    const doc = parseMarkdownSource(markdownSample("nested-lists").markdown);
    const lists = doc.blocks.filter((block) => block.type === "list");

    expect(lists.map((block) => block.hints.list)).toEqual([
      { marker: "-", ordered: false },
      { marker: "1.", ordered: true },
    ]);
  });

  it("reports raw HTML blocks as opaque but single comments as editable", () => {
    const doc = parseMarkdownSource(markdownSample("raw-html").markdown);
    const html = doc.blocks.find((block) => rawStartsWith(block, '<div class="callout">'));
    const comment = doc.blocks.find((block) => rawStartsWith(block, "<!-- 普通 HTML 注释"));

    expect(html?.kind).toBe("opaque");
    expect(html?.editable).toBe(false);
    expect(comment?.kind).toBe("markdown");
    expect(comment?.type).toBe("htmlComment");
    expect(comment?.editable).toBe(true);
  });
});

describe("inline hints", () => {
  const hintsOf = (id: string) =>
    parseMarkdownSource(markdownSample(id).markdown).blocks.flatMap((block) => block.inlineHints);

  it("finds ==highlight== outside inline code", () => {
    const hints = hintsOf("highlight").filter((hint) => hint.kind === "highlight");

    expect(hints.map((hint) => hint.text)).toEqual(["==高亮文本==", "==第二处高亮=="]);
  });

  it("finds every [[wikilink]] form outside inline code", () => {
    const hints = hintsOf("wikilink").filter((hint) => hint.kind === "wikilink");

    expect(hints.map((hint) => hint.text)).toEqual([
      "[[项目文档]]",
      "[[项目文档|文档别名]]",
      "[[项目文档#视觉画布]]",
    ]);
  });

  it("finds inline and multi-line %%comments%%", () => {
    const hints = hintsOf("obsidian-comment").filter((hint) => hint.kind === "obsidian-comment");

    expect(hints.map((hint) => hint.text)).toEqual([
      "%%这是一条行内私有注释%%",
      "%%\n多行私有注释\n第二行\n%%",
    ]);
  });

  it("uses UTF-16 offsets around surrogate pairs", () => {
    const source = "😀 ==高亮== 中文";
    const doc = parseMarkdownSource(source);
    const [hint] = doc.blocks.flatMap((block) => block.inlineHints);

    expect(source.slice(0, 2)).toBe("😀");
    expect(hint?.start).toBe(3);
    expect(hint?.end).toBe(3 + "==高亮==".length);
    expect(source.slice(hint?.start, hint?.end)).toBe("==高亮==");
  });

  it("records Obsidian callouts", () => {
    const doc = parseMarkdownSource("> [!note] 标题\n> 正文内容\n");
    const [hint] = doc.blocks.flatMap((block) => block.inlineHints);

    expect(hint?.kind).toBe("callout");
    expect(hint?.text).toBe("> [!note] 标题");
  });
});
