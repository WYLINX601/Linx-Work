import type { Editor } from "@tiptap/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectWriteFileError,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import { LinxDocPreviewDispatch } from "../LinxDocPreviewDispatch";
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
  gitignore: null as string | null,
  ignoredFiles: [] as string[],
  sidecar: null as Record<string, unknown> | null,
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
  getProjectFileConflictReadAtom: mocks.getProjectFileQueryAtom,
  getProjectFileContents: () => undefined,
  getProjectFileQueryAtom: mocks.getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  useServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: mocks.setProjectFileQueryData,
  submitConfirmedProjectFileQueryData: vi.fn(),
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
    listIgnoredFiles: (input: { input: { query?: string } }) => ({ listIgnoredFiles: input }),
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

function setup(
  options: {
    readonly gitignore?: string | null;
    readonly ignoredFiles?: string[];
    readonly sidecar?: Record<string, unknown> | null;
    readonly contents?: string;
  } = {},
) {
  const contents = options.contents ?? SOURCE;
  serveRevision(contents, REVISION);
  mocks.gitignore = options.gitignore ?? null;
  mocks.ignoredFiles = options.ignoredFiles ?? [];
  mocks.sidecar = options.sidecar ?? null;
  mocks.executeAtomQuery.mockReset();
  mocks.executeAtomQuery.mockImplementation(
    async (
      _registry: unknown,
      atom: {
        readFile?: { input: { relativePath: string } };
        listIgnoredFiles?: { input: { query?: string } };
      },
    ) => {
      const readFile = atom.readFile;
      if (readFile !== undefined) {
        const relativePath = readFile.input.relativePath ?? "";
        mocks.reads.push(relativePath);
        if (relativePath === ".gitignore" && mocks.gitignore !== null) {
          return AsyncResult.success({
            relativePath,
            exists: true,
            contents: mocks.gitignore,
            byteLength: mocks.gitignore.length,
            truncated: false,
          });
        }
        if (relativePath === SIDECAR_PATH && mocks.sidecar !== null) {
          const serialized = JSON.stringify(mocks.sidecar);
          return AsyncResult.success({
            relativePath,
            exists: true,
            contents: serialized,
            byteLength: serialized.length,
            truncated: false,
            sha256: "e".repeat(64),
          });
        }
        return AsyncResult.success({
          relativePath,
          exists: false,
          contents: "",
          byteLength: 0,
          truncated: false,
        });
      }
      if (atom.listIgnoredFiles !== undefined) {
        return AsyncResult.success({
          files: mocks.ignoredFiles.map((path) => ({ path, byteLength: 1 })),
          truncated: false,
        });
      }
      return AsyncResult.success({
        relativePath: "",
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

function host(onEditorReady: (editor: Editor | null) => void, contents = SOURCE) {
  return (
    <LinxMarkdownDocumentHost
      environmentId={ENVIRONMENT_ID}
      cwd="/repo"
      relativePath="notes/today.md"
      threadRef={THREAD_REF}
      contents={contents}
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

  // The drawer starts closed, so its empty-state copy is not in the tree yet.
  expect(screen.container.querySelector("[data-linx-drawer-mode]")).toBeNull();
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

  // A selection with the drawer closed offers the in-place quick note, not the drawer.
  await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
  const note = page.getByPlaceholder("Write a note about the selected text...");
  await expect.element(note).toBeVisible();
  await userEvent.type(note, "Please tighten this sentence.");
  await userEvent.click(screen.getByRole("button", { name: "Save annotation" }));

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

  await vi.waitFor(() =>
    expect(
      document.querySelector("[data-linx-annotation-id]"),
      "the annotation quote was not decorated",
    ).not.toBeNull(),
  );
});

it("probes the ignore state even though the closed drawer no longer shows it", async () => {
  setup({ gitignore: ".linx/\n" });
  await using _screen = await render(host(() => undefined));

  await vi.waitFor(() => expect(mocks.reads).toContain(SIDECAR_PATH));
  // The ignore probe still runs so a first write lands with its .linx/.gitignore in place.
  await vi.waitFor(() =>
    expect(mocks.executeAtomQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ label: "linx.annotations.ignoreProbe" }),
    ),
  );
});

it("keeps all annotation recovery actions available after a failed copy and lets the user retry", async () => {
  setup({
    sidecar: {
      version: 1,
      documentPath: "notes/today.md",
      annotations: [
        {
          id: "annotation",
          body: "Existing note",
          headingPath: ["Guide"],
          approxCharOffset: SOURCE.indexOf("target"),
          exact: "target",
          prefix: "Alpha ",
          suffix: " text beta.",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  });
  mocks.runAtomCommand
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new ProjectWriteFileError({
            cwd: "/repo",
            failure: "revision_conflict",
            relativePath: SIDECAR_PATH,
            expectedSha256: "e".repeat(64),
            actualSha256: "f".repeat(64),
          }),
        ),
      ),
    )
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))));
  await using screen = await render(host(() => undefined));
  // A conflict's recovery card lives in the drawer, so open it first.
  await userEvent.click(screen.getByRole("button", { name: /^Annotations:/ }));
  await userEvent.click(screen.getByRole("button", { name: "Delete annotation" }));
  await expect.element(screen.getByText("Annotations changed on disk")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Save copy" }));
  await expect.element(screen.getByText("The annotation file could not be saved.")).toBeVisible();
  for (const name of ["Reload from disk", "Keep local", "Save copy"]) {
    await expect.element(screen.getByRole("button", { name })).toBeEnabled();
  }

  await userEvent.click(screen.getByRole("button", { name: "Save copy" }));
  await vi.waitFor(() => expect(mocks.writes).toHaveLength(1));
  expect(mocks.writes[0]?.relativePath).toMatch(/\.copy-\d+\.json$/u);
  expect(mocks.writes[0]?.expectedSha256).toBeNull();
  await expect
    .element(screen.getByText("The annotation file could not be saved."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Annotations changed on disk")).toBeVisible();
});

it("decorates the duplicate quote the heading path anchors to", async () => {
  const duplicated = "# First\n\nshared quote text\n\n# Second\n\nshared quote text\n";
  const secondStart = duplicated.lastIndexOf("shared quote text");
  setup({
    contents: duplicated,
    sidecar: {
      version: 1,
      documentPath: "notes/today.md",
      annotations: [
        {
          id: "annotation-second",
          body: "Second note",
          headingPath: ["Second"],
          approxCharOffset: secondStart,
          exact: "shared quote text",
          prefix: "# Second\n\n",
          suffix: "\n",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    },
  });
  let editor: Editor | null = null;
  await using _screen = await render(
    host((ready) => {
      editor = ready;
    }, duplicated),
  );

  await vi.waitFor(() => expect(editor).not.toBeNull());
  await vi.waitFor(() => {
    const paragraphs = [...document.querySelectorAll(".ProseMirror p")].filter(
      (paragraph) => paragraph.textContent === "shared quote text",
    );
    expect(paragraphs).toHaveLength(2);
    expect(
      paragraphs[1]?.querySelector("[data-linx-annotation-id='annotation-second']"),
    ).not.toBeNull();
    expect(paragraphs[0]?.querySelector("[data-linx-annotation-id]")).toBeNull();
  });
});

it("opens the target of a wiki link through the host's open-file callback", async () => {
  const linked = "# Guide\n\nSee [[target]].\n";
  setup({ contents: linked });
  const onOpenFile = vi.fn();
  await using screen = await render(
    <LinxDocPreviewDispatch
      environmentId={ENVIRONMENT_ID}
      cwd="/repo"
      relativePath="notes/today.md"
      threadRef={THREAD_REF}
      contents={linked}
      workspaceMutationId="revision-1"
      canWriteFiles={true}
      onPendingChange={vi.fn()}
      onOpenFile={onOpenFile}
    />,
  );

  await vi.waitFor(
    () => expect(document.querySelector("[data-linx-wikilink='target']")).not.toBeNull(),
    { timeout: 5_000 },
  );
  await userEvent.click(screen.getByText("target"));

  await vi.waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("target.md", undefined));
});

it("opens the drawer from a highlight click and closes it on the drawer button", async () => {
  setup({
    sidecar: {
      version: 1,
      documentPath: "notes/today.md",
      annotations: [
        {
          id: "annotation-one",
          body: "Existing note",
          headingPath: [],
          approxCharOffset: SOURCE.indexOf("Alpha"),
          exact: "Alpha",
          prefix: "",
          suffix: "",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
  });
  await using screen = await render(host(() => undefined));

  // The drawer starts closed: its content is not in the tree until something asks for it.
  await vi.waitFor(() => expect(document.querySelector("[data-linx-drawer-mode]")).toBeNull());

  // The provider mounts asynchronously, so the decoration can arrive after the drawer check.
  await vi.waitFor(() =>
    expect(
      document.querySelector("[data-linx-annotation-id]"),
      "the stored quote was never decorated",
    ).not.toBeNull(),
  );
  const highlight = document.querySelector<HTMLElement>("[data-linx-annotation-id]")!;
  await userEvent.click(highlight);

  await vi.waitFor(() => expect(document.querySelector("[data-linx-drawer-mode]")).not.toBeNull());
  expect(screen.container.textContent).toContain("Existing note");

  await userEvent.click(screen.getByRole("button", { name: "Close annotations" }));
  await vi.waitFor(() => expect(document.querySelector("[data-linx-drawer-mode]")).toBeNull());
});
