import { getSchema } from "@tiptap/core";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMarkdownEditorContent,
  markdownJsonEqual,
  serializeMarkdownEditorContent,
  serializeMarkdownNode,
} from "../MarkdownCodec.ts";
import { parseMarkdownDocument } from "../MarkdownDocument.ts";
import { createMarkdownEditorExtensions } from "../MarkdownEditorExtensions.ts";
import { ReadonlyMarkdownBlockError } from "../MarkdownPatchSerializer.ts";
import { MARKDOWN_SAMPLES, markdownSample } from "../MarkdownSamples.ts";

describe("editor content", () => {
  it("round-trips every benchmark sample byte for byte when nothing is edited", () => {
    for (const sample of MARKDOWN_SAMPLES) {
      const document = parseMarkdownDocument(sample.markdown);
      const { content, baseNodes } = buildMarkdownEditorContent(document);

      expect(serializeMarkdownEditorContent(document, content, baseNodes).markdown).toBe(
        sample.markdown,
      );
    }
  });

  it("stays byte-identical over one hundred no-op serializations", () => {
    for (const sample of MARKDOWN_SAMPLES) {
      const document = parseMarkdownDocument(sample.markdown);
      const { content, baseNodes } = buildMarkdownEditorContent(document);

      for (let index = 0; index < 100; index += 1) {
        expect(serializeMarkdownEditorContent(document, content, baseNodes).markdown).toBe(
          sample.markdown,
        );
      }
    }
  });

  it("maps protected and opaque spans to read-only atom nodes", () => {
    const protectedTypes = buildMarkdownEditorContent(
      parseMarkdownDocument(markdownSample("agents-controlled").markdown),
    ).content.map((node) => node.type);
    expect(protectedTypes).toContain("protectedBlock");

    const rawTypes = buildMarkdownEditorContent(
      parseMarkdownDocument(markdownSample("raw-html").markdown),
    ).content.map((node) => node.type);
    expect(rawTypes.filter((type) => type === "opaqueBlock").length).toBeGreaterThanOrEqual(2);
    expect(rawTypes).toContain("htmlComment");
  });

  it("builds GFM tables, task lists and mermaid nodes", () => {
    const table = buildMarkdownEditorContent(
      parseMarkdownDocument(markdownSample("gfm-table").markdown),
    ).content.find((node) => node.type === "linxTable");
    expect(table?.attrs?.align).toEqual(["left", "center", "right"]);

    const tasks = buildMarkdownEditorContent(
      parseMarkdownDocument(markdownSample("nested-lists").markdown),
    ).content.find((node) => node.type === "taskList");
    expect(tasks).toBeDefined();

    const mermaid = buildMarkdownEditorContent(
      parseMarkdownDocument(["```mermaid", "graph TD", "  A --> B", "```", ""].join("\n")),
    ).content.find((node) => node.type === "mermaid");
    expect(mermaid?.attrs?.code).toBe("graph TD\n  A --> B");
  });

  it("keeps frontmatter raw so keys, comments and unknown YAML survive edits elsewhere", () => {
    const document = parseMarkdownDocument(markdownSample("yaml-frontmatter").markdown);
    const { content } = buildMarkdownEditorContent(document);
    const frontmatter = content.find((node) => node.type === "frontmatter");

    expect(frontmatter?.attrs?.raw).toContain("title: 发布计划 # 保留行内注释");
  });

  it("keeps callout type, title and body separate", () => {
    const source = ["> [!WARNING] 小心", "> 正文第一段。", ">", "> 正文第二段。", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const callout = content[0];

    expect(callout?.type).toBe("callout");
    expect(callout?.attrs?.calloutType).toBe("warning");
    expect(callout?.attrs?.title).toBe("小心");
    expect(serializeMarkdownEditorContent(document, content, baseNodes).markdown).toBe(source);
  });

  it("parses highlight, wikilink and obsidian comment hints into dedicated inline nodes", () => {
    const source = "这是 ==高亮== 与 [[目标|别名]]，还有 %%私有%% 内容。\n";
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const paragraph = content[0];
    const types = (paragraph?.content ?? []).map((node) =>
      node.type === "text" ? (node.marks?.[0]?.type ?? "text") : node.type,
    );

    expect(types).toContain("highlight");
    expect(types).toContain("wikiLink");
    expect(types).toContain("obsidianComment");
    expect(serializeMarkdownEditorContent(document, content, baseNodes).markdown).toBe(source);
  });
});

describe("editor block patches", () => {
  it("rewrites only the block whose JSON changed", () => {
    const source = markdownSample("agents-controlled").markdown;
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const target = content.find(
      (node) =>
        node.type === "paragraph" &&
        (node.content ?? []).some((child) => child.text?.includes("以上约定")),
    );
    if (target === undefined) throw new Error("Sample has no paragraph to edit");

    const edited = content.map((node) =>
      node === target ? { ...node, content: [{ type: "text", text: "维护者已更新约定。" }] } : node,
    );
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe(source.replace("以上约定由维护者管理。", "维护者已更新约定。"));
    const reparsed = parseMarkdownDocument(serialized);
    expect(reparsed.blocks.some((block) => block.raw === "维护者已更新约定。")).toBe(true);
  });

  it("treats deep-cloned nodes as unchanged and reuses the original bytes", () => {
    const source = markdownSample("gfm-table").markdown;
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const cloned = content.map((node) => structuredClone(node));

    expect(serializeMarkdownEditorContent(document, cloned, baseNodes).markdown).toBe(source);
  });

  it("keeps the alignment row and untouched cells when one table cell changes", () => {
    const source = markdownSample("gfm-table").markdown;
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const edited = content.map((node) => {
      if (node.type !== "linxTable") return node;
      const rows = node.content ?? [];
      return {
        ...node,
        content: rows.map((row, rowIndex) =>
          rowIndex !== 1
            ? row
            : {
                ...row,
                content: (row.content ?? []).map((cell, columnIndex) =>
                  columnIndex === 1
                    ? { ...cell, content: [{ type: "text", text: "已完成" }] }
                    : cell,
                ),
              },
        ),
      };
    });
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toContain("| 文档 | 已完成 | 支持 `a\\|b` 字面量 |");
    expect(serialized).toContain("| :--- | :---: | ---: |");
    expect(serialized).toBe(source.replace("| 文档 | 进行中 |", "| 文档 | 已完成 |"));
  });

  it("inserts a new block after its anchor without touching the other blocks", () => {
    const source = markdownSample("agents-controlled").markdown;
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const anchorIndex = content.findIndex(
      (node) =>
        node.type === "paragraph" &&
        (node.content ?? []).some((child) => child.text?.includes("以上约定")),
    );
    const inserted = [
      ...content.slice(0, anchorIndex + 1),
      { type: "paragraph", content: [{ type: "text", text: "新增段落。" }] },
      ...content.slice(anchorIndex + 1),
    ];
    const serialized = serializeMarkdownEditorContent(document, inserted, baseNodes).markdown;

    expect(serialized).toContain("以上约定由维护者管理。\n\n新增段落。\n");
  });

  it("removes a block when it disappears from the editor", () => {
    const source = "第一段。\n\n第二段。\n\n第三段。\n";
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const withoutSecond = content.filter(
      (node) => !(node.content ?? []).some((child) => child.text === "第二段。"),
    );
    const serialized = serializeMarkdownEditorContent(document, withoutSecond, baseNodes).markdown;

    expect(serialized).toBe("第一段。\n\n第三段。\n");
  });

  it("flips a task checkbox with one character through the shared helper", () => {
    const source = markdownSample("nested-lists").markdown;
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    if (taskList === undefined) throw new Error("Sample has no task list");
    const items = taskList.content ?? [];
    const firstItem = items[0];
    if (firstItem === undefined) throw new Error("Task list has no items");
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [
              { ...firstItem, attrs: { ...firstItem.attrs, checked: true } },
              ...items.slice(1),
            ],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe(source.replace("- [ ] 顶层待办", "- [x] 顶层待办"));
    expect(serialized).toHaveLength(source.length);
  });

  it("flips a nested task checkbox at its own marker", () => {
    const source = markdownSample("nested-lists").markdown;
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    const firstItem = taskList?.content?.[0];
    const nested = firstItem?.content?.find((node) => node.type === "taskList");
    const nestedItems = nested?.content ?? [];
    const firstNested = nestedItems[0];
    const secondNested = nestedItems[1];
    if (
      taskList === undefined ||
      firstItem === undefined ||
      nested === undefined ||
      firstNested === undefined ||
      secondNested === undefined
    ) {
      throw new Error("Sample has no nested task list");
    }
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [
              {
                ...firstItem,
                content: (firstItem.content ?? []).map((child) =>
                  child === nested
                    ? {
                        ...nested,
                        content: [
                          firstNested,
                          { ...secondNested, attrs: { ...secondNested.attrs, checked: true } },
                        ],
                      }
                    : child,
                ),
              },
              ...(taskList.content ?? []).slice(1),
            ],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe(source.replace("- [ ] 子任务待办", "- [x] 子任务待办"));
  });

  it("indents nested content by the parent ordered marker so one list survives", () => {
    const source = ["10. [ ] 父任务", "    - 子项", "11. [ ] 后续", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    const firstItem = taskList?.content?.[0];
    if (taskList === undefined || firstItem === undefined) {
      throw new Error("Source has no ordered task list");
    }
    const [firstParagraph, ...rest] = firstItem.content ?? [];
    if (firstParagraph === undefined) throw new Error("Task item has no paragraph");
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [
              {
                ...firstItem,
                content: [
                  { ...firstParagraph, content: [{ type: "text", text: "父任务已改" }] },
                  ...rest,
                ],
              },
              ...(taskList.content ?? []).slice(1),
            ],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe(source.replace("父任务", "父任务已改"));
    // Four spaces keep the nested item inside item 10 instead of starting a third list.
    expect(serialized).toContain("\n    - 子项\n");
  });

  it.each([
    ["10. [ ] Before\n\n    Second paragraph\n11. Plain\n", 3],
    [
      "> Before [multi\n> line][ref] and ![alt\n> text][img]\n\n[ref]: https://example.com\n[img]: image.png\n",
      2,
    ],
    [
      "> Before **[bold][ref]** and *[italic][ref]* and [**inner**][ref]\n\n[ref]: https://example.com\n",
      2,
    ],
  ] as const)("preserves nested Markdown when editing the first text: %s", (source, depth) => {
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const schema = getSchema(createMarkdownEditorExtensions());
    const editorDoc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
    const edited = editorDoc.toJSON().content;
    let first = edited[0];
    for (let i = 0; i < depth; i += 1) first = first.content[0];
    first.text = first.text.replace("Before", "Edited");

    expect(serializeMarkdownEditorContent(document, edited, baseNodes).markdown).toBe(
      source.replace("Before", "Edited"),
    );
  });

  it.each([
    ["> **a [one\n> two][ref]** EDIT\n\n[ref]: https://example.com\n", [0, 0], 2],
    ["10. ```js\n    run()\n    ```\n11. [ ] EDIT\n", [0, 1, 0], 0],
    ["EDIT `a_b`\n", [0], 0],
  ] as const)("preserves inline and block structure when editing %s", (source, path, textIndex) => {
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const schema = getSchema(createMarkdownEditorExtensions());
    const edited = ProseMirrorNode.fromJSON(schema, { type: "doc", content }).toJSON().content;
    let paragraph = { content: edited };
    for (const index of path) paragraph = paragraph.content[index];
    const text = paragraph.content[textIndex];
    expect(text.text).toContain("EDIT");
    text.text = text.text.replace("EDIT", "UPDATED");

    const result = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(result).toBe(source.replace("EDIT", "UPDATED"));
    const reparsed = buildMarkdownEditorContent(parseMarkdownDocument(result)).content;
    const actual = ProseMirrorNode.fromJSON(schema, { type: "doc", content: reparsed });
    const expected = ProseMirrorNode.fromJSON(schema, { type: "doc", content: edited });
    expect(actual.firstChild?.content.toJSON()).toEqual(expected.firstChild?.content.toJSON());
  });

  it("keeps reference-style links and images inside an edited paragraph", () => {
    const source = [
      "开头 [全引用][ref] 与 [折叠][] 还有 [短引用] 以及 ![图片][img] 结尾。",
      "",
      "[ref]: https://example.com",
      "[折叠]: https://example.com/fold",
      "[短引用]: https://example.com/short",
      "[img]: image.png",
      "",
    ].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const paragraph = content[0];
    const first = paragraph?.content?.[0];
    if (paragraph === undefined || first === undefined) {
      throw new Error("Source has no leading paragraph");
    }
    const edited = content.map((node) =>
      node === paragraph
        ? {
            ...node,
            content: [{ ...first, text: "开头已改 " }, ...(paragraph.content ?? []).slice(1)],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe(source.replace("开头 ", "开头已改 "));
    for (const reference of ["[全引用][ref]", "[折叠][]", "[短引用]", "![图片][img]"]) {
      expect(serialized).toContain(reference);
    }
  });

  it("refuses to serialize a changed protected block", () => {
    const document = parseMarkdownDocument(markdownSample("agents-controlled").markdown);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const edited = content.map((node) =>
      node.type === "protectedBlock" ? { ...node, attrs: { ...node.attrs, raw: "改写" } } : node,
    );

    expect(() => serializeMarkdownEditorContent(document, edited, baseNodes)).toThrow(/read-only/u);
  });

  it("refuses a snapshot that deletes a protected block outright", () => {
    const document = parseMarkdownDocument(markdownSample("agents-controlled").markdown);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const withoutProtected = content.filter((node) => node.type !== "protectedBlock");
    const protectedId = content.find((node) => node.type === "protectedBlock")?.attrs?.blockId;

    expect(() => serializeMarkdownEditorContent(document, withoutProtected, baseNodes)).toThrow(
      ReadonlyMarkdownBlockError,
    );
    try {
      serializeMarkdownEditorContent(document, withoutProtected, baseNodes);
    } catch (error) {
      expect(error).toMatchObject({ blockId: protectedId });
    }
  });

  it("refuses a snapshot that drops an opaque block", () => {
    const document = parseMarkdownDocument(markdownSample("raw-html").markdown);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const opaque = content.find((node) => node.type === "opaqueBlock");
    if (opaque === undefined) throw new Error("Sample has no opaque block");

    expect(() =>
      serializeMarkdownEditorContent(
        document,
        content.filter((node) => node !== opaque),
        baseNodes,
      ),
    ).toThrow(ReadonlyMarkdownBlockError);
  });

  it("refuses a snapshot that duplicates or reorders controlled blocks", () => {
    const source = [
      "<!-- A:START -->",
      "inner",
      "<!-- A:END -->",
      "",
      "<div>opaque</div>",
      "",
    ].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const [first, second] = content;
    if (first === undefined || second === undefined) throw new Error("Missing controlled blocks");

    expect(() =>
      serializeMarkdownEditorContent(document, [first, first, second], baseNodes),
    ).toThrow(ReadonlyMarkdownBlockError);
    expect(() => serializeMarkdownEditorContent(document, [second, first], baseNodes)).toThrow(
      ReadonlyMarkdownBlockError,
    );
  });
});

describe("GFM table cells", () => {
  it("restores <br> as a hard break and writes it back without splitting the row", () => {
    const source = ["| 名称 | 说明 |", "| --- | --- |", "| 甲 | 第一行<br>第二行 |", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const table = content.find((node) => node.type === "linxTable");
    const cell = table?.content?.[1]?.content?.[1];

    expect(cell?.content).toEqual([
      { type: "text", text: "第一行" },
      { type: "hardBreak" },
      { type: "text", text: "第二行" },
    ]);

    const edited = content.map((node) =>
      node !== table
        ? node
        : {
            ...node,
            content: (node.content ?? []).map((row, rowIndex) =>
              rowIndex !== 1
                ? row
                : {
                    ...row,
                    content: (row.content ?? []).map((value, columnIndex) =>
                      columnIndex !== 1
                        ? value
                        : {
                            ...value,
                            content: [
                              { type: "text", text: "第一行" },
                              { type: "hardBreak" },
                              { type: "text", text: "第三行" },
                            ],
                          },
                    ),
                  },
            ),
          },
    );
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized.split("\n")).toEqual([
      "| 名称 | 说明 |",
      "| --- | --- |",
      "| 甲 | 第一行<br>第三行 |",
      "",
    ]);
    const reparsed = parseMarkdownDocument(serialized);
    const reparsedTable = reparsed.blocks.find((block) => block.type === "table");
    expect(reparsedTable?.hints.table?.columnCount).toBe(2);
    expect(serialized).not.toMatch(/\|[^\n]*\n[^\n|]*第二行/u);
  });
});

describe("task checkbox offsets", () => {
  it("toggles the real marker when an earlier item contains a literal [x]", () => {
    const source = ["- [x] 第一项正文包含 [x] 字面量", "- [ ] 第二项", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    const items = taskList?.content ?? [];
    const firstItem = items[0];
    const secondItem = items[1];
    if (taskList === undefined || firstItem === undefined || secondItem === undefined) {
      throw new Error("Sample has no task list");
    }
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [firstItem, { ...secondItem, attrs: { ...secondItem.attrs, checked: true } }],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe(source.replace("- [ ] 第二项", "- [x] 第二项"));
    expect(serialized).toContain("- [x] 第一项正文包含 [x] 字面量");
  });

  it("keeps consecutive flips on their own items after re-parsing", () => {
    const source = ["- [x] 正文 [x] 字面量", "- [ ] 第二项", "- [ ] 第三项", ""].join("\n");
    let current = source;
    let expected = source;

    for (const [target, index] of [
      ["- [ ] 第二项", 1],
      ["- [ ] 第三项", 2],
    ] as const) {
      const document = parseMarkdownDocument(current);
      const { content, baseNodes } = buildMarkdownEditorContent(document);
      const taskList = content.find((node) => node.type === "taskList");
      const items = taskList?.content ?? [];
      const edited = content.map((node) =>
        node !== taskList
          ? node
          : {
              ...node,
              content: items.map((item, itemIndex) =>
                itemIndex === index ? { ...item, attrs: { ...item.attrs, checked: true } } : item,
              ),
            },
      );
      current = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
      expected = expected.replace(target, target.replace("[ ]", "[x]"));
      expect(current).toBe(expected);
    }

    expect(current).toContain("- [x] 正文 [x] 字面量");
  });

  it("keeps every list marker through repeated flips against the opening baseline", () => {
    const source = ["* [ ] 第一项", "* [ ] 第二项", "* [ ] 第三项", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    if (taskList === undefined) throw new Error("Sample has no task list");
    const items = taskList.content ?? [];
    const flip = (checked: ReadonlyArray<number>) =>
      content.map((node) =>
        node === taskList
          ? {
              ...node,
              content: items.map((item, index) =>
                checked.includes(index)
                  ? { ...item, attrs: { ...item.attrs, checked: true } }
                  : item,
              ),
            }
          : node,
      );

    expect(serializeMarkdownEditorContent(document, flip([0]), baseNodes).markdown).toBe(
      "* [x] 第一项\n* [ ] 第二项\n* [ ] 第三项\n",
    );
    expect(serializeMarkdownEditorContent(document, flip([0, 1]), baseNodes).markdown).toBe(
      "* [x] 第一项\n* [x] 第二项\n* [ ] 第三项\n",
    );
    expect(serializeMarkdownEditorContent(document, flip([0, 1, 2]), baseNodes).markdown).toBe(
      "* [x] 第一项\n* [x] 第二项\n* [x] 第三项\n",
    );
  });

  it("toggles the task item, not the next one, in a mixed bullet list", () => {
    const source = ["* plain", "* [ ] a", "* [ ] b", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    const items = taskList?.content ?? [];
    const firstTask = items[1];
    if (taskList === undefined || firstTask === undefined) {
      throw new Error("Sample has no mixed task list");
    }
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [
              items[0]!,
              { ...firstTask, attrs: { ...firstTask.attrs, checked: true } },
              ...items.slice(2),
            ],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe("* plain\n* [x] a\n* [ ] b\n");
  });

  it("keeps every original bullet marker when a mixed task item's text is edited", () => {
    const source = ["* plain", "* [ ] a", "* [ ] b", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    const items = taskList?.content ?? [];
    if (taskList === undefined || items[1] === undefined) {
      throw new Error("Sample has no mixed task list");
    }
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [
              items[0]!,
              {
                ...items[1]!,
                content: [{ type: "paragraph", content: [{ type: "text", text: "a edited" }] }],
              },
              ...items.slice(2),
            ],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe("* plain\n* [ ] a edited\n* [ ] b\n");
  });

  it("keeps an ordered mixed task list ordered with its item numbers", () => {
    const source = ["1. plain", "2. [ ] a", "3. [x] done", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const taskList = content.find((node) => node.type === "taskList");
    const items = taskList?.content ?? [];
    if (taskList === undefined || items[1] === undefined) {
      throw new Error("Sample has no mixed task list");
    }
    const edited = content.map((node) =>
      node === taskList
        ? {
            ...node,
            content: [
              items[0]!,
              {
                ...items[1]!,
                content: [{ type: "paragraph", content: [{ type: "text", text: "a edited" }] }],
              },
              ...items.slice(2),
            ],
          }
        : node,
    );

    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe("1. plain\n2. [ ] a edited\n3. [x] done\n");
  });

  it("keeps the plain-item marker through the ProseMirror schema", () => {
    const source = ["* plain", "* [ ] a", "* [ ] b", ""].join("\n");
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const schema = getSchema(createMarkdownEditorExtensions());
    const editorDoc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
    const taskList = editorDoc.child(0);
    const firstTask = taskList.child(1);

    expect(taskList.child(0).attrs.taskMarker).toBeNull();
    expect(firstTask.attrs.taskMarker).toBe(true);

    const json = editorDoc.toJSON();
    const listJson = json.content?.[0];
    const items = listJson?.content ?? [];
    const jsonFirstTask = items[1];
    if (listJson === undefined || jsonFirstTask === undefined) {
      throw new Error("Schema dropped the mixed task list");
    }
    const edited = [
      {
        ...listJson,
        content: [
          items[0],
          { ...jsonFirstTask, attrs: { ...jsonFirstTask.attrs, checked: true } },
          ...items.slice(2),
        ],
      },
    ];
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;

    expect(serialized).toBe("* plain\n* [x] a\n* [ ] b\n");
  });

  it("preserves significant leading and trailing spaces in inline code when editing the same paragraph", () => {
    const source = "Before `  a_b  ` EDIT\n";
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const paragraph = content[0];
    if (paragraph === undefined) throw new Error("Missing paragraph");

    const edited = [
      {
        ...paragraph,
        content: (paragraph.content ?? []).map((child) =>
          child.type === "text" && child.text?.includes("EDIT")
            ? { ...child, text: child.text.replace("EDIT", "UPDATED") }
            : child,
        ),
      },
    ];
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe("Before `  a_b  ` UPDATED\n");

    const reparsed = buildMarkdownEditorContent(parseMarkdownDocument(serialized)).content[0];
    const codeNode = (reparsed?.content ?? []).find((child) =>
      child.marks?.some((mark) => mark.type === "code"),
    );
    expect(codeNode?.text).toBe(" a_b ");
  });

  it("keeps all-space inline code spans unpadded", () => {
    const source = "Before ` ` EDIT\n";
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const paragraph = content[0];
    if (paragraph === undefined) throw new Error("Missing paragraph");

    const edited = [
      {
        ...paragraph,
        content: (paragraph.content ?? []).map((child) =>
          child.type === "text" && child.text?.includes("EDIT")
            ? { ...child, text: child.text.replace("EDIT", "UPDATED") }
            : child,
        ),
      },
    ];
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe("Before ` ` UPDATED\n");
  });

  it("wraps link destinations containing spaces in angle brackets when editing the same paragraph", () => {
    const source = "Before [text](<a b.md>) EDIT\n";
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const paragraph = content[0];
    if (paragraph === undefined) throw new Error("Missing paragraph");

    const edited = [
      {
        ...paragraph,
        content: (paragraph.content ?? []).map((child) =>
          child.type === "text" && child.text?.includes("EDIT")
            ? { ...child, text: child.text.replace("EDIT", "UPDATED") }
            : child,
        ),
      },
    ];
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe("Before [text](<a b.md>) UPDATED\n");

    const reparsed = buildMarkdownEditorContent(parseMarkdownDocument(serialized)).content[0];
    const linkNode = (reparsed?.content ?? []).find((child) =>
      child.marks?.some((mark) => mark.type === "link"),
    );
    expect(linkNode?.marks?.find((mark) => mark.type === "link")?.attrs?.href).toBe("a b.md");
  });

  it("escapes trailing backslashes in link and image destinations when editing the same paragraph", () => {
    const source = "Before [text](<a b\\\\>) ![img](<dir\\\\>) EDIT\n";
    const document = parseMarkdownDocument(source);
    const { content, baseNodes } = buildMarkdownEditorContent(document);
    const paragraph = content[0];
    if (paragraph === undefined) throw new Error("Missing paragraph");

    const edited = [
      {
        ...paragraph,
        content: (paragraph.content ?? []).map((child) =>
          child.type === "text" && child.text?.includes("EDIT")
            ? { ...child, text: child.text.replace("EDIT", "UPDATED") }
            : child,
        ),
      },
    ];
    const serialized = serializeMarkdownEditorContent(document, edited, baseNodes).markdown;
    expect(serialized).toBe("Before [text](<a b\\\\>) ![img](<dir\\\\>) UPDATED\n");

    const reparsed = buildMarkdownEditorContent(parseMarkdownDocument(serialized)).content[0];
    const linkNode = (reparsed?.content ?? []).find((child) =>
      child.marks?.some((mark) => mark.type === "link"),
    );
    const imageNode = (reparsed?.content ?? []).find((child) => child.type === "image");
    expect(linkNode?.marks?.find((mark) => mark.type === "link")?.attrs?.href).toBe("a b\\");
    expect(imageNode?.attrs?.src).toBe("dir\\");
  });
});

describe("markdownJsonEqual", () => {
  it("ignores key order but compares arrays positionally", () => {
    expect(
      markdownJsonEqual({ type: "x", attrs: { a: 1, b: 2 } }, { attrs: { b: 2, a: 1 }, type: "x" }),
    ).toBe(true);
    expect(markdownJsonEqual([1, 2], [2, 1])).toBe(false);
    expect(markdownJsonEqual({ a: undefined }, {})).toBe(true);
  });
});

describe("serializeMarkdownNode", () => {
  it("keeps fence hints for edited code blocks", () => {
    expect(
      serializeMarkdownNode({
        type: "codeBlock",
        attrs: { language: "ts", fenceMarker: "~", fenceLength: 4 },
        content: [{ type: "text", text: "const a = 2;" }],
      }),
    ).toBe("~~~~ts\nconst a = 2;\n~~~~");
  });

  it("grows the fence past the longest backtick run in the code body", () => {
    expect(
      serializeMarkdownNode({
        type: "codeBlock",
        attrs: { language: "md", fenceMarker: "`", fenceLength: 3 },
        content: [{ type: "text", text: "before\n```\nafter" }],
      }),
    ).toBe("````md\nbefore\n```\nafter\n````");
  });

  it("grows a mermaid fence past a tilde run in its body", () => {
    expect(
      serializeMarkdownNode({
        type: "mermaid",
        attrs: { code: "graph TD\n~~~\nA --> B", fenceMarker: "~", fenceLength: 3 },
      }),
    ).toBe("~~~~mermaid\ngraph TD\n~~~\nA --> B\n~~~~");
  });
});
