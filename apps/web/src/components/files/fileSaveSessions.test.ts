import { EnvironmentId } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import type { FileSaveWriteResult } from "./fileSaveSessions";

import {
  createFileSaveSessions,
  type FileSaveSessionDeps,
  type FileSaveTarget,
} from "./fileSaveSessions";

const target: FileSaveTarget = {
  environmentId: EnvironmentId.make("file-save-sessions"),
  cwd: "/workspace",
  relativePath: "file.txt",
};

function setup() {
  vi.useFakeTimers();
  const state = {
    writable: true,
    unsaved: null as string | null,
    onWritable: [] as Array<() => void>,
    server: { contents: "base", sha256: "sha-base", exists: true } as {
      contents: string;
      sha256: string | null;
      exists: boolean;
    } | null,
    conflict: null as { expectedSha256: string | null; actualSha256: string | null } | null,
  };
  const persist = vi.fn<FileSaveSessionDeps["persist"]>(async () =>
    AsyncResult.success({ sha256: "sha-1" }),
  );
  const confirm = vi.fn<FileSaveSessionDeps["confirm"]>(() => true);
  const discardUnsaved = vi.fn();
  const saveCopy = vi.fn<FileSaveSessionDeps["saveCopy"]>(async () => AsyncResult.success({}));
  const onPendingChange = vi.fn();
  const dismissFailure = vi.fn();
  const reportFailure = vi.fn<FileSaveSessionDeps["reportFailure"]>(() => dismissFailure);
  const sessions = createFileSaveSessions({
    debounceMs: 500,
    canPersist: () => state.writable,
    subscribeWritable: (_target, onWritable) => {
      state.onWritable.push(onWritable);
      return () => {
        state.onWritable = state.onWritable.filter((listener) => listener !== onWritable);
      };
    },
    persist,
    confirm,
    reportFailure,
    readUnsaved: () => state.unsaved,
    readServerRevision: () => state.server,
    discardUnsaved,
    isRevisionConflict: (result) =>
      result._tag === "Failure" && state.conflict !== null ? state.conflict : null,
    saveCopy,
  });
  const writes = () =>
    persist.mock.calls.map(([written, contents, expectedSha256]) =>
      expectedSha256 === undefined ? [written, contents] : [written, contents, expectedSha256],
    );
  return {
    state,
    sessions,
    persist,
    confirm,
    discardUnsaved,
    saveCopy,
    reportFailure,
    dismissFailure,
    onPendingChange,
    writes,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

describe("file save sessions", () => {
  it("debounces edits and clears the pending marker once confirmed", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    h.sessions.change(target, "ab");
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "ab"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("flushes on the last release and drops edits from retired editors", async () => {
    using h = setup();
    const releaseFirst = h.sessions.acquire(target, h.onPendingChange);
    const releaseSecond = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "pending edit");
    releaseFirst();
    expect(h.persist).not.toHaveBeenCalled();
    releaseSecond();
    h.sessions.change(target, "stale editor contents");
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("gives a replaced file a fresh session and flushes the old one", async () => {
    using h = setup();
    const other = { ...target, relativePath: "other.txt" };
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "old file edit");
    release();
    h.sessions.acquire(other, h.onPendingChange);
    h.sessions.change(target, "stale editor contents");
    h.sessions.change(other, "new file edit");
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([
      [target, "old file edit"],
      [other, "new file edit"],
    ]);
  });

  it("resumes an unsaved draft when a session is created", async () => {
    using h = setup();
    h.state.unsaved = "pending draft";
    h.sessions.acquire(target, h.onPendingChange);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending draft"]]);
  });

  it("does not queue a draft that a retired session is still writing", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success({ sha256: "sha-1" }));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "draft");
    h.state.unsaved = "draft";
    release();
    // A StrictMode ref replay reacquires while the flush is in flight.
    h.sessions.acquire(target, h.onPendingChange);
    finishWrite();
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "draft"]]);
  });

  it("writes a rejoining surface's edit last, over the released session's queued draft", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success({ sha256: "sha-1" }));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "Y");
    release();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "Z");
    await vi.advanceTimersByTimeAsync(500);
    finishWrite();
    await vi.runAllTimersAsync();
    expect(h.writes().at(-1)).toEqual([target, "Z"]);
  });

  it("shows one failure at a time and reports again once it is dismissed", async () => {
    using h = setup();
    const failure = AsyncResult.failure<FileSaveWriteResult, unknown>(Cause.fail("permission denied"));
    h.persist
      .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(failure);
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "a");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledOnce();
    h.sessions.change(target, "ab");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledOnce();

    const [, , dismiss] = h.reportFailure.mock.calls[0]!;
    dismiss();
    h.sessions.change(target, "abc");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.reportFailure).toHaveBeenCalledTimes(2);
    expect(h.reportFailure).toHaveBeenLastCalledWith(target, failure, expect.any(Function));
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);
  });

  it("tells a surface joining a session with an unsaved edit that the file is pending", () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "edit");
    const joiningListener = vi.fn();
    h.sessions.acquire(target, joiningListener);
    expect(joiningListener).toHaveBeenCalledWith("file.txt", true);
  });

  it("lets go of a released session that cannot write and recovers its draft later", async () => {
    using h = setup();
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = false;
    h.sessions.change(target, "draft");
    h.state.unsaved = "draft";
    release();
    expect(h.state.onWritable).toEqual([]);
    h.sessions.change(target, "retired editor contents");
    h.state.writable = true;
    h.sessions.acquire(target, h.onPendingChange);
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([[target, "draft"]]);
  });

  it("recovers a draft that a retired session gave up on when write access dropped", async () => {
    using h = setup();
    let finishWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success({ sha256: "sha-1" }));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "X");
    await vi.advanceTimersByTimeAsync(500);
    h.sessions.change(target, "Y");
    release();
    h.state.writable = false;
    finishWrite();
    await vi.runAllTimersAsync();
    h.state.unsaved = "Y";
    h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([
      [target, "X"],
      [target, "Y"],
    ]);
  });

  it("stops notifying a surface's listener once it releases a shared session", async () => {
    using h = setup();
    const retiredListener = vi.fn();
    const release = h.sessions.acquire(target, retiredListener);
    h.sessions.acquire(target, h.onPendingChange);
    release();
    h.sessions.change(target, "edit");
    await vi.runAllTimersAsync();
    expect(retiredListener).not.toHaveBeenCalled();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("requeues a draft whose retired flush failed on the live session", async () => {
    using h = setup();
    let failWrite = () => {};
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          failWrite = () => resolve(AsyncResult.failure(Cause.fail("offline")));
        }),
    );
    const release = h.sessions.acquire(target, h.onPendingChange);
    h.sessions.change(target, "draft");
    h.state.unsaved = "draft";
    release();
    h.sessions.acquire(target, h.onPendingChange);
    failWrite();
    await vi.runAllTimersAsync();
    expect(h.writes()).toEqual([
      [target, "draft"],
      [target, "draft"],
    ]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });

  it("keeps edits pending while unwritable and resumes them when access returns", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange);
    h.state.writable = false;
    h.sessions.change(target, "pending edit");
    h.state.unsaved = "pending edit";
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", true);

    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "pending edit"]]);
    expect(h.onPendingChange).toHaveBeenLastCalledWith("file.txt", false);
  });
  it("skips recovery while unwritable and stops watching access after release", async () => {
    using h = setup();
    h.state.writable = false;
    h.state.unsaved = "pending draft";
    const release = h.sessions.acquire(target, h.onPendingChange);
    expect(h.onPendingChange).not.toHaveBeenCalled();
    release();
    expect(h.state.onWritable).toEqual([]);
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it("keeps the baseline revision while a blocked draft waits for a reopen", async () => {
    using h = setup();
    h.sessions.setBlockedDraft(target, "blocked raw draft");
    const release = h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    release();
    await vi.runAllTimersAsync();

    // The file changed on disk while the tab was closed. A retired session would
    // recreate its baseline from the new revision and silently overwrite it.
    h.state.server = { contents: "external", sha256: "sha-disk", exists: true };
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "repaired draft");
    await vi.advanceTimersByTimeAsync(500);

    expect(h.writes()).toEqual([[target, "repaired draft", "sha-base"]]);
  });

  it("anchors required saves on the server-confirmed revision", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "edited");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "edited", "sha-base"]]);
  });

  it("refuses to save a required file until the server provides a digest", async () => {
    using h = setup();
    h.state.server = { contents: "base", sha256: null, exists: true };
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "edited");
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);
  });

  it("honours a per-session debounce override", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange, { debounceMs: 1500 });
    h.sessions.change(target, "canvas");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.persist).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.writes()).toEqual([[target, "canvas"]]);
  });

  it("pauses on a revision conflict and ignores reconnects until resolved", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);

    h.state.unsaved = "local edit";
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.runAllTimersAsync();
    expect(h.persist).toHaveBeenCalledOnce();
  });

  it("keeps the local contents by rewriting over the observed disk revision", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("conflict"))))
      .mockResolvedValue(AsyncResult.success({ sha256: "sha-mine" }));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    await expect(h.sessions.resolveConflict(target, "keep_local")).resolves.toBe(true);
    expect(h.writes().at(-1)).toEqual([target, "local edit", "sha-disk"]);
    expect(h.sessions.hasPendingOrConflict(target)).toBe(false);
  });

  it("keeps the conflict open when keep_local cannot reach the disk", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    h.state.writable = false;
    await expect(h.sessions.resolveConflict(target, "keep_local")).resolves.toBe(false);
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);
    expect(h.sessions.getConflict(target)).toMatchObject({ actualSha256: "sha-disk" });
    expect(h.state.unsaved).toBeNull();
  });

  it("keeps the conflict open when keep_local is paused by another disk revision", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    await expect(h.sessions.resolveConflict(target, "keep_local")).resolves.toBe(false);
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);
    expect(h.sessions.getConflict(target)).not.toBeNull();
  });

  it("keeps the conflict visible until keep_local is confirmed", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    const seen: Array<unknown> = [];
    h.sessions.subscribeConflict(target, (conflict) => seen.push(conflict));
    let finishWrite!: (result: Awaited<ReturnType<FileSaveSessionDeps["persist"]>>) => void;
    h.persist.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = resolve;
        }),
    );

    const resolving = h.sessions.resolveConflict(target, "keep_local");
    await vi.advanceTimersByTimeAsync(0);

    // The dialog may not close while the replacement write is still in flight.
    expect(seen.at(-1)).not.toBeNull();
    expect(seen).not.toContain(null);

    finishWrite(AsyncResult.success({ sha256: "sha-mine" }));
    await expect(resolving).resolves.toBe(true);
    expect(seen.at(-1)).toBeNull();
  });

  it("adopts the disk revision on reload and drops the local draft", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    h.state.server = { contents: "disk edit", sha256: "sha-disk-2", exists: true };
    await expect(h.sessions.resolveConflict(target, "reload_disk")).resolves.toBe(true);
    expect(h.discardUnsaved).toHaveBeenCalledWith(target);
    expect(h.sessions.hasPendingOrConflict(target)).toBe(false);

    h.sessions.change(target, "next edit");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes().at(-1)).toEqual([target, "next edit", "sha-disk-2"]);
  });

  it("copies the latest draft queued behind a conflicted write", async () => {
    using h = setup();
    const write = Promise.withResolvers<Awaited<ReturnType<FileSaveSessionDeps["persist"]>>>();
    h.persist.mockReturnValueOnce(write.promise);
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "v1");
    const flushed = h.sessions.flush(target);
    expect(h.writes()).toEqual([[target, "v1", "sha-base"]]);
    h.sessions.change(target, "v2");
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    write.resolve(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    await expect(flushed).resolves.toBe("paused");

    expect(h.sessions.getConflict(target)?.localContents).toBe("v2");
    await expect(h.sessions.resolveConflict(target, "save_copy", "copy.txt")).resolves.toBe(true);
    expect(h.saveCopy).toHaveBeenCalledWith(target, "copy.txt", "v2");
  });

  it("writes a conflicted draft to a create-only copy", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    await expect(
      h.sessions.resolveConflict(target, "save_copy", "file (conflict).txt"),
    ).resolves.toBe(true);
    expect(h.saveCopy).toHaveBeenCalledWith(target, "file (conflict).txt", "local edit");
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);
  });

  it("adopts an external clean revision but never overwrites a dirty draft", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.syncExternalCleanRevision(target, {
      contents: "external",
      sha256: "sha-external",
    });
    h.sessions.change(target, "edited");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes().at(-1)).toEqual([target, "edited", "sha-external"]);

    h.sessions.change(target, "dirty again");
    h.sessions.syncExternalCleanRevision(target, {
      contents: "moved on disk",
      sha256: "sha-moved",
    });
    expect(h.writes().at(-1)).toEqual([target, "edited", "sha-external"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes().at(-1)).toEqual([target, "dirty again", "sha-1"]);
  });

  it("never adopts an external revision while a blocked draft exists", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.setBlockedDraft(target, "damaged block");
    h.sessions.syncExternalCleanRevision(target, {
      contents: "external",
      sha256: "sha-external",
    });
    h.sessions.setBlockedDraft(target, null);
    h.sessions.change(target, "repaired");
    await vi.advanceTimersByTimeAsync(500);
    // The repaired draft must still be compared with the revision the user
    // started from, not the digest that arrived while the guard held the draft.
    expect(h.writes().at(-1)).toEqual([target, "repaired", "sha-base"]);
  });

  it("remembers whether a blocked draft is discarded with its surface", () => {
    using h = setup();
    h.sessions.setBlockedDraft(target, "draft", { discardOnExit: true });
    expect(h.sessions.hasBlockedDraft(target)).toBe(true);
    expect(h.sessions.hasDiscardableBlockedDraft(target)).toBe(true);

    h.sessions.setBlockedDraft(target, "other");
    expect(h.sessions.hasBlockedDraft(target)).toBe(true);
    expect(h.sessions.hasDiscardableBlockedDraft(target)).toBe(false);

    h.sessions.setBlockedDraft(target, null);
    expect(h.sessions.hasBlockedDraft(target)).toBe(false);
  });

  it("notifies conflict subscribers with the base revision and clears on reload", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    const listener = vi.fn();
    h.sessions.subscribeConflict(target, listener);
    expect(listener).toHaveBeenLastCalledWith(null);

    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);
    expect(listener).toHaveBeenLastCalledWith({
      baseContents: "base",
      expectedSha256: "sha-base",
      actualSha256: "sha-disk",
      localContents: "local edit",
    });

    await h.sessions.resolveConflict(target, "reload_disk");
    expect(listener).toHaveBeenLastCalledWith(null);
  });

  it("adopts the disk revision on an explicit reload without a recorded conflict", async () => {
    using h = setup();
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);

    h.state.server = { contents: "disk edit", sha256: "sha-disk", exists: true };
    await expect(h.sessions.resolveConflict(target, "reload_disk")).resolves.toBe(true);
    expect(h.discardUnsaved).toHaveBeenCalledWith(target);
    expect(h.sessions.hasPendingOrConflict(target)).toBe(false);
  });

  it("keeps a conflicted draft after the last editor closes so reopening cannot overwrite the disk", async () => {
    using h = setup();
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    const release = h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.sessions.getConflict(target)).not.toBeNull();

    h.state.unsaved = "local edit";
    release();
    await vi.runAllTimersAsync();

    // The tab is gone, but its conflict, draft and original baseline must survive.
    expect(h.sessions.getConflict(target)).not.toBeNull();
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);

    // The disk moved on while the tab was closed; reopening must not replay the old draft over it.
    h.persist.mockClear();
    h.state.server = { contents: "new disk edit", sha256: "sha-disk-2", exists: true };
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    await vi.runAllTimersAsync();

    expect(h.persist).not.toHaveBeenCalled();
    expect(h.sessions.getConflict(target)).toMatchObject({
      expectedSha256: "sha-base",
      actualSha256: "sha-disk",
      localContents: "local edit",
    });
  });

  it("keeps a conflicted draft across a tab switch to another file and back", async () => {
    using h = setup();
    const other = { ...target, relativePath: "other.txt" };
    h.state.conflict = { expectedSha256: "sha-base", actualSha256: "sha-disk" };
    h.persist.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("conflict"))));
    const releaseTarget = h.sessions.acquire(target, h.onPendingChange, {
      revisionPolicy: "required",
    });
    h.sessions.change(target, "local edit");
    await vi.advanceTimersByTimeAsync(500);

    // Switching tabs releases the first file and mounts the second.
    h.state.unsaved = "local edit";
    releaseTarget();
    const releaseOther = h.sessions.acquire(other, h.onPendingChange);
    h.sessions.change(other, "other edit");
    await vi.runAllTimersAsync();
    releaseOther();
    await vi.runAllTimersAsync();

    // Switching back reacquires the first file; its conflict is still there and nothing is written.
    h.persist.mockClear();
    h.state.server = { contents: "new disk edit", sha256: "sha-disk-2", exists: true };
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    await vi.runAllTimersAsync();

    expect(h.persist).not.toHaveBeenCalled();
    expect(h.sessions.getConflict(target)).not.toBeNull();
  });

  it("retains a draft across a disconnect and resumes it after write access returns", async () => {
    using h = setup();
    const release = h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    h.state.writable = false;
    h.sessions.change(target, "draft written offline");
    h.state.unsaved = "draft written offline";
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();

    // The tab closes while the connection is down; the draft and its baseline stay.
    release();
    await vi.runAllTimersAsync();
    expect(h.sessions.hasPendingOrConflict(target)).toBe(true);

    // Reopening while still offline does not write; regaining access resumes the draft.
    h.persist.mockClear();
    h.sessions.acquire(target, h.onPendingChange, { revisionPolicy: "required" });
    await vi.runAllTimersAsync();
    expect(h.persist).not.toHaveBeenCalled();

    h.state.writable = true;
    for (const onWritable of h.state.onWritable) onWritable();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.writes()).toEqual([[target, "draft written offline", "sha-base"]]);
  });

  it("flushes every session and reports pending or conflicted files", async () => {
    using h = setup();
    const other = { ...target, relativePath: "other.txt" };
    h.sessions.acquire(target, h.onPendingChange);
    h.sessions.acquire(other, h.onPendingChange);
    h.sessions.change(target, "one");
    h.sessions.change(other, "two");
    expect(h.sessions.hasPendingOrConflict()).toBe(true);
    await expect(h.sessions.flushAll()).resolves.toEqual(["saved", "saved"]);
    expect(h.writes()).toEqual([
      [target, "one"],
      [other, "two"],
    ]);
    expect(h.sessions.hasPendingOrConflict()).toBe(false);
  });
});
