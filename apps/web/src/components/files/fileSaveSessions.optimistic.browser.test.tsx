import { EnvironmentId, type AuthSessionState } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand } = vi.hoisted(() => ({ runAtomCommand: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  const reactivity = await import("effect/reactivity");
  const signedOut = reactivity.Atom.make(reactivity.AsyncResult.initial<AuthSessionState>());
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => signedOut },
    readEnvironmentScope: () => true,
  };
});

import { fakeTimers, render } from "../../../test/render";
import {
  changeFileSaveSession,
  useFileSaveSession,
  type FilePendingListener,
  type FileSaveTarget,
} from "./fileSaveSessions";
import { getUnsavedProjectFileQueryData, setProjectFileQueryData } from "./projectFilesQueryState";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("file-save-optimistic"),
  cwd: "/workspace",
  relativePath: "diagrams/flow.excalidraw",
};
const draft = JSON.stringify({ type: "excalidraw", version: 2, elements: [] });

function Surface({ onPendingChange }: { readonly onPendingChange: FilePendingListener }) {
  useFileSaveSession(target, onPendingChange);
  return <div>canvas</div>;
}

describe("file save sessions against the optimistic cache", () => {
  it("clears pending after a confirmed write because the draft is in the optimistic cache", async () => {
    runAtomCommand.mockReset().mockResolvedValue(AsyncResult.success({ sha256: "sha-1" }));
    const onPendingChange = vi.fn<FilePendingListener>();
    await using screen = await render(<Surface onPendingChange={onPendingChange} />, {
      router: false,
    });
    using _timers = fakeTimers();

    // What the canvas surface does on every semantic scene change.
    setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, draft);
    changeFileSaveSession(target, draft);
    await vi.advanceTimersByTimeAsync(500);

    expect(runAtomCommand).toHaveBeenCalledOnce();
    expect(onPendingChange).toHaveBeenLastCalledWith(target.relativePath, false);
    expect(
      getUnsavedProjectFileQueryData(target.environmentId, target.cwd, target.relativePath),
    ).toBeNull();
    await screen.unmount();
  });

  it("keeps the draft in the optimistic cache after a failed write and flushes it on remount", async () => {
    runAtomCommand
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
      .mockResolvedValue(AsyncResult.success({ sha256: "sha-2" }));
    const onPendingChange = vi.fn<FilePendingListener>();
    await using screen = await render(<Surface onPendingChange={onPendingChange} />, {
      router: false,
    });
    using _timers = fakeTimers();

    setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, draft);
    changeFileSaveSession(target, draft);
    await vi.advanceTimersByTimeAsync(500);

    // The failed write left the optimistic draft in place for recovery.
    expect(onPendingChange).toHaveBeenLastCalledWith(target.relativePath, true);
    expect(
      getUnsavedProjectFileQueryData(target.environmentId, target.cwd, target.relativePath)
        ?.contents,
    ).toBe(draft);

    // Closing and reopening the tab retries the retained draft and confirms it.
    await screen.rerender(<div>closed</div>);
    await vi.runAllTimersAsync();
    await screen.rerender(<Surface onPendingChange={onPendingChange} />);
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(onPendingChange).toHaveBeenLastCalledWith(target.relativePath, false);
    expect(
      getUnsavedProjectFileQueryData(target.environmentId, target.cwd, target.relativePath),
    ).toBeNull();
    await screen.unmount();
  });
});
