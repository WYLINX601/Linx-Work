import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthFilesystemWriteScope,
  ProjectWriteFileError,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";
import { useEffect, useState } from "react";

import { toastManager } from "~/components/ui/toast";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { FileSaveCoordinator, type FileSaveFlushOutcome } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getServerConfirmedProjectFileQueryData,
  getUnsavedProjectFileQueryData,
} from "./projectFilesQueryState";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

export type FilePendingListener = (relativePath: string, pending: boolean) => void;

export type FileSaveRevisionPolicy = "legacy" | "required";

export interface FileSaveSessionOptions {
  readonly revisionPolicy?: FileSaveRevisionPolicy;
  /** Excalidraw saves pass 1500; ordinary documents keep the default 500. */
  readonly debounceMs?: number;
}

export interface FileRevisionConflict {
  /** The revision both sides started from, for the three-way conflict view. */
  readonly baseContents: string;
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
  readonly localContents: string;
}

export type FileSaveConflictListener = (conflict: FileRevisionConflict | null) => void;

export interface FileRevisionState {
  readonly baseContents: string;
  readonly expectedSha256: string | null;
  readonly conflict: FileRevisionConflict | null;
}

/** The server's own revision of a file, never an optimistic draft. */
export interface FileServerRevision {
  readonly contents: string;
  readonly sha256: string | null;
  readonly exists: boolean;
}

export interface FileSaveWriteResult {
  readonly sha256?: string | undefined;
  readonly mtimeMs?: number | undefined;
}

export type FileConflictResolution = "reload_disk" | "keep_local" | "save_copy";

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
    expectedSha256?: string | null,
  ) => Promise<AtomCommandResult<FileSaveWriteResult, unknown>>;
  readonly confirm: (
    target: FileSaveTarget,
    contents: string,
    result: FileSaveWriteResult,
  ) => boolean;
  /**
   * Shows a failed write until the user or a timeout dismisses it, then calls `onDismissed`.
   * Returns a function that dismisses it early.
   */
  readonly reportFailure: (
    target: FileSaveTarget,
    result: AtomCommandResult<FileSaveWriteResult, unknown>,
    onDismissed: () => void,
  ) => () => void;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
  readonly readServerRevision: (target: FileSaveTarget) => FileServerRevision | null;
  readonly discardUnsaved: (target: FileSaveTarget) => void;
  readonly isRevisionConflict: (
    result: AtomCommandResult<FileSaveWriteResult, unknown>,
  ) => { readonly expectedSha256: string | null; readonly actualSha256: string | null } | null;
  readonly saveCopy: (
    target: FileSaveTarget,
    relativePath: string,
    contents: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}

interface FileSaveSession {
  readonly coordinator: FileSaveCoordinator<FileSaveWriteResult, unknown>;
  /** Lease count per listener; surfaces may share one listener. */
  readonly listeners: Map<FilePendingListener, number>;
  unsubscribeWritable: () => void;
  writableSubscribed: boolean;
  revisionPolicy: FileSaveRevisionPolicy;
  revision: FileRevisionState;
  /** False until a digest anchors a required save; an older server cannot provide one. */
  revisionKnown: boolean;
  leases: number;
  /** The last release flushed, and the session stays open until that settles. */
  flushingOnRelease: boolean;
}

function revisionFromServer(server: FileServerRevision | null): {
  readonly revision: FileRevisionState;
  readonly known: boolean;
} {
  if (server === null) {
    return {
      revision: { baseContents: "", expectedSha256: null, conflict: null },
      known: false,
    };
  }
  return {
    revision: {
      baseContents: server.contents,
      expectedSha256: server.exists ? server.sha256 : null,
      conflict: null,
    },
    known: !server.exists || server.sha256 !== null,
  };
}

export interface BlockedFileDraftOptions {
  /**
   * The draft lives only while its surface is mounted (an oversized canvas), so
   * leaving the surface discards it. Ordinary protected-block drafts survive a
   * reopen and stay in this registry.
   */
  readonly discardOnExit?: boolean;
}

interface BlockedFileDraft {
  readonly contents: string;
  readonly discardOnExit: boolean;
}

/**
 * One save session, so one ordered write queue, per file. A released session
 * stays open until its flush settles, so a surface rejoining meanwhile reuses
 * it instead of racing the flush. A session that cannot write closes at once,
 * and the next one, or regained write access, resumes the unsaved draft.
 */
export function createFileSaveSessions(deps: FileSaveSessionDeps) {
  const sessions = new Map<string, FileSaveSession>();
  const conflictListeners = new Map<string, Set<FileSaveConflictListener>>();
  // Raw-source drafts the protected-block guard refused to save: they must still block a
  // silent close, yet never reach the save session, which would write them around the guard.
  const blockedDrafts = new Map<string, BlockedFileDraft>();
  /** Dismisses each file's visible failure; it outlives the session that reported it. */
  const visibleFailures = new Map<string, () => void>();

  const notifyConflict = (key: string, conflict: FileRevisionConflict | null) => {
    for (const listener of conflictListeners.get(key) ?? []) listener(conflict);
  };

  const canPersistNow = (target: FileSaveTarget, session: FileSaveSession) =>
    deps.canPersist(target) && (session.revisionPolicy !== "required" || session.revisionKnown);

  const recover = (target: FileSaveTarget, session: FileSaveSession) => {
    // A conflict is only resolved by the user, never by a reconnection.
    if (session.revision.conflict !== null) return;
    if (blockedDrafts.has(fileSaveKey(target))) return;
    if (!canPersistNow(target, session)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) session.coordinator.change(unsaved);
  };

  const stopWatchingWritable = (session: FileSaveSession) => {
    if (!session.writableSubscribed) return;
    session.unsubscribeWritable();
    session.writableSubscribed = false;
  };

  /** A session with nothing left to save disappears; one holding a draft or conflict stays. */
  const retireIfIdle = (key: string, session: FileSaveSession) => {
    if (
      session.leases > 0 ||
      session.coordinator.unconfirmedContents !== null ||
      session.revision.conflict !== null
    ) {
      return;
    }
    // A protected-block draft is waiting for its surface to reopen. Retiring the
    // session would drop the baseline revision the repair must be saved against, so
    // the reopened editor would overwrite an external disk change without a conflict.
    if (blockedDrafts.has(key)) return;
    notifyConflict(key, null);
    if (sessions.get(key) === session) sessions.delete(key);
    stopWatchingWritable(session);
  };

  const create = (
    key: string,
    target: FileSaveTarget,
    options: FileSaveSessionOptions,
  ): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const server = revisionFromServer(deps.readServerRevision(target));
    let session!: FileSaveSession;
    const coordinator = new FileSaveCoordinator<FileSaveWriteResult, unknown>({
      debounceMs: options.debounceMs ?? deps.debounceMs,
      canPersist: () => canPersistNow(target, session),
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.relativePath, pending);
      },
      persist: (contents) =>
        deps.persist(
          target,
          contents,
          session.revisionPolicy === "required" ? session.revision.expectedSha256 : undefined,
        ),
      onConfirmed: (contents, result) => {
        const dismissFailure = visibleFailures.get(key);
        visibleFailures.delete(key);
        dismissFailure?.();
        const sha256 = result?.sha256;
        session.revision = {
          baseContents: contents,
          expectedSha256: sha256 ?? null,
          conflict: null,
        };
        // Without a digest from the server, a required session degrades until it reloads.
        session.revisionKnown = sha256 !== undefined;
        return deps.confirm(target, contents, result);
      },
      onFailed: (result) => {
        if (deps.isRevisionConflict(result) !== null) return;
        if (visibleFailures.has(key)) return;
        const dismiss = deps.reportFailure(target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        visibleFailures.set(key, dismiss);
      },
      onFailure: (result, contents) => {
        const conflict = deps.isRevisionConflict(result);
        if (conflict === null) return;
        const revisionConflict: FileRevisionConflict = {
          baseContents: session.revision.baseContents,
          ...conflict,
          localContents: coordinator.unconfirmedContents ?? contents,
        };
        session.revision = {
          ...session.revision,
          conflict: revisionConflict,
        };
        coordinator.pause("revision_conflict");
        notifyConflict(key, revisionConflict);
      },
      onSettled: () => {
        if (!session.flushingOnRelease) return;
        session.flushingOnRelease = false;
        if (session.leases === 0) {
          // A closed tab keeps an unsaved draft, its baseline digest and any conflict. Only the
          // user's explicit resolution or a confirmed write retires them; dropping them here
          // would let a reopen replay the stale draft over a newer disk revision.
          retireIfIdle(key, session);
          stopWatchingWritable(session);
        } else if (coordinator.unconfirmedContents !== null) {
          // A surface rejoined while the release flush failed; retry it once.
          recover(target, session);
        }
      },
    });
    let unsubscribeWritable = () => {};
    session = {
      coordinator,
      listeners,
      unsubscribeWritable: () => unsubscribeWritable(),
      writableSubscribed: true,
      revisionPolicy: options.revisionPolicy ?? "legacy",
      revision: server.revision,
      revisionKnown: server.known,
      leases: 0,
      flushingOnRelease: false,
    };
    unsubscribeWritable = deps.subscribeWritable(target, () => recover(target, session));
    return session;
  };

  const acquire = (
    target: FileSaveTarget,
    onPendingChange: FilePendingListener,
    options: FileSaveSessionOptions = {},
  ): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    const session = existing ?? create(key, target, options);
    // A retained session (closed tab with a draft or conflict) re-subscribes on reopening.
    const rejoining = existing !== undefined && session.leases === 0;
    sessions.set(key, session);
    if (
      existing &&
      options.revisionPolicy === "required" &&
      !session.revisionKnown &&
      session.coordinator.unconfirmedContents === null &&
      session.revision.conflict === null
    ) {
      session.revisionPolicy = "required";
      const server = revisionFromServer(deps.readServerRevision(target));
      session.revision = server.revision;
      session.revisionKnown = server.known;
    } else if (existing && options.revisionPolicy === "required") {
      session.revisionPolicy = "required";
    }
    session.leases += 1;
    session.listeners.set(onPendingChange, (session.listeners.get(onPendingChange) ?? 0) + 1);
    if (!existing) {
      recover(target, session);
    } else {
      if (rejoining && !session.writableSubscribed) {
        session.unsubscribeWritable = deps.subscribeWritable(target, () =>
          recover(target, session),
        );
        session.writableSubscribed = true;
      }
      if (session.coordinator.unconfirmedContents !== null) {
        onPendingChange(target.relativePath, true);
      }
      // A release flush still in flight owns the write; only a settled session needs recovery.
      if (rejoining && !session.flushingOnRelease) recover(target, session);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.leases -= 1;
      if (session.leases > 0) {
        const count = (session.listeners.get(onPendingChange) ?? 1) - 1;
        if (count > 0) session.listeners.set(onPendingChange, count);
        else session.listeners.delete(onPendingChange);
        return;
      }
      session.flushingOnRelease = true;
      session.coordinator.flush();
    };
  };

  const resolveConflict = (
    target: FileSaveTarget,
    resolution: FileConflictResolution,
    copyPath?: string,
    diskRevision?: FileServerRevision | null,
  ): Promise<boolean> => {
    const key = fileSaveKey(target);
    const session = sessions.get(key);
    const conflict = session?.revision.conflict;
    if (session === undefined) return Promise.resolve(false);
    if (resolution === "reload_disk") {
      // An explicit reload also drops a draft the probe flagged, even when the
      // write itself never reached the server to record a conflict. A caller that
      // just read the disk passes those bytes so the adopted revision is the one
      // the user actually saw, including a file deleted outside the app.
      const server = revisionFromServer(
        diskRevision === undefined ? deps.readServerRevision(target) : diskRevision,
      );
      deps.discardUnsaved(target);
      session.revision = server.revision;
      session.revisionKnown = server.known;
      session.coordinator.discard();
      session.coordinator.resume();
      notifyConflict(key, null);
      retireIfIdle(key, session);
      return Promise.resolve(true);
    }
    if (conflict === null || conflict === undefined) {
      return Promise.resolve(false);
    }
    switch (resolution) {
      case "keep_local": {
        // The disk revision the user chose to replace anchors the next write.
        session.revision = {
          baseContents: session.revision.baseContents,
          expectedSha256: conflict.actualSha256,
          conflict: null,
        };
        session.revisionKnown = true;
        session.coordinator.resume();
        return session.coordinator.flush().then((outcome) => {
          if (outcome === "saved") {
            // The conflict only clears once the replacement write is confirmed;
            // closing the dialog over a paused or unavailable flush would hide
            // that the local draft is still not on disk.
            notifyConflict(key, null);
            retireIfIdle(key, session);
            return true;
          }
          // The write never settled (`unavailable`) or hit another disk revision
          // (`paused`). Only a confirmed save resolves a conflict; otherwise the
          // dialog stays open over the still-pending draft.
          let restored = session.revision.conflict;
          if (restored === null) {
            restored = conflict;
            session.revision = { ...session.revision, conflict: restored };
          }
          notifyConflict(key, restored);
          if (outcome === "unavailable") session.coordinator.pause("unavailable");
          return false;
        });
      }
      case "save_copy": {
        if (copyPath === undefined) return Promise.resolve(false);
        return deps
          .saveCopy(
            target,
            copyPath,
            session.coordinator.unconfirmedContents ?? conflict.localContents,
          )
          .then((result) => result._tag === "Success");
      }
    }
  };

  return {
    /** Holds the file's session open until the returned release runs. */
    acquire,
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
    /** Adopts an external revision only while the file is clean, dirty drafts never. */
    syncExternalCleanRevision(
      target: FileSaveTarget,
      external: { readonly contents: string; readonly sha256: string },
    ): void {
      const session = sessions.get(fileSaveKey(target));
      if (session === undefined) return;
      if (blockedDrafts.has(fileSaveKey(target))) return;
      if (
        session.coordinator.isSaving ||
        session.coordinator.unconfirmedContents !== null ||
        session.revision.conflict !== null
      ) {
        return;
      }
      session.revision = {
        baseContents: external.contents,
        expectedSha256: external.sha256,
        conflict: null,
      };
      session.revisionKnown = true;
    },
    flush(target: FileSaveTarget): Promise<FileSaveFlushOutcome> {
      const session = sessions.get(fileSaveKey(target));
      return session === undefined ? Promise.resolve("saved") : session.coordinator.flush();
    },
    flushAll(): Promise<ReadonlyArray<FileSaveFlushOutcome>> {
      return Promise.all([...sessions.values()].map((session) => session.coordinator.flush()));
    },
    hasPendingOrConflict(target?: FileSaveTarget): boolean {
      const check = (session: FileSaveSession) =>
        session.coordinator.unconfirmedContents !== null || session.revision.conflict !== null;
      if (target === undefined) return [...sessions.values()].some(check);
      const session = sessions.get(fileSaveKey(target));
      return session !== undefined && check(session);
    },
    /** Reports the current conflict and every later change until released. */
    subscribeConflict(target: FileSaveTarget, listener: FileSaveConflictListener): () => void {
      const key = fileSaveKey(target);
      const listeners = conflictListeners.get(key) ?? new Set<FileSaveConflictListener>();
      listeners.add(listener);
      conflictListeners.set(key, listeners);
      listener(sessions.get(key)?.revision.conflict ?? null);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && conflictListeners.get(key) === listeners) {
          conflictListeners.delete(key);
        }
      };
    },
    getConflict(target: FileSaveTarget): FileRevisionConflict | null {
      return sessions.get(fileSaveKey(target))?.revision.conflict ?? null;
    },
    /** The last confirmed revision: its bytes and digest stay paired. */
    getConfirmedRevision(
      target: FileSaveTarget,
    ): { readonly contents: string; readonly sha256: string | null } | null {
      const session = sessions.get(fileSaveKey(target));
      if (session === undefined) return null;
      return {
        contents: session.revision.baseContents,
        sha256: session.revision.expectedSha256,
      };
    },
    /** Records or clears a draft the protected-block guard refused to save. */
    setBlockedDraft(
      target: FileSaveTarget,
      contents: string | null,
      options: BlockedFileDraftOptions = {},
    ): void {
      const key = fileSaveKey(target);
      if (contents === null) blockedDrafts.delete(key);
      else
        blockedDrafts.set(key, {
          contents,
          discardOnExit: options.discardOnExit === true,
        });
    },
    hasBlockedDraft(target?: FileSaveTarget): boolean {
      return target === undefined ? blockedDrafts.size > 0 : blockedDrafts.has(fileSaveKey(target));
    },
    hasDiscardableBlockedDraft(target: FileSaveTarget): boolean {
      return blockedDrafts.get(fileSaveKey(target))?.discardOnExit === true;
    },
    resolveConflict,
  };
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    const sessionStateAtom = environmentSession.sessionStateAtom(environmentId);
    // A dropped connection keeps the stale grant while waiting, and reconnecting
    // resolves the same grant, so only a settled grant counts as regained access.
    const settledWritable = (state: Parameters<typeof sessionHasScope>[0]) =>
      !state.waiting && sessionHasScope(state, AuthFilesystemWriteScope);
    let writable = settledWritable(appAtomRegistry.get(sessionStateAtom));
    return appAtomRegistry.subscribe(sessionStateAtom, (state) => {
      const next = settledWritable(state);
      if (next && !writable) onWritable();
      writable = next;
    });
  },
  persist: ({ environmentId, cwd, relativePath }, contents, expectedSha256) =>
    runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: {
        cwd,
        relativePath,
        contents,
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      },
    }),
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  reportFailure: (_target, result, onDismissed) => {
    let closed = false;
    let dismiss: (() => void) | undefined;
    void getMessages().then((m) => {
      if (closed) return;
      const reason =
        result._tag === "Failure" && !isAtomCommandInterrupted(result)
          ? thrownErrorMessage(squashAtomCommandFailure(result), m)
          : null;
      const toastId = toastManager.add({
        type: "error",
        title: m(msg("Could not save file")),
        description: reason ?? m(msg("Please try again.")),
        onRemove: onDismissed,
      });
      dismiss = () => toastManager.close(toastId);
    });
    return () => {
      closed = true;
      dismiss?.();
    };
  },
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
  readServerRevision: ({ environmentId, cwd, relativePath }) => {
    const data = getServerConfirmedProjectFileQueryData(environmentId, cwd, relativePath);
    if (data === null) return null;
    return {
      contents: data.exists === false ? "" : data.contents,
      sha256: data.sha256 ?? null,
      exists: data.exists !== false,
    };
  },
  discardUnsaved: ({ environmentId, cwd, relativePath }) =>
    clearProjectFileQueryData(environmentId, cwd, relativePath),
  isRevisionConflict: (result) => {
    if (result._tag !== "Failure") return null;
    const cause = Cause.squash(result.cause);
    if (!isProjectWriteFileError(cause) || cause.failure !== "revision_conflict") return null;
    return {
      expectedSha256: cause.expectedSha256 ?? null,
      actualSha256: cause.actualSha256 ?? null,
    };
  },
  saveCopy: ({ environmentId, cwd }, relativePath, contents) =>
    runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: { cwd, relativePath, contents, expectedSha256: null },
    }),
});

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(
  { environmentId, cwd, relativePath }: FileSaveTarget,
  onPendingChange: FilePendingListener,
  options?: FileSaveSessionOptions,
): void {
  const revisionPolicy = options?.revisionPolicy;
  const debounceMs = options?.debounceMs;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(
    () =>
      fileSaveSessions.acquire({ environmentId, cwd, relativePath }, onPendingChange, {
        ...(revisionPolicy === undefined ? {} : { revisionPolicy }),
        ...(debounceMs === undefined ? {} : { debounceMs }),
      }),
    [environmentId, cwd, relativePath, onPendingChange, revisionPolicy, debounceMs],
  );
}

export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
}

/** Adopts an external disk revision only while the file has no local draft or conflict. */
export function syncExternalCleanRevision(
  target: FileSaveTarget,
  external: { readonly contents: string; readonly sha256: string },
): void {
  fileSaveSessions.syncExternalCleanRevision(target, external);
}

/** Resolves a paused conflict: adopt disk, keep local, or write a create-only copy. */
export function resolveConflict(
  target: FileSaveTarget,
  resolution: FileConflictResolution,
  copyPath?: string,
  diskRevision?: FileServerRevision | null,
): Promise<boolean> {
  return fileSaveSessions.resolveConflict(target, resolution, copyPath, diskRevision);
}

/** Writes the session's newest draft now and resolves once it settles. */
export function flush(target: FileSaveTarget): Promise<FileSaveFlushOutcome> {
  return fileSaveSessions.flush(target);
}

/** Writes every open session's newest draft; used by page unload handling. */
export function flushAll(): Promise<ReadonlyArray<FileSaveFlushOutcome>> {
  return fileSaveSessions.flushAll();
}

export function hasPendingOrConflict(target?: FileSaveTarget): boolean {
  return fileSaveSessions.hasPendingOrConflict(target);
}

export function getFileSaveConflict(target: FileSaveTarget): FileRevisionConflict | null {
  return fileSaveSessions.getConflict(target);
}

/** The last confirmed contents and digest, used to bind derived records to one revision. */
export function getConfirmedFileRevision(
  target: FileSaveTarget,
): { readonly contents: string; readonly sha256: string | null } | null {
  return fileSaveSessions.getConfirmedRevision(target);
}

/** Keeps a protected-block-blocked raw-source draft visible to tab close and page unload. */
export function setBlockedFileDraft(
  target: FileSaveTarget,
  contents: string | null,
  options?: BlockedFileDraftOptions,
): void {
  fileSaveSessions.setBlockedDraft(target, contents, options);
}

export function hasBlockedFileDraft(target?: FileSaveTarget): boolean {
  return fileSaveSessions.hasBlockedDraft(target);
}

/** Whether the blocked draft is discarded as soon as its surface unmounts. */
export function hasDiscardableBlockedFileDraft(target: FileSaveTarget): boolean {
  return fileSaveSessions.hasDiscardableBlockedDraft(target);
}

/** Tracks the live conflict of a file's save session, for dialogs and close guards. */
export function useFileSaveConflict(target: FileSaveTarget): FileRevisionConflict | null {
  const { environmentId, cwd, relativePath } = target;
  const [conflict, setConflict] = useState<FileRevisionConflict | null>(() =>
    getFileSaveConflict({ environmentId, cwd, relativePath }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the save session is an external store; a conflict can arrive after a write settles.
  useEffect(
    () => fileSaveSessions.subscribeConflict({ environmentId, cwd, relativePath }, setConflict),
    [environmentId, cwd, relativePath],
  );
  return conflict;
}
