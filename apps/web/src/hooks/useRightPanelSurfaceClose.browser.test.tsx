import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useRightPanelSurfaceClose } from "./useRightPanelSurfaceClose";

const fixture = vi.hoisted(() => ({
  confirm: (_labels: readonly string[]): Promise<boolean> => Promise.resolve(false),
  confirmFileClose: (_message: string): Promise<boolean> => Promise.resolve(true),
  allowed: new Set<string>(),
  sessions: new Map<string, string>(),
  failClose: false,
  previewSessions: {} as Record<string, unknown>,
  shells: new Map<string, unknown>(),
}));
const fileSave = vi.hoisted(() => ({
  pending: new Set<string>(),
  blocked: new Set<string>(),
  discardable: new Set<string>(),
  outcomes: new Map<string, "saved" | "paused" | "unavailable">(),
  targets: [] as Array<{ readonly cwd: string; readonly relativePath: string }>,
  conflicts: new Map<
    string,
    {
      baseContents: string;
      expectedSha256: string | null;
      actualSha256: string | null;
      localContents: string;
    }
  >(),
  flushed: [] as string[],
  prompts: [] as string[],
}));
vi.mock("../lib/terminalCloseConfirm", () => ({
  confirmTerminalClose: (labels: readonly string[]) => fixture.confirm(labels),
}));
vi.mock("../components/ChatView.logic", () => ({
  agentControlledBrowserCloseConfirmation: () => null,
}));
vi.mock("../previewStateStore", () => ({
  readThreadPreviewState: () => ({ sessions: fixture.previewSessions, desktopByTabId: {} }),
  useThreadPreviewState: () => ({ sessions: fixture.previewSessions, desktopByTabId: {} }),
  setActivePreviewTab: () => {},
  beginPreviewSessionClose: () => {},
  cancelPreviewSessionClose: () => {},
}));
vi.mock("../browser/previewRuntime", () => ({ rendersServerTabNatively: () => false }));
vi.mock("../state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { primaryEnvironmentIdAtom: Atom.make(null) };
});
vi.mock("../state/session", () => ({
  useEnvironmentScope: (id: string) => fixture.allowed.has(id),
  readEnvironmentScope: (id: string) => fixture.allowed.has(id),
}));
vi.mock("../state/entities", () => ({
  useThreadWorkspace: () => null,
  useProject: () => null,
  readThreadShell: (ref: ScopedThreadRef) => fixture.shells.get(ref.threadId) ?? null,
  waitForThreadShellRemoval: async () => true,
}));
vi.mock("../state/terminalSessions", () => ({ useKnownTerminalSessions: () => null }));
vi.mock("../composerDraftStore", async () => {
  const Schema = await import("effect/Schema");
  return {
    useComposerDraftStore: () => null,
    DraftId: Schema.String.pipe(Schema.brand("DraftId")),
  };
});
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (_command: unknown, label: string) =>
    async (request: {
      environmentId: string;
      input: { threadId: string; terminalId: string; data?: string };
    }) => {
      const key = `${request.environmentId}/${request.input.threadId}/${request.input.terminalId}`;
      if (label === "terminal close" && fixture.failClose) return { _tag: "Failure" };
      if (label === "terminal close" || label === "terminal write") fixture.sessions.delete(key);
      return { _tag: "Success" };
    },
}));
// The commands are replaced above; importing their runtime would connect a client.
vi.mock("../state/terminal", () => ({ terminalEnvironment: { open: {}, close: {}, write: {} } }));
vi.mock("../state/preview", () => ({ previewEnvironment: { close: {} } }));
vi.mock("../state/threads", () => ({ threadEnvironment: { delete: {} } }));
vi.mock("../state/shell", () => ({ environmentShell: { stateValueAtom: () => null } }));
vi.mock("../components/files/fileSaveSessions", () => ({
  flush: async (target: { readonly cwd: string; readonly relativePath: string }) => {
    fileSave.flushed.push(target.relativePath);
    fileSave.targets.push({ cwd: target.cwd, relativePath: target.relativePath });
    fileSave.pending.delete(target.relativePath);
    const outcome = fileSave.outcomes.get(target.relativePath) ?? "saved";
    if (outcome === "paused") {
      fileSave.conflicts.set(target.relativePath, {
        baseContents: "base",
        expectedSha256: "sha-base",
        actualSha256: "sha-disk",
        localContents: "local",
      });
    }
    return outcome;
  },
  getFileSaveConflict: (target: { readonly relativePath: string }) =>
    fileSave.conflicts.get(target.relativePath) ?? null,
  hasPendingOrConflict: (target: { readonly relativePath: string }) =>
    fileSave.pending.has(target.relativePath) || fileSave.conflicts.has(target.relativePath),
  hasBlockedFileDraft: (target: { readonly relativePath: string }) =>
    fileSave.blocked.has(target.relativePath),
  hasDiscardableBlockedFileDraft: (target: { readonly relativePath: string }) =>
    fileSave.discardable.has(target.relativePath),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    dialogs: {
      confirm: (message: string) => {
        fileSave.prompts.push(message);
        return fixture.confirmFileClose(message);
      },
    },
  }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  isAtomCommandInterrupted: () => false,
}));

function setup(mode: "single" | "all") {
  fixture.allowed = new Set(["environment-a", "environment-b"]);
  fixture.sessions = new Map();
  fixture.failClose = false;
  fixture.confirmFileClose = async () => true;
  fileSave.pending.clear();
  fileSave.blocked.clear();
  fileSave.discardable.clear();
  fileSave.outcomes.clear();
  fileSave.targets = [];
  fileSave.conflicts.clear();
  fileSave.flushed = [];
  fileSave.prompts = [];
  useRightPanelStore.setState({ byThreadKey: {} });
  useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
  const original: ScopedThreadRef = {
    environmentId: EnvironmentId.make("environment-a"),
    threadId: ThreadId.make("thread-a"),
  };
  const other: ScopedThreadRef = {
    environmentId: EnvironmentId.make("environment-b"),
    threadId: ThreadId.make("thread-b"),
  };
  for (const ref of [original, other]) {
    fixture.sessions.set(`${ref.environmentId}/${ref.threadId}/term-1`, "history to preserve");
    useRightPanelStore.getState().openTerminal(ref, "term-1");
  }
  const surface = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, original)
    .surfaces[0]!;
  let resolve!: (confirmed: boolean) => void;
  const confirmation = new Promise<boolean>((done) => {
    resolve = done;
  });
  fixture.confirm = () => confirmation;
  function Harness({ threadRef }: { threadRef: ScopedThreadRef }) {
    const { closeSurface, closeAllSurfaces } = useRightPanelSurfaceClose({
      threadRef,
      cwd: "/workspace",
      terminalLabelsById: new Map(),
    });
    return (
      <button onClick={() => (mode === "all" ? closeAllSurfaces() : closeSurface(surface))}>
        Close original terminal
      </button>
    );
  }
  return { original, other, Harness, resolve };
}

it.each([
  { mode: "single", failClose: false },
  { mode: "all", failClose: false },
] as const)(
  "keeps a pending $mode close on its original environment and thread, fallback=$failClose",
  async ({ mode, failClose }) => {
    const { original, other, Harness, resolve } = setup(mode);
    fixture.failClose = failClose;
    await using screen = await render(<Harness threadRef={original} />);
    await screen.getByRole("button").click();
    expect(fixture.sessions.size).toBe(2);
    await screen.rerender(<Harness threadRef={other} />);
    await act(async () => {
      resolve(true);
    });
    expect([...fixture.sessions]).toEqual([
      ["environment-b/thread-b/term-1", "history to preserve"],
    ]);
    const panels = useRightPanelStore.getState().byThreadKey;
    expect(selectThreadRightPanelState(panels, original).surfaces).toEqual([]);
    expect(selectThreadRightPanelState(panels, other).surfaces).toHaveLength(1);
  },
);

it.each([
  { mode: "single", outcome: "cancel" },
  { mode: "single", outcome: "revoked" },
  { mode: "all", outcome: "cancel" },
  { mode: "all", outcome: "revoked" },
] as const)(
  "leaves both sessions intact when $mode confirmation is $outcome",
  async ({ mode, outcome }) => {
    const { original, other, Harness, resolve } = setup(mode);
    await using screen = await render(<Harness threadRef={original} />);
    await screen.getByRole("button").click();
    expect(fixture.sessions.size).toBe(2);
    await screen.rerender(<Harness threadRef={other} />);
    if (outcome === "revoked") fixture.allowed.delete(original.environmentId);
    await act(async () => {
      resolve(outcome !== "cancel");
    });
    expect(fixture.sessions.size).toBe(2);
    expect(
      useRightPanelStore.getState().byThreadKey[scopedThreadKey(other)]?.surfaces,
    ).toHaveLength(1);
  },
);

function fileHarness(threadRef: ScopedThreadRef, cwd = "/workspace") {
  function Harness() {
    const { closeSurface } = useRightPanelSurfaceClose({
      threadRef,
      cwd,
      terminalLabelsById: new Map(),
    });
    const close = () => {
      const surface = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      ).surfaces[0];
      if (surface !== undefined) closeSurface(surface);
    };
    return (
      <button type="button" onClick={close}>
        Close file
      </button>
    );
  }
  return Harness;
}

function openFileTab(relativePath: string) {
  const ref: ScopedThreadRef = {
    environmentId: EnvironmentId.make("environment-a"),
    threadId: ThreadId.make("thread-a"),
  };
  useRightPanelStore.setState({ byThreadKey: {} });
  useRightPanelStore.getState().openFile(ref, relativePath);
  return ref;
}

it("flushes a pending file session before closing its tab", async () => {
  setup("single");
  fileSave.pending.add("notes/today.md");
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.flushed).toEqual(["notes/today.md"]));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toHaveLength(0),
  );
});

it("keeps a conflicted file tab open when the close confirmation is declined", async () => {
  setup("single");
  fileSave.conflicts.set("notes/today.md", {
    baseContents: "base",
    expectedSha256: "sha-base",
    actualSha256: "sha-disk",
    localContents: "local",
  });
  fixture.confirmFileClose = async () => false;
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.prompts).toHaveLength(1));
  expect(fileSave.flushed).toEqual([]);
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
  ).toHaveLength(1);
});

it("closes a conflicted file tab after the user confirms", async () => {
  setup("single");
  fileSave.conflicts.set("notes/today.md", {
    baseContents: "base",
    expectedSha256: "sha-base",
    actualSha256: "sha-disk",
    localContents: "local",
  });
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.prompts).toHaveLength(1));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toHaveLength(0),
  );
});

it("flushes the file session under the thread's worktree root", async () => {
  setup("single");
  fileSave.pending.add("notes/today.md");
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef, "/workspace/.worktrees/feature");
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() =>
    expect(fileSave.targets).toEqual([
      { cwd: "/workspace/.worktrees/feature", relativePath: "notes/today.md" },
    ]),
  );
});

it("keeps the tab open when the release flush reveals a conflict", async () => {
  setup("single");
  fileSave.pending.add("notes/today.md");
  fileSave.outcomes.set("notes/today.md", "paused");
  fixture.confirmFileClose = async () => false;
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.prompts).toHaveLength(1));
  expect(fileSave.flushed).toEqual(["notes/today.md"]);
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
  ).toHaveLength(1);
});

it("keeps the tab open when the connection makes the save unavailable", async () => {
  setup("single");
  fileSave.pending.add("notes/today.md");
  fileSave.outcomes.set("notes/today.md", "unavailable");
  fixture.confirmFileClose = async () => false;
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.prompts).toHaveLength(1));
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
  ).toHaveLength(1);
});

it("says an oversized canvas draft is discarded when closing its tab", async () => {
  setup("single");
  fileSave.blocked.add("notes/flow.excalidraw");
  fileSave.discardable.add("notes/flow.excalidraw");
  fixture.confirmFileClose = async () => false;
  const threadRef = openFileTab("notes/flow.excalidraw");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.prompts).toHaveLength(1));
  expect(fileSave.prompts[0]).toContain("will be discarded");
  expect(fileSave.prompts[0]).not.toContain("kept until you reopen");
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
  ).toHaveLength(1);
});

it("asks before closing a tab whose protected block blocks its draft", async () => {
  setup("single");
  fileSave.blocked.add("notes/today.md");
  fixture.confirmFileClose = async () => false;
  const threadRef = openFileTab("notes/today.md");
  const Harness = fileHarness(threadRef);
  await using screen = await render(<Harness />);

  await screen.getByRole("button").click();

  await vi.waitFor(() => expect(fileSave.prompts).toHaveLength(1));
  expect(fileSave.flushed).toEqual([]);
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
  ).toHaveLength(1);
});
