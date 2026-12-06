import type { Editor } from "@tiptap/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";

import { act, render } from "../../../../../test/render";
import { LinxMarkdownSurface, type LinxMarkdownSurfaceProps } from "../LinxMarkdownSurface";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-doc"));
const REVISION = "c".repeat(64);
const SOURCE = "# 标题\n\n第一段。\n\n第二段。\n";

const mocks = vi.hoisted(() => ({
  changeFileSaveSession: vi.fn(),
  useFileSaveSession: vi.fn(),
  useFileSaveConflict: vi.fn<() => unknown>(() => null),
  flush: vi.fn<() => Promise<string>>(async () => "saved"),
  getConfirmedFileRevision: vi.fn(),
  resolveConflict: vi.fn(async () => true),
  setBlockedFileDraft: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  clearProjectFileQueryData: vi.fn(),
  submitConfirmedProjectFileQueryData: vi.fn(),
  getProjectFileQueryAtom: vi.fn(() => ({})),
  getServerConfirmedProjectFileQueryData: vi.fn(),
  syncExternalCleanRevision: vi.fn(),
  importWorkspaceImage: vi.fn(),
}));

vi.mock("~/components/files/fileSaveSessions", () => ({
  useFileSaveSession: mocks.useFileSaveSession,
  useFileSaveConflict: mocks.useFileSaveConflict,
  changeFileSaveSession: mocks.changeFileSaveSession,
  flush: mocks.flush,
  getConfirmedFileRevision: mocks.getConfirmedFileRevision,
  resolveConflict: mocks.resolveConflict,
  setBlockedFileDraft: mocks.setBlockedFileDraft,
  syncExternalCleanRevision: mocks.syncExternalCleanRevision,
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  clearProjectFileQueryData: mocks.clearProjectFileQueryData,
  submitConfirmedProjectFileQueryData: mocks.submitConfirmedProjectFileQueryData,
  getProjectFileConflictReadAtom: mocks.getProjectFileQueryAtom,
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

type SurfaceScreen = { getByTestId: (id: string) => any };

/** Opens the `···` menu of this surface; only its popup leaves the render container. */
async function openMoreMenu(screen: SurfaceScreen): Promise<void> {
  await userEvent.click(screen.getByTestId("linx-markdown-more"));
}

/** The source toggle lives in the `···` menu; nothing else in the surface offers one. */
async function switchToSource(screen: SurfaceScreen): Promise<void> {
  await openMoreMenu(screen);
  // Exactly one popup is open, so the page scope is unambiguous here.
  await userEvent.click(page.getByTestId("linx-markdown-mode-toggle"));
}

/** The escape capsule is the only return path while the raw source is showing. */
async function switchToWysiwyg(screen: { getByTestId: (id: string) => any }): Promise<void> {
  await userEvent.click(screen.getByTestId("linx-markdown-source-escape"));
}

/** The format bar is a toggle; open it only when the requested button is not already there. */
async function openFormatBar(
  screen: {
    readonly container: HTMLElement;
    getByRole: (role: "button", options: { name: string }) => any;
  },
  buttonName: string,
): Promise<void> {
  if (screen.container.querySelector(`[aria-label="${buttonName}"]`) !== null) return;
  await userEvent.click(screen.getByRole("button", { name: "Text formatting" }));
}

async function clickUndo(screen: Parameters<typeof openFormatBar>[0]) {
  await openFormatBar(screen, "Undo");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
}

async function clickRedo(screen: Parameters<typeof openFormatBar>[0]) {
  await openFormatBar(screen, "Redo");
  await userEvent.click(screen.getByRole("button", { name: "Redo" }));
}

/** "Add selection to composer" lives in the `···` menu, the one place always reachable. */
async function addSelectionToComposer(screen: SurfaceScreen): Promise<void> {
  await openMoreMenu(screen);
  await userEvent.click(page.getByText("Add selection to composer"));
}

function resetSessionMocks(): void {
  mocks.useFileSaveConflict.mockReturnValue(null);
  mocks.resolveConflict.mockResolvedValue(true);
  mocks.getConfirmedFileRevision.mockReturnValue(null);
  mocks.flush.mockResolvedValue("saved");
}

function serveRevision(contents: string, sha256: string): void {
  resetSessionMocks();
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

function pendingListener(): (path: string, pending: boolean) => void {
  return mocks.useFileSaveSession.mock.calls.at(-1)?.[1] as (
    path: string,
    pending: boolean,
  ) => void;
}

async function pressDialogButton(name: string): Promise<void> {
  const button = page.getByRole("button", { name });
  await act(() => {
    button.element().focus();
  });
  await userEvent.keyboard("{Enter}");
}

it("renders the document in WYSIWYG mode and saves a block patch", async () => {
  resetSessionMocks();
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

  await clickUndo(screen);
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(SOURCE));

  await clickRedo(screen);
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
  mocks.getConfirmedFileRevision.mockReturnValue({ contents: SOURCE, sha256: REVISION });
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

  await addSelectionToComposer(screen);
  await expect.element(screen.getByText("Selection added to the composer.")).toBeVisible();
  const record = useComposerDraftStore
    .getState()
    .getComposerDraft(THREAD_REF)
    ?.documentSelections.at(-1);
  expect(record).toMatchObject({
    startOffset: SOURCE.indexOf("第一段。"),
    endOffset: SOURCE.indexOf("第一段。") + "第一段。".length,
    contentSnapshot: "第一段。",
    documentRevision: REVISION,
  });
});

it("binds a duplicate-text selection to its own occurrence", async () => {
  const source = "# 标题\n\n重复文本。\n\n重复文本。\n";
  serveRevision(source, REVISION);
  mocks.getConfirmedFileRevision.mockReturnValue({ contents: source, sha256: REVISION });
  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...baseProps(source)}
      onEditorReady={(editor) => {
        ready = editor;
      }}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(ready).not.toBeNull();
    return ready as Editor;
  });

  let seen = 0;
  let from = 0;
  let to = 0;
  editor.state.doc.forEach((node, position) => {
    if (node.type.name !== "paragraph" || node.textContent !== "重复文本。") return;
    seen += 1;
    if (seen === 2) {
      from = position + 1;
      to = from + "重复文本。".length;
    }
  });
  await act(async () => {
    editor.commands.setTextSelection({ from, to });
  });
  await vi.waitFor(() => expect(screen.getByTestId("linx-markdown-annotations")).toBeDefined());
  const selectionsBefore =
    useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.documentSelections.length ?? 0;
  await addSelectionToComposer(screen);
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.documentSelections.length,
    ).toBe(selectionsBefore + 1),
  );

  const second = source.lastIndexOf("重复文本。");
  const record = useComposerDraftStore
    .getState()
    .getComposerDraft(THREAD_REF)
    ?.documentSelections.at(-1);
  expect(record).toMatchObject({
    startOffset: second,
    endOffset: second + "重复文本。".length,
    contentSnapshot: "重复文本。",
    documentRevision: REVISION,
  });
});

it("flushes an unsaved draft before binding the selection to a revision", async () => {
  const saved = "# 标题\n\n第一段。补充\n\n第二段。\n";
  const savedRevision = "d".repeat(64);
  serveRevision(SOURCE, REVISION);
  mocks.getConfirmedFileRevision.mockReturnValue({ contents: saved, sha256: savedRevision });
  mocks.flush.mockResolvedValue("saved");
  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...baseProps()}
      onEditorReady={(editor) => {
        ready = editor;
      }}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(ready).not.toBeNull();
    return ready as Editor;
  });

  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "补充" });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(saved));
  await act(async () => {
    pendingListener()("notes/today.md", true);
  });

  let from = 0;
  let to = 0;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === "paragraph" && node.textContent.startsWith("第一段。")) {
      from = position + 1;
      to = from + node.textContent.length;
      return false;
    }
    return true;
  });
  await act(async () => {
    editor.commands.setTextSelection({ from, to });
  });
  await vi.waitFor(() => expect(screen.getByTestId("linx-markdown-annotations")).toBeDefined());
  await addSelectionToComposer(screen);

  await vi.waitFor(() => expect(mocks.flush).toHaveBeenCalled());
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.documentSelections.at(-1),
    ).toMatchObject({
      contentSnapshot: "第一段。补充",
      documentRevision: savedRevision,
    }),
  );
});

it("refuses to bind a selection when the draft cannot be confirmed", async () => {
  serveRevision(SOURCE, REVISION);
  mocks.flush.mockResolvedValue("paused");
  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...baseProps()}
      onEditorReady={(editor) => {
        ready = editor;
      }}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(ready).not.toBeNull();
    return ready as Editor;
  });
  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "补充" });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。补充\n\n第二段。\n"));
  await act(async () => {
    pendingListener()("notes/today.md", true);
  });

  let from = 0;
  let to = 0;
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === "paragraph" && node.textContent.startsWith("第一段。")) {
      from = position + 1;
      to = from + node.textContent.length;
      return false;
    }
    return true;
  });
  await act(async () => {
    editor.commands.setTextSelection({ from, to });
  });
  const selectionsBefore =
    useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.documentSelections.length ?? 0;
  await addSelectionToComposer(screen);

  await expect
    .element(screen.getByText("Save the document before adding this selection to the composer."))
    .toBeVisible();
  expect(
    useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.documentSelections.length ?? 0,
  ).toBe(selectionsBefore);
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

  await switchToSource(screen);
  await expect.element(screen.getByTestId("linx-markdown-source")).toBeVisible();
  const source = screen.getByTestId("linx-markdown-source");
  expect((source.element() as HTMLTextAreaElement).value).toBe(SOURCE);
  expect(editor.view.dom.isConnected).toBe(true);

  await switchToWysiwyg(screen);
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

it("opens the conflict dialog from the save session conflict and keeps it on a second conflict", async () => {
  const otherRevision = "f".repeat(64);
  const diskAfterSecondConflict = "# 标题\n\n第二次写入时的磁盘版本。\n";
  serveRevision(SOURCE, REVISION);
  let conflict: unknown = null;
  mocks.useFileSaveConflict.mockImplementation(() => conflict);
  mocks.resolveConflict.mockResolvedValue(false);
  const readDiskRevision = vi.fn(async () => ({
    contents: diskAfterSecondConflict,
    sha256: otherRevision,
  }));
  let ready: Editor | null = null;
  const props = {
    ...baseProps(),
    readDiskRevision,
    onEditorReady: (editor: Editor | null) => {
      ready = editor;
    },
  };
  await using screen = await render(<LinxMarkdownSurface {...props} />);
  await vi.waitFor(() => expect(ready).not.toBeNull());

  conflict = {
    baseContents: SOURCE,
    expectedSha256: REVISION,
    actualSha256: otherRevision,
    localContents: "# 标题\n\n本地草稿。\n\n第二段。\n",
  };
  await screen.rerender(<LinxMarkdownSurface {...props} />);

  await expect
    .element(page.getByRole("heading", { name: "This document changed on disk" }))
    .toBeVisible();
  await vi.waitFor(() => expect(readDiskRevision).toHaveBeenCalled());

  // The second CAS rejection keeps the real session paused, so the dialog must stay
  // and show the newest disk version instead of closing over a blocked save.
  await pressDialogButton("Keep local version");
  await vi.waitFor(() =>
    expect(mocks.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "notes/today.md" }),
      "keep_local",
    ),
  );
  await expect
    .element(page.getByRole("heading", { name: "This document changed on disk" }))
    .toBeVisible();
  await vi.waitFor(() => expect(readDiskRevision.mock.calls.length).toBeGreaterThanOrEqual(2));
});

it("publishes the adopted disk revision before reacquiring the Markdown save session", async () => {
  serveRevision(SOURCE, REVISION);
  mocks.resolveConflict.mockClear();
  mocks.submitConfirmedProjectFileQueryData.mockClear();
  const disk = { contents: "# Disk\n\nAdopted revision.\n", sha256: "b".repeat(64) };
  const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "notes/today.md" };
  mocks.useFileSaveConflict.mockReturnValue({
    baseContents: SOURCE,
    expectedSha256: REVISION,
    actualSha256: disk.sha256,
    localContents: "# Local\n",
  });
  await using screen = await render(
    <LinxMarkdownSurface {...baseProps()} readDiskRevision={async () => disk} />,
  );
  const firstListener = mocks.useFileSaveSession.mock.lastCall?.[1];
  const submittedAtReacquire = vi.fn();
  mocks.useFileSaveSession.mockImplementation((_target, listener) => {
    if (listener !== firstListener) {
      submittedAtReacquire(mocks.submitConfirmedProjectFileQueryData.mock.lastCall);
    }
  });
  try {
    await pressDialogButton("Use disk version");
    await vi.waitFor(() => expect(submittedAtReacquire).toHaveBeenCalled());
    expect(submittedAtReacquire.mock.calls).toEqual(
      expect.arrayContaining([
        [[ENVIRONMENT_ID, "/repo", "notes/today.md", disk.contents, disk.sha256, true]],
      ]),
    );
    expect(mocks.resolveConflict).toHaveBeenCalledWith(target, "reload_disk", undefined, {
      ...disk,
      exists: true,
    });
    await expect.element(screen.getByText("Adopted revision.")).toBeVisible();
  } finally {
    mocks.useFileSaveSession.mockImplementation(() => undefined);
  }
});

it("keeps the conflict dialog for a file deleted on disk", async () => {
  serveRevision(SOURCE, REVISION);
  mocks.useFileSaveConflict.mockReturnValue({
    baseContents: SOURCE,
    expectedSha256: REVISION,
    actualSha256: null,
    localContents: "# 标题\n\n本地草稿。\n",
  });
  const readDiskRevision = vi.fn(async () => ({ contents: "", sha256: null }));
  await using screen = await render(
    <LinxMarkdownSurface {...baseProps()} readDiskRevision={readDiskRevision} />,
  );

  await expect
    .element(page.getByRole("heading", { name: "This document changed on disk" }))
    .toBeVisible();
  await expect.element(screen.getByText("The file was deleted on disk.")).toBeVisible();
  expect(page.getByRole("button", { name: "Use disk version" }).element()).not.toBeDisabled();
});

it("does not adopt a disk version that could not be read", async () => {
  serveRevision(SOURCE, REVISION);
  mocks.useFileSaveConflict.mockReturnValue({
    baseContents: SOURCE,
    expectedSha256: REVISION,
    actualSha256: "f".repeat(64),
    localContents: "# 标题\n\n本地草稿。\n",
  });
  const readDiskRevision = vi.fn(async () => null);
  await using screen = await render(
    <LinxMarkdownSurface {...baseProps()} readDiskRevision={readDiskRevision} />,
  );

  await expect
    .element(screen.getByText("The disk version could not be read. Keep local or save a copy."))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Use disk version" }).element()).toBeDisabled();
});

it("keeps the local draft when the disk version exceeds the read limit", async () => {
  serveRevision(SOURCE, REVISION);
  mocks.resolveConflict.mockClear();
  mocks.submitConfirmedProjectFileQueryData.mockClear();
  mocks.setBlockedFileDraft.mockClear();
  const localContents = "# Local draft\n";
  mocks.useFileSaveConflict.mockReturnValue({
    baseContents: SOURCE,
    expectedSha256: REVISION,
    actualSha256: null,
    localContents,
  });
  const readDiskRevision = vi.fn(async () => ({
    contents: "# Partial disk version\n",
    sha256: null,
    truncated: true,
  }));

  await using _screen = await render(
    <LinxMarkdownSurface {...baseProps(localContents)} readDiskRevision={readDiskRevision} />,
  );

  await expect.element(page.getByText(/exceeds the read limit/)).toBeVisible();
  expect(page.getByRole("button", { name: "Disk version", exact: true }).element()).toBeDisabled();
  expect(page.getByRole("button", { name: "Use disk version" }).element()).toBeDisabled();
  expect(mocks.resolveConflict).not.toHaveBeenCalled();
  expect(mocks.submitConfirmedProjectFileQueryData).not.toHaveBeenCalled();
  expect(mocks.setBlockedFileDraft).not.toHaveBeenCalledWith(expect.anything(), null);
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

it("keeps a blocked draft off an external revision and restores it against the old base", async () => {
  const source = "# 标题\n\n<!-- AGENTS:START -->\n- 原内容\n<!-- AGENTS:END -->\n";
  const externalRevision = "a".repeat(64);
  serveRevision(source, REVISION);
  const { screen } = await mountEditor(source);
  await switchToSource(screen);
  const textarea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  await userEvent.click(textarea);

  const protectedOffset = source.indexOf("- 原内容") + 2;
  await act(() => {
    textarea.setSelectionRange(protectedOffset, protectedOffset);
  });
  await cdp().send("Input.insertText", { text: "已改写" });
  await expect.element(screen.getByTestId("linx-markdown-protected-warning")).toBeVisible();
  expect(textarea.value).toContain("已改写");

  mocks.syncExternalCleanRevision.mockClear();
  mocks.changeFileSaveSession.mockClear();
  const external = source.replace("- 原内容", "- 外部新内容");
  serveRevision(external, externalRevision);
  await act(async () => {
    await screen.rerender(
      <LinxMarkdownSurface
        {...baseProps(source)}
        contents={external}
        documentSha256={externalRevision}
      />,
    );
  });
  await act(async () => {});

  // The blocked draft owns the visible text and the session base. Adopting the
  // external revision here would pair the old draft with a digest it never saw.
  expect(mocks.syncExternalCleanRevision).not.toHaveBeenCalled();
  expect(textarea.value).toContain("已改写");
  expect(textarea.value).not.toContain("外部新内容");

  await userEvent.click(screen.getByTestId("linx-markdown-restore-protected"));
  await vi.waitFor(() => expect(mocks.changeFileSaveSession).toHaveBeenCalled());
  const restored = mocks.changeFileSaveSession.mock.calls.at(-1)?.[1] as string;
  expect(restored).toContain("- 原内容");
  expect(restored).not.toContain("- 外部新内容");
  expect(restored).not.toContain("已改写");
});

it("revalidates a reopened draft when the server-confirmed read arrives late", async () => {
  const lateRevision = "d".repeat(64);
  const confirmed = "# 标题\n\n<!-- AGENTS:START -->\n- 原内容\n<!-- AGENTS:END -->\n\n正文。\n";
  const damaged = "# 标题\n\n<!-- AGENTS:START -->\n- 被改写\n<!-- AGENTS:END -->\n\n正文。\n";
  resetSessionMocks();
  mocks.setBlockedFileDraft.mockClear();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue(null);
  const screen = await render(
    <LinxMarkdownSurface {...baseProps(damaged)} documentSha256={null} />,
  );

  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: confirmed,
    byteLength: new TextEncoder().encode(confirmed).byteLength,
    truncated: false,
    sha256: lateRevision,
    exists: true,
  });
  await act(async () => {
    await screen.rerender(
      <LinxMarkdownSurface {...baseProps(damaged)} documentSha256={lateRevision} />,
    );
  });

  await expect.element(screen.getByTestId("linx-markdown-protected-warning")).toBeVisible();
  expect(
    screen.container
      .querySelector("[data-linx-markdown-mode]")
      ?.getAttribute("data-linx-markdown-mode"),
  ).toBe("source");
  expect(mocks.setBlockedFileDraft).toHaveBeenCalledWith(
    { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "notes/today.md" },
    damaged,
  );
});

it("adopts a same-text external revision digest without a false conflict", async () => {
  const bomRevision = "f".repeat(64);
  serveRevision(SOURCE, REVISION);
  mocks.syncExternalCleanRevision.mockClear();
  await using mounted = await mountEditor();
  const { screen } = mounted;

  // The decoded text is byte-identical; only the file digest moved (a BOM edit).
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath: "notes/today.md",
    contents: SOURCE,
    byteLength: new TextEncoder().encode(SOURCE).byteLength,
    truncated: false,
    sha256: bomRevision,
    exists: true,
  });
  await act(async () => {
    await screen.rerender(<LinxMarkdownSurface {...baseProps()} documentSha256={bomRevision} />);
  });

  await vi.waitFor(() =>
    expect(mocks.syncExternalCleanRevision).toHaveBeenCalledWith(
      { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "notes/today.md" },
      { contents: SOURCE, sha256: bomRevision },
    ),
  );
});

it("blocks raw-source writes that damage a protected block and restores it", async () => {
  const source =
    "# 项目说明\n\n<!-- AGENTS:START -->\n- 使用中文回复\n<!-- AGENTS:END -->\n\n以上约定由维护者管理。\n";
  serveRevision(source, REVISION);
  mocks.setBlockedFileDraft.mockClear();
  mocks.setProjectFileQueryData.mockClear();
  const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "notes/today.md" };
  const { screen } = await mountEditor(source);
  await switchToSource(screen);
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

it("keeps the entire raw draft when a real marker is joined to body text after a fenced example", async () => {
  const source = [
    "~~~md",
    "<!-- DOC:START -->",
    "example",
    "<!-- DOC:END -->",
    "~~~",
    "",
    "<!-- DOC:START -->",
    "controlled",
    "<!-- DOC:END -->",
    "",
    "body",
    "",
  ].join("\n");
  const current = source.replace("<!-- DOC:END -->\n\nbody", "<!-- DOC:END --> body");
  serveRevision(source, REVISION);
  await using mounted = await mountEditor(current);
  const { screen } = mounted;
  const textarea = screen.getByTestId("linx-markdown-source");
  await expect.element(textarea).toHaveValue(current);
  mocks.setBlockedFileDraft.mockClear();
  mocks.setProjectFileQueryData.mockClear();
  mocks.changeFileSaveSession.mockClear();

  await userEvent.click(screen.getByTestId("linx-markdown-restore-protected"));
  await expect.element(screen.getByText(/could not be restored automatically/u)).toBeVisible();
  await expect.element(textarea).toHaveValue(current);
  expect(mocks.setBlockedFileDraft).not.toHaveBeenCalled();
  expect(mocks.setProjectFileQueryData).not.toHaveBeenCalled();
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
});

it("refuses a select-all deletion that would remove a protected block", async () => {
  const source = [
    "# 项目说明",
    "",
    "<!-- AGENTS:START -->",
    "- 使用中文回复",
    "<!-- AGENTS:END -->",
    "",
    "以上约定由维护者管理。",
    "",
  ].join("\n");
  serveRevision(source, REVISION);
  const { editor } = await mountEditor(source);
  mocks.changeFileSaveSession.mockClear();
  const before = JSON.stringify(editor.getJSON());

  await act(async () => {
    editor.commands.selectAll();
    editor.commands.deleteSelection();
  });

  expect(JSON.stringify(editor.getJSON())).toBe(before);
  expect(editor.getJSON().content?.map((node) => node.type)).toContain("protectedBlock");
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
});

it("splits a paragraph with Enter and saves without a duplicated block id", async () => {
  serveRevision(SOURCE, REVISION);
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;
  const paragraph = screen.getByText("第一段。").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await userEvent.keyboard("{Enter}");
  await cdp().send("Input.insertText", { text: "新段落。" });

  await vi.waitFor(() =>
    expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。\n\n新段落。\n\n第二段。\n"),
  );
  const blockIds = editor
    .getJSON()
    .content?.map((node) => node.attrs?.blockId)
    .filter((blockId): blockId is string => typeof blockId === "string");
  expect(new Set(blockIds).size).toBe(blockIds?.length);
});

it("saves after deleting consecutive paragraphs", async () => {
  const source = "# 标题\n\n第一段。\n\n第二段。\n";
  serveRevision(source, REVISION);
  await using mounted = await mountEditor(source);
  const { editor } = mounted;
  const range: { from: number | null; to: number | null } = { from: null, to: null };
  editor.state.doc.forEach((node, position) => {
    if (node.textContent === "第一段。") range.from = position + 1;
    if (node.textContent === "第二段。") range.to = position + 1 + node.textContent.length;
  });
  if (range.from === null || range.to === null) throw new Error("Missing paragraphs");
  const selectionRange = { from: range.from, to: range.to };

  await act(async () => {
    editor.commands.setTextSelection(selectionRange);
    editor.commands.deleteSelection();
  });

  await vi.waitFor(() => expect(lastSavedMarkdown()).toBeDefined());
  expect(lastSavedMarkdown()).not.toContain("第一段。");
  expect(lastSavedMarkdown()).not.toContain("第二段。");
  expect(lastSavedMarkdown()).toContain("# 标题");
});

it("reopens a blocked draft against the server-confirmed protected baseline", async () => {
  const source =
    "# 项目说明\n\n<!-- AGENTS:START -->\n- 使用中文回复\n<!-- AGENTS:END -->\n\n以上约定由维护者管理。\n";
  const damaged = source.replace("- 使用中文回复", "- 使用英文回复");
  serveRevision(source, REVISION);
  mocks.setBlockedFileDraft.mockClear();
  mocks.changeFileSaveSession.mockClear();
  const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "notes/today.md" };

  const { screen } = await mountEditor(damaged);

  await expect.element(screen.getByTestId("linx-markdown-protected-warning")).toBeVisible();
  expect(
    screen.container
      .querySelector("[data-linx-markdown-mode]")
      ?.getAttribute("data-linx-markdown-mode"),
  ).toBe("source");
  expect(mocks.setBlockedFileDraft).toHaveBeenCalledWith(target, damaged);

  const textarea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  await userEvent.click(textarea);
  await act(() => {
    textarea.setSelectionRange(damaged.length, damaged.length);
  });
  await cdp().send("Input.insertText", { text: "补充。" });
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  await userEvent.click(screen.getByTestId("linx-markdown-restore-protected").element());
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(`${source}补充。`));
  expect(mocks.setBlockedFileDraft).toHaveBeenLastCalledWith(target, null);
});

it("adopts raw-source edits when the host switches back to WYSIWYG", async () => {
  serveRevision(SOURCE, REVISION);
  await using screen = await render(
    <LinxMarkdownSurface {...baseProps()} renderMarkdown={false} />,
  );
  const textarea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  await userEvent.click(textarea);
  const insertAt = SOURCE.indexOf("第二段。") + "第二段。".length;
  await act(() => {
    textarea.setSelectionRange(insertAt, insertAt);
  });
  await cdp().send("Input.insertText", { text: "补充" });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。\n\n第二段。补充\n"));

  await screen.rerender(<LinxMarkdownSurface {...baseProps()} renderMarkdown />);
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="linx-markdown-source"]')).toBeNull(),
  );
  await vi.waitFor(() => expect(screen.container.textContent).toContain("第二段。补充"));

  const paragraph = screen.getByText("第二段。补充").element();
  await userEvent.click(paragraph);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "再补" });

  await vi.waitFor(() =>
    expect(lastSavedMarkdown()).toBe("# 标题\n\n第一段。\n\n第二段。补充再补\n"),
  );
});

it("keeps list markers across repeated checkbox clicks", async () => {
  const source = ["* [ ] 第一项", "* [ ] 第二项", "* [ ] 第三项", ""].join("\n");
  serveRevision(source, REVISION);
  await using mounted = await mountEditor(source);
  const { screen } = mounted;
  const boxes = screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(boxes).toHaveLength(3);

  await userEvent.click(boxes[0] as HTMLInputElement);
  await vi.waitFor(() =>
    expect(lastSavedMarkdown()).toBe("* [x] 第一项\n* [ ] 第二项\n* [ ] 第三项\n"),
  );

  await userEvent.click(boxes[1] as HTMLInputElement);
  await vi.waitFor(() =>
    expect(lastSavedMarkdown()).toBe("* [x] 第一项\n* [x] 第二项\n* [ ] 第三项\n"),
  );
  expect(lastSavedMarkdown()).not.toContain("- [");
});

it("renders no checkbox for a plain item in a mixed task list", async () => {
  const source = ["* plain", "* [ ] 任务一", "* [ ] 任务二", ""].join("\n");
  serveRevision(source, REVISION);
  await using mounted = await mountEditor(source);
  const { screen } = mounted;

  const boxes = screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(boxes).toHaveLength(2);
  const firstItem = screen.container.querySelector("li");
  expect(firstItem?.querySelector('input[type="checkbox"]')).toBeNull();
  expect(firstItem?.textContent).toContain("plain");
});

it("saves a paragraph pasted from another document with an external block id", async () => {
  serveRevision(SOURCE, REVISION);
  await using mounted = await mountEditor();
  const { editor } = mounted;
  mocks.changeFileSaveSession.mockClear();

  const data = new DataTransfer();
  data.setData("text/html", '<p data-block-id="block-9">粘贴段落。</p>');
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("粘贴段落。"));
});

it("keeps CRLF line endings when editing raw source outside a protected block", async () => {
  const source = [
    "# 标题",
    "",
    "<!-- AGENTS:START -->",
    "- 使用中文回复",
    "<!-- AGENTS:END -->",
    "",
    "以上约定由维护者管理。",
    "",
  ].join("\r\n");
  serveRevision(source, REVISION);
  const { screen } = await mountEditor(source);
  await switchToSource(screen);
  const textarea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  await userEvent.click(textarea);
  await act(() => {
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  });
  await cdp().send("Input.insertText", { text: "补充。" });

  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(`${source}补充。`));
  expect(lastSavedMarkdown()?.replace(/\r\n/gu, "")).not.toContain("\n");
  expect(
    screen.container.querySelector('[data-testid="linx-markdown-protected-warning"]'),
  ).toBeNull();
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
  await clickUndo(screen);
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(SOURCE));
});

it("offers exactly one source toggle and reports the preference to the host", async () => {
  serveRevision(SOURCE, REVISION);
  const onRenderMarkdownChange = vi.fn();
  await using screen = await render(
    <LinxMarkdownSurface {...baseProps()} hostActions={{ onRenderMarkdownChange }} />,
  );

  expect(screen.container.querySelector('[data-testid="linx-markdown-toolbar"]')).toBeNull();
  expect(screen.container.querySelector('[data-testid="linx-markdown-source-escape"]')).toBeNull();

  await openMoreMenu(screen);
  await userEvent.click(page.getByTestId("linx-markdown-mode-toggle"));
  await vi.waitFor(() => expect(onRenderMarkdownChange).toHaveBeenCalledWith(false));

  await userEvent.click(screen.getByTestId("linx-markdown-source-escape"));
  await vi.waitFor(() => expect(onRenderMarkdownChange).toHaveBeenLastCalledWith(true));
});

it("adds frontmatter once from the menu and only while none exists", async () => {
  serveRevision(SOURCE, REVISION);
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;

  await openMoreMenu(screen);
  await userEvent.click(page.getByTestId("linx-markdown-add-frontmatter"));
  await vi.waitFor(() => expect(lastSavedMarkdown()).toMatch(/^---\r?\n---\r?\n/));
  // Only the block ahead of the body is new; its bytes are unchanged.
  expect(lastSavedMarkdown()?.endsWith(SOURCE)).toBe(true);

  await openMoreMenu(screen);
  await expect.element(page.getByTestId("linx-markdown-add-frontmatter")).toBeDisabled();
  expect(editor.getJSON().content?.[0]?.type).toBe("frontmatter");
});

it("buffers the canvas top from its own width, not the viewport", async () => {
  // jsdom-less browser tests render without the stylesheet, so the canvas has no natural
  // width cap; pin the measured width to prove the 780px rule reads it and not the viewport.
  serveRevision(SOURCE, REVISION);
  const host = document.createElement("div");
  host.style.width = "600px";
  document.body.append(host);
  await using screen = await render(<LinxMarkdownSurface {...baseProps()} />, {
    container: host,
  });

  const page = await vi.waitFor(() => {
    const found = screen.container.querySelector<HTMLElement>(".linx-md-page");
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
  await vi.waitFor(() => expect(page.style.paddingTop).toBe("52px"));
  expect(screen.container.querySelector('[data-testid="linx-markdown-top-fade"]')).not.toBeNull();

  // The rule reads the canvas, not the host, so the canvas itself has to cross 780px. The
  // parent is a flex column, so the width is forced without touching the flex basis.
  const resized = new Promise((resolve) => new ResizeObserver(resolve).observe(page));
  page.style.width = "1000px";
  page.style.minWidth = "1000px";
  page.style.maxWidth = "none";
  host.style.width = "1000px";
  await resized;
  expect(page.clientWidth).toBeGreaterThanOrEqual(780);
  await vi.waitFor(() => expect(page.style.paddingTop).toBe("20px"));
  expect(screen.container.querySelector('[data-testid="linx-markdown-top-fade"]')).toBeNull();
});

it("keeps the unified capsule compact on format toggle, exposes explorer toggle, and renders the document title header", async () => {
  serveRevision(SOURCE, REVISION);
  const onToggleExplorer = vi.fn();
  await using screen = await render(
    <LinxMarkdownSurface
      {...baseProps()}
      hostActions={{
        breadcrumbTrail: "notes/today.md",
        absolutePath: "/repo/notes/today.md",
        explorerOpen: false,
        onToggleExplorer,
      }}
    />,
  );

  // Obsidian-style header shows parent directory + stripped title in WYSIWYG.
  const header = screen.container.querySelector<HTMLElement>(
    '[data-testid="linx-markdown-scroll-path"]',
  );
  expect(header).not.toBeNull();
  expect(header!.textContent).toContain("notes");
  expect(header!.querySelector("h1")?.textContent).toBe("today");

  // Primary capsule width stays compact when expanding Text formatting.
  const primaryCapsule = screen.container.querySelector<HTMLElement>(
    '[role="toolbar"][aria-label="Document tools"]',
  )!;
  expect(primaryCapsule).not.toBeNull();
  const widthBefore = primaryCapsule.getBoundingClientRect().width;

  await userEvent.click(screen.getByRole("button", { name: "Text formatting" }));
  await vi.waitFor(() => {
    expect(
      screen.container.querySelector('[role="toolbar"][aria-label="Text formatting"]'),
    ).not.toBeNull();
  });
  const widthAfter = primaryCapsule.getBoundingClientRect().width;
  expect(Math.abs(widthAfter - widthBefore)).toBeLessThanOrEqual(1);

  // Show file explorer lives directly inside the outer capsule.
  await userEvent.click(screen.getByRole("button", { name: "Show file explorer" }));
  expect(onToggleExplorer).toHaveBeenCalledTimes(1);

  // Document path lives inside the More menu alongside the icon quick-action bar.
  await openMoreMenu(screen);
  await expect.element(page.getByRole("toolbar", { name: "Quick document actions" })).toBeVisible();
  expect(document.querySelector('[aria-label="Document path"]')?.textContent).toContain(
    "notes/today.md",
  );

  // Switching to source mode hides the rendered document header.
  await userEvent.click(page.getByTestId("linx-markdown-mode-toggle"));
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[data-testid="linx-markdown-scroll-path"]')).toBeNull();
  });
});

it("renders the selection bubble with an icon-only Annotate button and no horizontal overflow", async () => {
  serveRevision(SOURCE, REVISION);
  const host = document.createElement("div");
  host.style.width = "760px";
  document.body.append(host);
  await using mounted = await mountEditor();
  const { screen, editor } = mounted;

  await act(async () => {
    editor.commands.setTextSelection({ from: 2, to: 8 });
  });

  const bubble = await vi.waitFor(() => {
    const found = screen.container.querySelector<HTMLElement>(
      '[data-testid="linx-selection-bubble"]',
    );
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });

  const annotateButton = bubble.querySelector<HTMLButtonElement>('button[aria-label="Annotate"]');
  expect(annotateButton).not.toBeNull();
  expect(annotateButton!.textContent?.trim()).toBe("");
  expect(bubble.scrollWidth).toBeLessThanOrEqual(bubble.clientWidth + 1);
  host.remove();
});
