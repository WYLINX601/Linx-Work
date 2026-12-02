import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { useRightPanelStore, type RightPanelSurface } from "../../rightPanelStore";
import { useRightPanelActions } from "./useRightPanelActions";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-actions"),
};
const FILE_SURFACE: RightPanelSurface = {
  id: "file:notes/today.md",
  kind: "file",
  relativePath: "notes/today.md",
  revealLine: null,
  revealRequestId: 0,
};

const mocks = vi.hoisted(() => ({
  confirm: vi.fn<(message: string) => Promise<boolean>>(async () => true),
  hasBlockedDraft: vi.fn(() => false),
}));

vi.mock("../files/fileSaveSessions", () => ({
  hasBlockedFileDraft: () => mocks.hasBlockedDraft(),
  hasDiscardableBlockedFileDraft: () => false,
}));

vi.mock("../../localApi", () => {
  const api = {
    dialogs: {
      confirm: (message: string) => mocks.confirm(message),
    },
  };
  return {
    readLocalApi: () => api,
    ensureLocalApi: () => api,
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));

vi.mock("../../state/preview", () => ({
  previewEnvironment: { open: {} },
}));

function actionsFor(onReady: (actions: ReturnType<typeof useRightPanelActions>) => void) {
  function Harness() {
    const actions = useRightPanelActions({
      activeThreadRef: THREAD_REF,
      activeProject: { projectKey: scopedThreadKey(THREAD_REF) } as unknown as EnvironmentProject,
      activeRightPanelSurface: FILE_SURFACE,
      activePreviewState: { sessions: {}, activeTabId: null } as never,
      deviceState: { onboardingCompleted: true, hostStatus: "ready" } as never,
      deviceStateLoaded: true,
      pullRequestPanelTarget: null,
      threadPanelPresentation: "inline" as never,
      isServerThread: true,
      embedded: true,
      diffAvailable: true,
      browserAvailable: false,
      canOperatePreview: false,
      diffOpen: false,
      previewPanelOpen: false,
      rightPanelOpen: true,
      canMaximizeRightPanel: false,
      rightPanelMaximized: false,
      supportsPullRequests: false,
      pullRequestsSurfaceAvailable: false,
      gitCwd: null,
      activeProjectCwd: "/workspace",
      effectiveCwd: "/workspace",
      onDiffPanelOpen: undefined,
      closeRightPanelSurface: () => undefined,
    });
    onReady(actions);
    return null;
  }
  return Harness;
}

it("confirms a blocked draft before opening the files surface", async () => {
  mocks.hasBlockedDraft.mockReturnValue(true);
  let resolveConfirmation: (confirmed: boolean) => void = () => undefined;
  mocks.confirm.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        resolveConfirmation = resolve;
      }),
  );
  const open = vi.spyOn(useRightPanelStore.getState(), "open");
  open.mockClear();
  let actions: ReturnType<typeof useRightPanelActions> | null = null;
  const Harness = actionsFor((ready) => {
    actions = ready;
  });
  await using _screen = await render(<Harness />, { router: false });

  await act(async () => {
    actions?.addFilesSurfaceStable();
  });

  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  expect(open).not.toHaveBeenCalled();

  await act(async () => {
    resolveConfirmation(true);
  });
  expect(open).toHaveBeenCalledWith(THREAD_REF, "files");
  open.mockRestore();
});

it("confirms a blocked draft before opening the diff surface", async () => {
  mocks.hasBlockedDraft.mockReturnValue(true);
  mocks.confirm.mockImplementation(async () => false);
  const open = vi.spyOn(useRightPanelStore.getState(), "open");
  open.mockClear();
  let actions: ReturnType<typeof useRightPanelActions> | null = null;
  const Harness = actionsFor((ready) => {
    actions = ready;
  });
  await using _screen = await render(<Harness />, { router: false });

  await act(async () => {
    actions?.addDiffSurfaceStable();
  });

  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  // A declined prompt keeps the current surface; the diff must not open.
  expect(open).not.toHaveBeenCalled();
  open.mockRestore();
});

it("confirms a blocked draft before opening a chat attachment", async () => {
  mocks.hasBlockedDraft.mockReturnValue(true);
  mocks.confirm.mockClear();
  mocks.confirm.mockImplementation(async () => false);
  const openAttachment = vi.spyOn(useRightPanelStore.getState(), "openAttachment");
  openAttachment.mockClear();
  let actions: ReturnType<typeof useRightPanelActions> | null = null;
  const Harness = actionsFor((ready) => {
    actions = ready;
  });
  await using _screen = await render(<Harness />, { router: false });

  await act(async () => {
    actions?.openAttachmentSurfaceStable({ id: "attachment-1", name: "image.png" } as never);
  });

  // Opening an attachment replaces the file surface, so a blocked draft must ask first.
  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  expect(openAttachment).not.toHaveBeenCalled();

  mocks.confirm.mockImplementation(async () => true);
  await act(async () => {
    actions?.openAttachmentSurfaceStable({ id: "attachment-1", name: "image.png" } as never);
  });
  expect(openAttachment).toHaveBeenCalledTimes(1);
  openAttachment.mockRestore();
});

it("opens a surface without a prompt when no draft is blocked", async () => {
  mocks.hasBlockedDraft.mockReturnValue(false);
  mocks.confirm.mockClear();
  const open = vi.spyOn(useRightPanelStore.getState(), "open");
  open.mockClear();
  let actions: ReturnType<typeof useRightPanelActions> | null = null;
  const Harness = actionsFor((ready) => {
    actions = ready;
  });
  await using _screen = await render(<Harness />, { router: false });

  await act(async () => {
    actions?.addFilesSurfaceStable();
  });

  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledWith(THREAD_REF, "files");
  open.mockRestore();
});
