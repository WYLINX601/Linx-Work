import type { Editor } from "@tiptap/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../../test/render";
import { LinxMarkdownSurface, type LinxMarkdownSurfaceProps } from "../LinxMarkdownSurface";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-doc"));
const REVISION = "c".repeat(64);
const SOURCE = "# 标题\n\n第一段。\n\n第二段。\n";

const mocks = vi.hoisted(() => ({
  changeFileSaveSession: vi.fn(),
  useFileSaveSession: vi.fn(),
  setBlockedFileDraft: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  clearProjectFileQueryData: vi.fn(),
  getProjectFileQueryAtom: vi.fn(() => ({})),
  getServerConfirmedProjectFileQueryData: vi.fn(),
  importWorkspaceImage: vi.fn(),
}));

vi.mock("~/components/files/fileSaveSessions", () => ({
  useFileSaveSession: mocks.useFileSaveSession,
  changeFileSaveSession: mocks.changeFileSaveSession,
  setBlockedFileDraft: mocks.setBlockedFileDraft,
  resolveConflict: vi.fn(),
  syncExternalCleanRevision: vi.fn(),
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  clearProjectFileQueryData: mocks.clearProjectFileQueryData,
  getProjectFileQueryAtom: mocks.getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: mocks.setProjectFileQueryData,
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

function serveRevision(contents: string, sha256: string): void {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents,
    byteLength: new TextEncoder().encode(contents).byteLength,
    truncated: false,
    sha256,
    exists: true,
  });
}

function baseProps(contents = SOURCE): LinxMarkdownSurfaceProps {
  return {
    environmentId: ENVIRONMENT_ID,
    cwd: "/repo",
    relativePath: "notes/today.md",
    threadRef: THREAD_REF,
    contents,
    workspaceMutationId: "revision-1",
    canWriteFiles: true,
    onPendingChange: vi.fn(),
    documentSha256: REVISION,
  };
}

async function mountEditor(contents = SOURCE): Promise<{
  readonly screen: Awaited<ReturnType<typeof render>>;
  readonly editor: Editor;
  [Symbol.asyncDispose](): Promise<void>;
}> {
  let ready: Editor | null = null;
  const screen = await render(
    <LinxMarkdownSurface
      {...baseProps(contents)}
      onEditorReady={(editor) => {
        ready = editor;
      }}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(ready).not.toBeNull();
    return ready as Editor;
  });
  await vi.waitFor(() => expect(editor.view.dom.isConnected).toBe(true));
  return {
    screen,
    editor,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
    },
  };
}

function lastSavedMarkdown(): string | undefined {
  const calls = mocks.changeFileSaveSession.mock.calls;
  return calls.at(-1)?.[1] as string | undefined;
}

it("renders the document in WYSIWYG mode and saves a block patch", async () => {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: SOURCE,
    byteLength: new TextEncoder().encode(SOURCE).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
  await using mounted = await mountEditor();
  const { screen } = mounted;

  expect(screen.container.textContent).toContain("第一段。");
  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "补充" });

  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。补充\n\n第二段。\n"));
  expect(mocks.setProjectFileQueryData).toHaveBeenCalled();
  expect(mocks.useFileSaveSession).toHaveBeenCalledWith(
    expect.objectContaining({ relativePath: "notes/today.md" }),
    expect.any(Function),
    { revisionPolicy: "required" },
  );
});

it("commits a Chinese IME composition and keeps undo/redo intact", async () => {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: SOURCE,
    byteLength: new TextEncoder().encode(SOURCE).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
  await using mounted = await mountEditor();
  const { screen } = mounted;
  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");

  const session = cdp();
  for (const text of ["h", "ha", "han", "hanz", "hanzi"]) {
    await session.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  }
  await session.send("Input.insertText", { text: "汉字" });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。汉字\n\n第二段。\n"));

  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(SOURCE));

  await userEvent.click(screen.getByRole("button", { name: "Redo" }));
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。汉字\n\n第二段。\n"));
});

it("reports the selection with its heading path and can add it to the composer", async () => {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: SOURCE,
    byteLength: new TextEncoder().encode(SOURCE).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
  const onSelectionChange = vi.fn();
  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...baseProps()}
      onEditorReady={(editor) => {
        ready = editor;
      }}
      onSelectionChange={onSelectionChange}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(ready).not.toBeNull();
    return ready as Editor;
  });

  let from = 0;
  let to = 0;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === "paragraph" && node.textContent.includes("第一段")) {
      from = position + 1;
      to = position + 1 + "第一段。".length;
      return false;
    }
    return true;
  });
  await act(async () => {
    editor.commands.setTextSelection({ from, to });
  });

  await vi.waitFor(() => expect(onSelectionChange).toHaveBeenCalled());
  const snapshot = onSelectionChange.mock.calls.at(-1)?.[0] as {
    readonly quote: string;
    readonly headingPath: ReadonlyArray<string>;
    readonly rangeLabel: string;
  };
  expect(snapshot.quote).toBe("第一段。");
  expect(snapshot.headingPath).toEqual(["标题"]);

  await userEvent.click(screen.getByRole("button", { name: "Add selection to composer" }));
  await expect.element(screen.getByText("Selection added to the composer.")).toBeVisible();
});

it("offers workspace files after [[ and inserts the chosen wiki link", async () => {
  serveRevision(SOURCE, REVISION);
  await using mounted = await mountEditor();
  const { screen } = mounted;
  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "[[" });
  await vi.waitFor(() => expect(mounted.editor.view.dom.textContent).toContain("第一段。[["));

  const suggestion = page.getByRole("button", { name: "目标.md" });
  await expect.element(suggestion).toBeVisible();
  await userEvent.click(suggestion);
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("[[目标.md]]"));
});

it("imports a pasted image into the document's assets and inserts a relative link", async () => {
  serveRevision(SOURCE, REVISION);
  mocks.importWorkspaceImage.mockResolvedValue({
    ok: true,
    relativePath: "notes/assets/pic-12345678.png",
    markdownSrc: "./assets/pic-12345678.png",
    markdown: "![pic](./assets/pic-12345678.png)",
    attachmentId: "attachment-image",
  });
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;
  mocks.changeFileSaveSession.mockClear();

  const data = new DataTransfer();
  data.items.add(new File([new Uint8Array([1, 2, 3])], "pic.png", { type: "image/png" }));
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() =>
    expect(lastSavedMarkdown()).toContain("![pic](./assets/pic-12345678.png)"),
  );
  expect(mocks.importWorkspaceImage).toHaveBeenCalledWith(
    expect.objectContaining({ documentPath: "notes/today.md" }),
  );
  expect(screen.container.textContent).toContain("第一段。");
});

it("switches between WYSIWYG and raw source without unmounting the editor", async () => {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: SOURCE,
    byteLength: new TextEncoder().encode(SOURCE).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;

  await userEvent.click(screen.getByRole("button", { name: "</>" }));
  await expect.element(screen.getByTestId("linx-markdown-source")).toBeVisible();
  const source = screen.getByTestId("linx-markdown-source");
  expect((source.element() as HTMLTextAreaElement).value).toBe(SOURCE);
  expect(editor.view.dom.isConnected).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: "WYSIWYG" }));
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="linx-markdown-source"]')).toBeNull(),
  );
  expect(editor.view.dom.isConnected).toBe(true);
});

it("follows a host source preference and reveals a requested line", async () => {
  serveRevision(SOURCE, REVISION);
  await using screen = await render(
    <LinxMarkdownSurface
      {...baseProps()}
      renderMarkdown={false}
      revealLine={3}
      revealRequestId={1}
    />,
  );

  await expect.element(screen.getByTestId("linx-markdown-source")).toBeVisible();
  const textarea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  await vi.waitFor(() => expect(textarea.selectionStart).toBe(SOURCE.indexOf("第一段")));

  // Turning the host's rendered preference back on returns to WYSIWYG in place.
  await screen.rerender(
    <LinxMarkdownSurface {...baseProps()} renderMarkdown revealLine={3} revealRequestId={1} />,
  );
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="linx-markdown-source"]')).toBeNull(),
  );
});

it("opens the conflict dialog when a stalled save meets a changed disk and keeps local on request", async () => {
  const otherRevision = "f".repeat(64);
  serveRevision(SOURCE, REVISION);
  let ready: Editor | null = null;
  await using _screen = await render(
    <LinxMarkdownSurface
      {...baseProps()}
      conflictProbeDelayMs={0}
      readDiskRevision={async () => ({
        contents: "# 标题\n\n别人改写的段落。\n",
        sha256: otherRevision,
      })}
      onEditorReady={(editor) => {
        ready = editor;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready).not.toBeNull());
  const listener = mocks.useFileSaveSession.mock.calls.at(-1)?.[1] as (
    path: string,
    pending: boolean,
  ) => void;
  await act(async () => {
    listener("notes/today.md", true);
  });

  await expect
    .element(page.getByRole("heading", { name: "This document changed on disk" }))
    .toBeVisible();
  expect(mocks.useFileSaveSession.mock.calls.at(-1)?.[1]).toBe(listener);

  const keepLocal = page.getByRole("button", { name: "Keep local version" });
  await act(() => {
    keepLocal.element().focus();
  });
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(mocks.useFileSaveSession.mock.calls.at(-1)?.[1]).not.toBe(listener),
  );
});

it("adopts an external clean revision and re-acquires the save session", async () => {
  const revisionTwo = "e".repeat(64);
  serveRevision(SOURCE, REVISION);
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;
  const firstListener = mocks.useFileSaveSession.mock.calls.at(-1)?.[1];

  const external = "# 标题\n\n磁盘上的新段落。\n\n第二段。\n";
  serveRevision(external, revisionTwo);
  await screen.rerender(
    <LinxMarkdownSurface
      {...baseProps()}
      contents={external}
      workspaceMutationId="revision-2"
      documentSha256={revisionTwo}
    />,
  );

  await vi.waitFor(() => expect(editor.view.dom.textContent).toContain("磁盘上的新段落。"));
  await vi.waitFor(() =>
    expect(mocks.useFileSaveSession.mock.calls.at(-1)?.[1]).not.toBe(firstListener),
  );
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
});

it("blocks raw-source writes that damage a protected block and restores it", async () => {
  const source =
    "# 项目说明\n\n<!-- AGENTS:START -->\n- 使用中文回复\n<!-- AGENTS:END -->\n\n以上约定由维护者管理。\n";
  serveRevision(source, REVISION);
  mocks.setBlockedFileDraft.mockClear();
  mocks.setProjectFileQueryData.mockClear();
  const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "notes/today.md" };
  const { screen } = await mountEditor(source);
  await userEvent.click(screen.getByRole("button", { name: "</>" }));
  const textarea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  await userEvent.click(textarea);

  await act(() => {
    textarea.setSelectionRange(source.length, source.length);
  });
  await cdp().send("Input.insertText", { text: "维护者改写的说明。" });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(`${source}维护者改写的说明。`));
  mocks.changeFileSaveSession.mockClear();

  const protectedOffset = source.indexOf("- 使用中文回复") + 2;
  await act(() => {
    textarea.setSelectionRange(protectedOffset, protectedOffset);
  });
  await cdp().send("Input.insertText", { text: "坏" });

  await expect.element(screen.getByTestId("linx-markdown-protected-warning")).toBeVisible();
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
  // The blocked draft must be visible to the tab-close and beforeunload guards.
  expect(mocks.setBlockedFileDraft).toHaveBeenLastCalledWith(target, expect.stringContaining("坏"));
  expect(mocks.setProjectFileQueryData).toHaveBeenCalledWith(
    ENVIRONMENT_ID,
    "/repo",
    "notes/today.md",
    expect.stringContaining("坏"),
  );

  await userEvent.click(screen.getByTestId("linx-markdown-restore-protected").element());
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(`${source}维护者改写的说明。`));
  expect(mocks.setBlockedFileDraft).toHaveBeenLastCalledWith(target, null);
  await vi.waitFor(() =>
    expect(
      screen.container.querySelector('[data-testid="linx-markdown-protected-warning"]'),
    ).toBeNull(),
  );
});

it("keeps the mounted editor and its undo stack through a WebSocket drop", async () => {
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: SOURCE,
    byteLength: new TextEncoder().encode(SOURCE).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;
  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "在线" });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。在线\n\n第二段。\n"));
  const savesBeforeDrop = mocks.changeFileSaveSession.mock.calls.length;

  await screen.rerender(<LinxMarkdownSurface {...baseProps()} canWriteFiles={false} />);
  await expect.element(screen.getByTestId("linx-markdown-connection-banner")).toBeVisible();
  expect(editor.view.dom.isConnected).toBe(true);
  await userEvent.click(editor.view.dom);
  await cdp().send("Input.insertText", { text: "离线" });
  expect(mocks.changeFileSaveSession.mock.calls.length).toBe(savesBeforeDrop);

  await screen.rerender(<LinxMarkdownSurface {...baseProps()} canWriteFiles />);
  await vi.waitFor(() =>
    expect(
      screen.container.querySelector('[data-testid="linx-markdown-connection-banner"]'),
    ).toBeNull(),
  );
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(SOURCE));
});
