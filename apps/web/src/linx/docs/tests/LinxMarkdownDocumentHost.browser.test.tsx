import type { Editor } from "@tiptap/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import { LinxMarkdownDocumentHost } from "../LinxMarkdownDocumentHost";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-doc"));
const REVISION = "c".repeat(64);
const SIDECAR_PATH = ".linx/annotations/notes/today.md.json";
const SOURCE = "# Guide\n\nAlpha target text beta.\n";

const mocks = vi.hoisted(() => ({
  changeFileSaveSession: vi.fn(),
  useFileSaveSession: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  clearProjectFileQueryData: vi.fn(),
  getProjectFileQueryAtom: vi.fn(() => ({})),
  getServerConfirmedProjectFileQueryData: vi.fn(),
  executeAtomQuery: vi.fn(),
  runAtomCommand: vi.fn(),
  writes: [] as Array<{
    cwd: string;
    relativePath: string;
    contents: string;
    expectedSha256?: string | null;
  }>,
  reads: [] as string[],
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
  getProjectFileQueryAtom: mocks.getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: mocks.setProjectFileQueryData,
  useProjectEntriesQuery: () => ({
    data: { entries: [], truncated: false },
    error: null,
    isPending: false,
    refresh: () => undefined,
  }),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original()),
  executeAtomQuery: (...args: unknown[]) => mocks.executeAtomQuery(...args),
  runAtomCommand: (...args: unknown[]) => mocks.runAtomCommand(...args),
}));

vi.mock("~/state/session", async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
}));

vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    readFile: (input: { input: { relativePath: string } }) => ({ readFile: input }),
    writeFile: { writeFile: true },
  },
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
  importWorkspaceImage: vi.fn(),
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

function setup() {
  serveRevision(SOURCE, REVISION);
  mocks.executeAtomQuery.mockReset();
  mocks.executeAtomQuery.mockImplementation(
    async (_registry: unknown, atom: { readFile?: { input: { relativePath: string } } }) => {
      const relativePath = atom.readFile?.input.relativePath ?? "";
      mocks.reads.push(relativePath);
      return AsyncResult.success({
        relativePath,
        exists: false,
        contents: "",
        byteLength: 0,
        truncated: false,
      });
    },
  );
  mocks.runAtomCommand.mockReset();
  mocks.writes = [];
  mocks.reads = [];
  mocks.runAtomCommand.mockImplementation(
    async (
      _registry: unknown,
      _command: unknown,
      request: { input: (typeof mocks.writes)[number] },
    ) => {
      mocks.writes.push(request.input);
      return AsyncResult.success({ sha256: "d".repeat(64), byteLength: 1, mtimeMs: 0 });
    },
  );
}

function host(onEditorReady: (editor: Editor | null) => void) {
  return (
    <LinxMarkdownDocumentHost
      environmentId={ENVIRONMENT_ID}
      cwd="/repo"
      relativePath="notes/today.md"
      threadRef={THREAD_REF}
      contents={SOURCE}
      workspaceMutationId="revision-1"
      canWriteFiles={true}
      onPendingChange={vi.fn()}
      onEditorReady={onEditorReady}
    />
  );
}

it("loads the sidecar, creates an annotation and decorates the quote", async () => {
  setup();
  let editor: Editor | null = null;
  await using screen = await render(
    host((ready) => {
      editor = ready;
    }),
  );

  await expect.element(screen.getByText("No annotations yet.")).toBeVisible();
  expect(mocks.reads).toContain(SIDECAR_PATH);

  await vi.waitFor(() => expect(editor).not.toBeNull());
  const mountedEditor = (): Editor => {
    const value: Editor | null = editor;
    if (value === null) throw new Error("editor not ready");
    return value;
  };
  let from = -1;
  let to = -1;
  mountedEditor().state.doc.descendants((node, position) => {
    if (node.isText && node.text === "Alpha target text beta.") {
      from = position;
      to = position + node.text.length;
    }
  });
  expect(from).toBeGreaterThanOrEqual(0);
  await act(async () => {
    mountedEditor().commands.setTextSelection({ from, to });
  });

  const note = page.getByPlaceholder("Write a note about the selected text...");
  await expect.element(note).toBeVisible();
  await userEvent.type(note, "Please tighten this sentence.");
  await userEvent.click(screen.getByRole("button", { name: "Add annotation" }));

  await vi.waitFor(() => {
    const sidecarWrite = mocks.writes.find((write) => write.relativePath === SIDECAR_PATH);
    expect(sidecarWrite).toBeDefined();
    const parsed = JSON.parse(sidecarWrite!.contents) as {
      annotations: Array<{ body: string; exact: string }>;
    };
    expect(parsed.annotations[0]?.body).toBe("Please tighten this sentence.");
    expect(parsed.annotations[0]?.exact).toBe("Alpha target text beta.");
    expect(sidecarWrite!.expectedSha256).toBeNull();
  });
  expect(
    mocks.writes.some((write) => write.relativePath === ".linx/.gitignore"),
    "the first annotation did not ensure .linx/.gitignore",
  ).toBe(true);

  await expect.element(screen.getByText("Please tighten this sentence.")).toBeVisible();
  await vi.waitFor(() =>
    expect(
      document.querySelector("[data-linx-annotation-id]"),
      "the annotation quote was not decorated",
    ).not.toBeNull(),
  );
});
