// oxlint-disable t3code/no-untranslated-copy -- Benchmark fixture copy, never rendered as product UI.
/**
 * Stage 0 / G-01 benchmark corpus. Each entry isolates one Markdown feature the
 * source map and patch serializer must round-trip byte for byte.
 */
export interface MarkdownSample {
  readonly id: string;
  readonly title: string;
  readonly markdown: string;
}

const lines = (...entries: ReadonlyArray<string>) => entries.join("\n");

export const MARKDOWN_SAMPLES: ReadonlyArray<MarkdownSample> = [
  {
    id: "agents-controlled",
    title: "AGENTS.md 受控块",
    markdown: lines(
      "# 项目说明",
      "",
      "<!-- AGENTS:START -->",
      "## Agent 约定",
      "",
      "- 使用中文回复",
      "- 修改前先读 `AGENTS.md`",
      "<!-- AGENTS:END -->",
      "",
      "以上约定由维护者管理。",
      "",
    ),
  },
  {
    id: "yaml-frontmatter",
    title: "YAML Frontmatter（键序与注释）",
    markdown: lines(
      "---",
      "title: 发布计划 # 保留行内注释",
      "owner: linx",
      "stages:",
      "  - spike",
      "  - build",
      "tags: [docs, canvas]",
      "---",
      "",
      "发布计划正文。",
      "",
    ),
  },
  {
    id: "line-endings",
    title: "CRLF / LF / 混行换行符",
    markdown: "CRLF 第一段。\r\n\r\nLF 第一行\nLF 第二行\r\n\r\nCRLF 最后一段。\r\n",
  },
  {
    id: "utf8-bom",
    title: "UTF-8 BOM 边界",
    markdown: "\uFEFF# BOM 文档\n\n第一段在 BOM 之后。\n",
  },
  {
    id: "cjk-emoji",
    title: "中文与 Emoji（UTF-16 代理对）",
    markdown: lines(
      "中文与 Emoji 混排：😀 👩🏽‍💻 与「全角标点」。",
      "",
      "第二段包含 ==高亮的中文== 与 [[双链目标|别名]]，用于 UTF-16 偏移核验。",
      "",
    ),
  },
  {
    id: "gfm-table",
    title: "GFM Table 与列对齐",
    markdown: lines(
      "| 名称 | 状态 | 说明 |",
      "| :--- | :---: | ---: |",
      "| 文档 | 进行中 | 支持 `a\\|b` 字面量 |",
      "| 画布 | 待开始 | 含转义管道 a \\| b |",
      "",
    ),
  },
  {
    id: "nested-lists",
    title: "嵌套列表与 TaskList",
    markdown: lines(
      "- [ ] 顶层待办",
      "  - [x] 子任务已完成",
      "  - [ ] 子任务待办",
      "- [x] 顶层已完成",
      "",
      "1. 有序步骤一",
      "2. 有序步骤二",
      "   1. 嵌套有序",
      "",
    ),
  },
  {
    id: "code-fences",
    title: "不同 code fence 与 info string",
    markdown: lines(
      "```ts",
      "const a = 1;",
      "```",
      "",
      "````md",
      "```inner",
      "fenced inside",
      "```",
      "````",
      "",
      "~~~python",
      'print("hi")',
      "~~~",
      "",
    ),
  },
  {
    id: "highlight",
    title: "==highlight==",
    markdown: lines(
      "这是 ==高亮文本== 与 ==第二处高亮==。",
      "",
      "行内代码 `==不是高亮==` 不应被识别。",
      "",
    ),
  },
  {
    id: "wikilink",
    title: "[[wikilink]]",
    markdown: lines(
      "参见 [[项目文档]]、[[项目文档|文档别名]] 与 [[项目文档#视觉画布]]。",
      "",
      "行内代码 `[[不是双链]]` 不应被识别。",
      "",
    ),
  },
  {
    id: "obsidian-comment",
    title: "%%comment%%",
    markdown: lines(
      "公开内容第一段。",
      "",
      "%%这是一条行内私有注释%%",
      "",
      "%%",
      "多行私有注释",
      "第二行",
      "%%",
      "",
      "公开内容第二段。",
      "",
    ),
  },
  {
    id: "raw-html",
    title: "多行原始 HTML、HTML 注释与未闭合受控块",
    markdown: lines(
      '<div class="callout">',
      "  <strong>原始 HTML 块</strong>",
      "  <p>多行内容原样保留。</p>",
      "</div>",
      "",
      "<!-- 普通 HTML 注释，可编辑 -->",
      "",
      "之后仍可编辑的段落。",
      "",
      "<!-- SAFE:START -->",
      "这个受控块没有闭合标记。",
      "后续内容都应视为只读 Opaque。",
      "",
    ),
  },
];

export function markdownSample(id: string): MarkdownSample {
  const sample = MARKDOWN_SAMPLES.find((entry) => entry.id === id);
  if (!sample) throw new Error(`Unknown markdown sample: ${id}`);
  return sample;
}
