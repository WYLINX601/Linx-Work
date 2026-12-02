import type { Editor } from "@tiptap/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../../test/render";
import { buildMarkdownEditorContent, markdownJsonEqual } from "../MarkdownCodec";
import { parseMarkdownDocument } from "../MarkdownDocument";
import { MARKDOWN_SAMPLES, markdownSample } from "../MarkdownSamples";
import { LinxMarkdownSurface } from "../LinxMarkdownSurface";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-schema"));
const REVISION = "d".repeat(64);

const mocks = vi.hoisted(() => ({
  changeFileSaveSession: vi.fn(),
  useFileSaveSession: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  clearProjectFileQueryData: vi.fn(),
  getProjectFileQueryAtom: vi.fn(() => ({})),
  getServerConfirmedProjectFileQueryData: vi.fn(),
  importWorkspaceImage: vi.fn(),
}));

vi.mock("~/components/files/fileSaveSessions", () => ({
  useFileSaveSession: mocks.useFileSaveSession,
  useFileSaveConflict: () => null,
  changeFileSaveSession: mocks.changeFileSaveSession,
  flush: vi.fn(async () => ({ outcome: "clean" })),
  getConfirmedFileRevision: vi.fn(() => null),
  setBlockedFileDraft: vi.fn(),
  resolveConflict: vi.fn(),
  syncExternalCleanRevision: vi.fn(),
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  clearProjectFileQueryData: mocks.clearProjectFileQueryData,
  getProjectFileConflictReadAtom: mocks.getProjectFileQueryAtom,
  getProjectFileQueryAtom: mocks.getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: mocks.setProjectFileQueryData,
  submitConfirmedProjectFileQueryData: vi.fn(),
  useProjectEntriesQuery: () => ({
    data: {
      entries: [
        { path: "目标.md", kind: "file" },
        { path: "笔记/子页.md", kind: "file" },
        { path: "notes/today.md", kind: "file" },
        { path: "data.json", kind: "file" },
      ],
      truncated: false,
    },
    error: null,
    isPending: false,
    refresh: () => undefined,
  }),
}));

vi.mock("~/state/session", async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
}));

vi.mock("~/state/projects", () => ({
  projectEnvironment: { writeFile: {} },
}));

vi.mock("~/components/chat/MermaidDiagram", () => ({
  MermaidDiagram: () => null,
}));

vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => "light",
}));

vi.mock("@pierre/diffs/react", () => ({
  FileDiff: () => null,
}));

vi.mock("../../assets/importWorkspaceImage", () => ({
  importWorkspaceImage: mocks.importWorkspaceImage,
}));

function serve(contents: string): void {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents,
    byteLength: new TextEncoder().encode(contents).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
}

async function mount(
  contents: string,
  onEditorReady?: (editor: Editor | null) => void,
): Promise<{ readonly screen: Awaited<ReturnType<typeof render>>; readonly editor: Editor }> {
  const readyRef: { current: Editor | null } = { current: null };
  const screen = await render(
    <LinxMarkdownSurface
      environmentId={ENVIRONMENT_ID}
      cwd="/repo"
      relativePath="notes/today.md"
      threadRef={THREAD_REF}
      contents={contents}
      workspaceMutationId="revision-1"
      canWriteFiles
      onPendingChange={vi.fn()}
      documentSha256={REVISION}
      onEditorReady={(editor) => {
        readyRef.current = editor;
        onEditorReady?.(editor);
      }}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(readyRef.current).not.toBeNull();
    return readyRef.current as Editor;
  });
  return { screen, editor };
}

it("materializes every benchmark sample exactly as the base block JSON", async () => {
  const report: string[] = [];
  for (const sample of MARKDOWN_SAMPLES) {
    serve(sample.markdown);
    const { screen, editor } = await mount(sample.markdown);
    const built = buildMarkdownEditorContent(parseMarkdownDocument(sample.markdown));
    const current = editor.getJSON().content ?? [];

    if (current.length !== built.content.length) {
      report.push(`${sample.id}: ${current.length} nodes vs ${built.content.length}`);
    } else {
      const mismatched = current.flatMap((node, index) =>
        markdownJsonEqual(node, built.content[index]) ? [] : [index],
      );
      if (mismatched.length > 0) report.push(`${sample.id}: mismatch ${mismatched.join(",")}`);
    }
    await act(async () => {
      await screen.unmount();
    });
  }
  expect(report).toEqual([]);
});

it("edits one table cell in WYSIWYG and keeps the alignment row and other cells", async () => {
  const source = markdownSample("gfm-table").markdown;
  serve(source);
  mocks.changeFileSaveSession.mockClear();
  const { screen } = await mount(source);

  const cell = screen.getByText("进行中").element();
  await userEvent.click(cell);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "已完成" });
  await vi.waitFor(() => expect(mocks.changeFileSaveSession).toHaveBeenCalled());

  const saved = mocks.changeFileSaveSession.mock.calls.at(-1)?.[1] as string;
  expect(saved).toContain("| 名称 | 状态 | 说明 |");
  expect(saved).toContain("| :--- | :---: | ---: |");
  expect(saved).toContain("| 文档 | 进行中已完成 | 支持 `a\\|b` 字面量 |");
  expect(saved).toContain("| 画布 | 待开始 | 含转义管道 a \\| b |");
});

it("toggles a task checkbox with a single-character block write", async () => {
  const source = markdownSample("nested-lists").markdown;
  serve(source);
  const { screen } = await mount(source);
  mocks.changeFileSaveSession.mockClear();

  const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (checkbox === null) throw new Error("Task list rendered no checkbox");
  await userEvent.click(checkbox);

  await vi.waitFor(() => expect(mocks.changeFileSaveSession).toHaveBeenCalled());
  const saved = mocks.changeFileSaveSession.mock.calls.at(-1)?.[1] as string;
  expect(saved).toBe(source.replace("- [ ] 顶层待办", "- [x] 顶层待办"));
  expect(saved).toHaveLength(source.length);
});
