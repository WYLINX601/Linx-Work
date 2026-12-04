import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { describe, expect, it } from "vite-plus/test";

import { markdownSample } from "../MarkdownSamples";
import { parseMarkdownSource } from "../MarkdownSourceMap";
import {
  applyTaskCheckbox,
  editMarkdownTableCell,
  ReadonlyMarkdownBlockError,
  replaceCodeBlockContent,
  serializeMarkdownDocument,
  serializeMarkdownEditor,
} from "../MarkdownPatchSerializer";

const agents = () => markdownSample("agents-controlled").markdown;

function paragraphBlock(markdown: string, contains: string) {
  const doc = parseMarkdownSource(markdown);
  const block = doc.blocks.find(
    (candidate) => candidate.type === "paragraph" && candidate.raw.includes(contains),
  );
  if (!block) throw new Error(`No paragraph containing: ${contains}`);
  return { doc, block };
}

describe("no-op serialization", () => {
  it("returns the original source byte for byte", () => {
    for (const id of ["agents-controlled", "gfm-table", "line-endings", "utf8-bom"]) {
      const source = markdownSample(id).markdown;
      const doc = parseMarkdownSource(source);

      expect(serializeMarkdownDocument(doc)).toBe(source);
    }
  });

  it("keeps an identity edit across every editable block byte-identical", () => {
    for (const id of ["agents-controlled", "yaml-frontmatter", "gfm-table", "code-fences"]) {
      const source = markdownSample(id).markdown;
      const doc = parseMarkdownSource(source);
      const edits = doc.blocks
        .filter((block) => block.editable)
        .map((block) => ({ blockId: block.id, text: block.raw }));

      expect(serializeMarkdownDocument(doc, edits)).toBe(source);
    }
  });
});

describe("top-level block patches", () => {
  it("changes only the edited paragraph and leaves every other block untouched", () => {
    const source = agents();
    const { doc, block } = paragraphBlock(source, "以上约定");
    const replacement = "维护者已更新约定。";
    const serialized = serializeMarkdownDocument(doc, [{ blockId: block.id, text: replacement }]);

    expect(serialized).toBe(source.slice(0, block.start) + replacement + source.slice(block.end));
    expect(serialized.slice(0, block.start)).toBe(source.slice(0, block.start));
    expect(serialized.slice(block.start + replacement.length)).toBe(source.slice(block.end));

    const reparsed = parseMarkdownSource(serialized);
    expect(reparsed.blocks.find((candidate) => candidate.start === block.start)?.raw).toBe(
      replacement,
    );
  });

  it("refuses to patch protected and opaque blocks", () => {
    const doc = parseMarkdownSource(markdownSample("agents-controlled").markdown);
    const protectedBlock = doc.blocks.find((block) => block.kind === "protected");
    if (!protectedBlock) throw new Error("Sample has no protected block");

    expect(() =>
      serializeMarkdownDocument(doc, [{ blockId: protectedBlock.id, text: "改写受控块" }]),
    ).toThrow(ReadonlyMarkdownBlockError);
  });

  it("refuses to patch a multi-line raw HTML block", () => {
    const doc = parseMarkdownSource(markdownSample("raw-html").markdown);
    const html = doc.blocks.find((block) => block.raw.startsWith('<div class="callout">'));
    if (!html) throw new Error("Sample has no raw HTML block");

    expect(() => serializeMarkdownDocument(doc, [{ blockId: html.id, text: "<div/>" }])).toThrow(
      ReadonlyMarkdownBlockError,
    );
  });

  it("rejects unknown block ids", () => {
    const doc = parseMarkdownSource(agents());

    expect(() => serializeMarkdownDocument(doc, [{ blockId: "block-404", text: "x" }])).toThrow(
      /Unknown markdown block/u,
    );
  });
});

describe("GFM table patches", () => {
  const tableDoc = () => {
    const source = markdownSample("gfm-table").markdown;
    const doc = parseMarkdownSource(source);
    const block = doc.blocks.find((candidate) => candidate.type === "table");
    if (!block) throw new Error("Sample has no table block");
    return { source, doc, block };
  };

  it("rewrites one cell while keeping the alignment row and other cells byte-identical", () => {
    const { source, doc, block } = tableDoc();
    const edited = editMarkdownTableCell(block, { row: 0, column: 1, text: "已完成" });
    const serialized = serializeMarkdownDocument(doc, [{ blockId: block.id, text: edited }]);

    expect(serialized).toBe(source.slice(0, block.start) + edited + source.slice(block.end));

    const originalLines = block.raw.split("\n");
    const editedLines = edited.split("\n");
    expect(editedLines[0]).toBe("| 名称 | 已完成 | 说明 |");
    expect(editedLines[1]).toBe("| :--- | :---: | ---: |");
    expect(editedLines.slice(1)).toEqual(originalLines.slice(1));

    const reparsed = parseMarkdownSource(serialized);
    const table = reparsed.blocks.find((candidate) => candidate.type === "table");
    expect(table?.hints.table?.align).toEqual(["left", "center", "right"]);
  });

  it("edits a body cell and preserves escaped pipes elsewhere in the row", () => {
    const { block } = tableDoc();
    const edited = editMarkdownTableCell(block, { row: 2, column: 2, text: "已含转义 a \\| b" });
    const lines = edited.split("\n");

    expect(lines[3]).toBe("| 画布 | 待开始 | 已含转义 a \\| b |");
    expect(lines[2]).toBe("| 文档 | 进行中 | 支持 `a\\|b` 字面量 |");
  });

  it("escapes pipes typed into a cell so the table shape survives a reparse", () => {
    const { block } = tableDoc();
    const edited = editMarkdownTableCell(block, { row: 1, column: 0, text: "a | b" });
    const reparsedTable = parseMarkdownSource(editTableOnly(block, edited)).blocks.find(
      (candidate) => candidate.type === "table",
    );

    expect(edited.split("\n")[2]).toContain("a \\| b");
    expect(reparsedTable?.hints.table?.columnCount).toBe(3);
  });

  it("escapes a pipe that follows an even backslash run", () => {
    const { block } = tableDoc();
    // Two backslashes encode one literal backslash, so the pipe still splits the row.
    const edited = editMarkdownTableCell(block, {
      row: 1,
      column: 0,
      text: "a\\\\| b",
    });
    const reparsedTable = parseMarkdownSource(editTableOnly(block, edited)).blocks.find(
      (candidate) => candidate.type === "table",
    );

    expect(edited.split("\n")[2]).toContain("a\\\\\\| b");
    expect(reparsedTable?.hints.table?.columnCount).toBe(3);
  });

  it("splits cells on unescaped pipes even when backticks straddle the boundary", () => {
    const source = ["| `A | `B |", "| :--- | :--- |", "| a | b |", ""].join("\n");
    const doc = parseMarkdownSource(source);
    const block = doc.blocks.find((candidate) => candidate.type === "table");
    if (!block) throw new Error("Sample has no table block");

    const edited = editMarkdownTableCell(block, { row: 0, column: 0, text: "甲" });

    expect(edited.split("\n")).toEqual(["| 甲 | `B |", "| :--- | :--- |", "| a | b |"]);
    const reparsed = parseMarkdownSource(edited);
    expect(
      reparsed.blocks.find((candidate) => candidate.type === "table")?.hints.table?.columnCount,
    ).toBe(2);
  });
});

function editTableOnly(block: ReturnType<typeof paragraphBlock>["block"], editedBlockText: string) {
  const doc = parseMarkdownSource(markdownSample("gfm-table").markdown);
  return serializeMarkdownDocument(doc, [{ blockId: block.id, text: editedBlockText }]);
}

describe("code fence patches", () => {
  it("keeps the fence marker, length, and info string of every fence style", () => {
    const source = markdownSample("code-fences").markdown;
    const doc = parseMarkdownSource(source);
    const replacements = ["const answer = 42;", "inner updated", 'print("bye")'];

    doc.blocks
      .filter((block) => block.type === "code")
      .forEach((block, index) => {
        const edited = replaceCodeBlockContent(block, replacements[index] ?? "");
        expect(edited.split("\n")[0]).toBe(block.raw.split("\n")[0]);
        expect(edited.split("\n").at(-1)).toBe(block.raw.split("\n").at(-1));
        expect(edited).toContain(replacements[index] ?? "");
      });
  });

  it("applies a code edit without touching neighbouring blocks", () => {
    const source = markdownSample("code-fences").markdown;
    const doc = parseMarkdownSource(source);
    const block = doc.blocks.find((candidate) => candidate.type === "code");
    if (!block) throw new Error("Sample has no code block");
    const edited = replaceCodeBlockContent(block, "const a = 2;");

    expect(serializeMarkdownDocument(doc, [{ blockId: block.id, text: edited }])).toBe(
      source.slice(0, block.start) + edited + source.slice(block.end),
    );
  });
});

describe("TaskList single-click", () => {
  it("reuses the shared one-character task edit without rewriting the block", () => {
    const source = markdownSample("nested-lists").markdown;
    const doc = parseMarkdownSource(source);
    const block = doc.blocks.find((candidate) => candidate.raw.includes("- [ ] 顶层待办"));
    if (!block) throw new Error("Sample has no task list");
    const markerIndex = block.raw.indexOf("[ ]");
    const absolute = block.start + markerIndex;

    expect(applyTaskCheckbox(doc, block.id, true)).toBe(
      setMarkdownTaskChecked(doc.text, absolute, true),
    );

    const serialized = applyTaskCheckbox(doc, block.id, true);
    expect(serialized).toBe(
      source.slice(0, block.start + markerIndex + 1) +
        "x" +
        source.slice(block.start + markerIndex + 2),
    );
    expect(serialized).toHaveLength(source.length);
  });

  it("does not toggle a checkbox inside a protected block", () => {
    const source = ["<!-- GUARD:START -->", "- [ ] 受控任务", "<!-- GUARD:END -->", ""].join("\n");
    const doc = parseMarkdownSource(source);
    const block = doc.blocks.find((candidate) => candidate.kind === "protected");
    if (!block) throw new Error("Sample has no protected block");

    expect(applyTaskCheckbox(doc, block.id, true)).toBe(source);
  });
});

describe("editor snapshots", () => {
  it("removes consecutive trailing blocks as one deletion run", () => {
    const doc = parseMarkdownSource("第一段。\n\n第二段。\n\n第三段。\n");
    const [first] = doc.blocks;
    if (first === undefined) throw new Error("Missing block");
    const snapshots = [{ blockId: first.id, markdown: first.raw, changed: false }];

    expect(serializeMarkdownEditor(doc, snapshots).markdown).toBe("第一段。\n");
  });

  it("removes consecutive blocks in the middle without overlapping splices", () => {
    const doc = parseMarkdownSource("一。\n\n二。\n\n三。\n\n四。\n");
    const kept = doc.blocks.filter((block) => block.raw === "一。" || block.raw === "四。");
    const snapshots = kept.map((block) => ({
      blockId: block.id,
      markdown: block.raw,
      changed: false,
    }));

    expect(serializeMarkdownEditor(doc, snapshots).markdown).toBe("一。\n\n四。\n");
  });

  it.each(["lf", "crlf"] as const)(
    "inserts a snapshot whose block id is absent from the base as a new block (%s)",
    (newline) => {
      const sep = newline === "crlf" ? "\r\n" : "\n";
      const source = ["第一段。", "", "第二段。", ""].join(sep);
      const doc = parseMarkdownSource(source);
      const snapshots = [
        ...doc.blocks.map((block) => ({ blockId: block.id, markdown: block.raw, changed: false })),
        { blockId: "block-9", markdown: "粘贴段落。", changed: true },
      ];

      expect(serializeMarkdownEditor(doc, snapshots).markdown).toBe(
        ["第一段。", "", "第二段。", "", "粘贴段落。", ""].join(sep),
      );
    },
  );

  it("preserves mixed line endings inside an edited frontmatter block without re-normalizing untouched siblings", () => {
    const mixedFrontmatter = "---\nown: linx\nnested:\r\n  x: 1\r\n---";
    const source = `${mixedFrontmatter}\n\n# 标题\n`;
    const doc = parseMarkdownSource(source);
    const fmBlock = doc.blocks.find((block) => block.kind === "frontmatter");
    if (!fmBlock) throw new Error("Missing frontmatter block");

    const editedFrontmatter = "---\nown: amelia\nnested:\r\n  x: 1\r\n---";
    const result = serializeMarkdownEditor(
      doc,
      doc.blocks.map((block) =>
        block.id === fmBlock.id
          ? { blockId: block.id, markdown: editedFrontmatter, changed: true }
          : { blockId: block.id, markdown: block.raw, changed: false },
      ),
    ).markdown;

    expect(result).toBe(`${editedFrontmatter}\n\n# 标题\n`);
  });
});

describe("newline and BOM discipline", () => {
  it("normalizes a CRLF block replacement to CRLF", () => {
    const source = "第一段\r\n\r\n第二段\r\n";
    const doc = parseMarkdownSource(source);
    const block = doc.blocks[0];
    if (!block) throw new Error("Missing block");
    const serialized = serializeMarkdownDocument(doc, [
      { blockId: block.id, text: "第一行\n第二行" },
    ]);

    expect(serialized).toBe("第一行\r\n第二行\r\n\r\n第二段\r\n");
  });

  it("keeps exactly one BOM and keeps offsets relative to the BOM-stripped text", () => {
    const source = markdownSample("utf8-bom").markdown;
    const doc = parseMarkdownSource(source);
    const block = doc.blocks.find((candidate) => candidate.type === "paragraph");
    if (!block) throw new Error("Sample has no paragraph");
    const serialized = serializeMarkdownDocument(doc, [
      { blockId: block.id, text: "改写后的段落。" },
    ]);

    expect(source.charAt(0)).toBe("\uFEFF");
    expect(doc.text.charAt(0)).not.toBe("\uFEFF");
    expect(serialized.charAt(0)).toBe("\uFEFF");
    expect(serialized.slice(1)).toBe(
      doc.text.slice(0, block.start) + "改写后的段落。" + doc.text.slice(block.end),
    );
    expect(serialized.slice(1).startsWith("\uFEFF")).toBe(false);
  });

  it("uses CRLF block separators when inserting a new frontmatter block at index 0", () => {
    const source = "# 标题\r\n\r\n正文第一段。\r\n";
    const doc = parseMarkdownSource(source);
    const snapshots = [
      { blockId: null, markdown: "---\ntitle: 测试\n---", changed: true },
      ...doc.blocks.map((block) => ({ blockId: block.id, markdown: block.raw, changed: false })),
    ];

    const result = serializeMarkdownEditor(doc, snapshots).markdown;
    expect(result).toBe("---\r\ntitle: 测试\r\n---\r\n\r\n# 标题\r\n\r\n正文第一段。\r\n");
    expect(result.replaceAll("\r\n", "")).not.toContain("\n");
  });
});
