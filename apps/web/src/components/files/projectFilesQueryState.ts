import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useMessages, msg } from "gt-react";
import {
  type EnvironmentId,
  type ProjectListEntriesResult,
  ProjectReadFileError,
  type ProjectReadFileResult,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useProjectPathSearch } from "~/state/queries";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";

const EMPTY_PROJECT_FILE_PATH = "";
const EMPTY_PROJECT_ENTRIES_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectListEntriesResult, never>(false),
);
const EMPTY_PROJECT_FILE_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectReadFileResult, never>(false),
).pipe(Atom.withLabel("project-file-query:empty"));
export function optimisticFileAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
) {
  return projectEnvironment.optimisticFile({ environmentId, cwd, relativePath });
}

// Dirty contents must survive a closed preview, including failed or unauthorized saves.
const unsavedFileMounts = new Map<ReturnType<typeof optimisticFileAtom>, () => void>();

function releaseUnsavedFile(atom: ReturnType<typeof optimisticFileAtom>): void {
  const unmount = unsavedFileMounts.get(atom);
  unsavedFileMounts.delete(atom);
  unmount?.();
}

interface ProjectQueryState<A> {
  readonly data: A | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}

interface ProjectFileQueryState extends ProjectQueryState<ProjectReadFileResult> {
  readonly readError: ProjectReadFileError | null;
  readonly isNotFile: boolean;
  readonly isFile: boolean;
}

function getProjectEntriesQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath?: string,
) {
  return projectEnvironment.listEntries({
    environmentId,
    input: { cwd, ...(directoryPath !== undefined ? { directoryPath } : {}) },
  });
}

export const EXCALIDRAW_READ_FILE_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The one place a file's read ceiling is chosen. Every caller reaches the same atom key, so a
 * canvas opened from the tree, a link, or a restored tab shares one cache entry.
 */
export function defaultProjectFileReadMaxBytes(relativePath: string | null): number | undefined {
  return relativePath && /\.excalidraw$/i.test(relativePath)
    ? EXCALIDRAW_READ_FILE_MAX_BYTES
    : undefined;
}

export function getProjectFileQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
) {
  const maxBytes = defaultProjectFileReadMaxBytes(relativePath);
  return projectEnvironment.readFile({
    environmentId,
    input: {
      cwd,
      relativePath: relativePath ?? EMPTY_PROJECT_FILE_PATH,
      ...(relativePath === T3_PROJECT_FILE_NAME ? { allowMissing: true } : {}),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    },
  });
}

/**
 * Conflict probes read the current disk revision. `allowMissing` makes a file deleted outside
 * the app answer `{ exists: false, sha256: null }` instead of a read failure, so the probe and
 * the conflict dialog can still describe the disk side.
 */
export function getProjectFileConflictReadAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
) {
  const maxBytes = defaultProjectFileReadMaxBytes(relativePath);
  return projectEnvironment.readFile({
    environmentId,
    input: {
      cwd,
      relativePath,
      allowMissing: true,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    },
  });
}

export function setProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  if (!unsavedFileMounts.has(atom)) {
    unsavedFileMounts.set(atom, appAtomRegistry.mount(atom));
  }
  appAtomRegistry.set(atom, {
    saved: false,
    data: {
      relativePath,
      contents,
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
    },
  });
}

export function getOptimisticProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  return appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.data ?? null;
}

/**
 * The last server answer with no optimistic overlay, so save sessions anchor their base
 * revision on what is on disk rather than on a draft.
 */
export function getServerConfirmedProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  const overlay = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
  const confirmed = confirmedOverlay(overlay);
  if (confirmed !== null) return confirmed;
  const result = appAtomRegistry.get(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  return Option.getOrUndefined(AsyncResult.value(result)) ?? null;
}

export function useServerConfirmedProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  const overlay = useAtomValue(optimisticFileAtom(environmentId, cwd, relativePath));
  const result = useAtomValue(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  return confirmedOverlay(overlay) ?? Option.getOrUndefined(AsyncResult.value(result)) ?? null;
}

function confirmedOverlay(
  overlay: { readonly saved: boolean; readonly data: ProjectReadFileResult } | null,
): ProjectReadFileResult | null {
  return overlay?.saved && (overlay.data.sha256 !== undefined || overlay.data.exists === false)
    ? overlay.data
    : null;
}

export function getProjectFileContents(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): string | undefined {
  const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
  if (optimistic) return optimistic.contents;
  const result = appAtomRegistry.get(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  const data = Option.getOrUndefined(AsyncResult.value(result));
  return data?.exists === false ? undefined : data?.contents;
}

export function getUnsavedProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  const optimistic = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
  return !optimistic?.saved ? (optimistic?.data ?? null) : null;
}

export function confirmProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
): boolean {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const optimisticFile = appAtomRegistry.get(atom);
  if (optimisticFile?.data.contents !== contents) return false;

  const queryAtom = getProjectFileQueryAtom(environmentId, cwd, relativePath);
  appAtomRegistry.set(atom, {
    ...optimisticFile,
    saved: true,
    confirmingQuery: queryAtom,
  });
  // The overlay now owns the saved bytes; release the draft mount before refreshing
  // so the read refresh cannot retain a node whose dirty contents are finished.
  releaseUnsavedFile(atom);
  // Refresh restarts the idle read's TTL, so the read never outlives this overlay.
  appAtomRegistry.refresh(queryAtom);
  return true;
}

/**
 * Publishes a revision that was just read from disk (an explicit conflict adopt) as
 * confirmed rather than as an optimistic draft. A `saved: false` overlay never yields
 * to later reads, which would keep showing the adopted bytes while the save session
 * pairs them with a newer digest — the next edit would overwrite that newer revision.
 */
export function submitConfirmedProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
  sha256: string | null,
  exists = true,
): void {
  const queryAtom = getProjectFileQueryAtom(environmentId, cwd, relativePath);
  appAtomRegistry.set(optimisticFileAtom(environmentId, cwd, relativePath), {
    saved: true,
    data: {
      relativePath,
      contents,
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
      exists,
      ...(sha256 === null ? {} : { sha256 }),
    },
    confirmingQuery: queryAtom,
  });
  appAtomRegistry.refresh(queryAtom);
}

export function resolveProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  data: ProjectReadFileResult | null,
): ProjectReadFileResult | null {
  if (relativePath === null) return data;
  return appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.data ?? data;
}

export function clearProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  appAtomRegistry.set(atom, null);
  releaseUnsavedFile(atom);
}

function failureCause<A>(result: AsyncResult.AsyncResult<A, unknown>): unknown {
  return result._tag === "Failure" ? Cause.squash(result.cause) : null;
}

function errorMessage(cause: unknown, resolve: MessageResolver): string | null {
  if (cause === null) return null;
  return thrownErrorMessage(cause, resolve) ?? resolve(msg("Workspace query failed."));
}

const isProjectReadFileError = Schema.is(ProjectReadFileError);

/**
 * The host rejected this path (renamed, deleted, escaped the workspace, or turned binary), so
 * retained contents would leave the editor live and let autosave recreate the file. A folder
 * surfaces through `isNotFile`, and an operation-less `operation_failed` is a transient refresh
 * failure that keeps its previous success so the mounted editor survives the outage.
 */
function dropsPreviousReadData(error: ProjectReadFileError): boolean {
  if (error.failure === "path_not_file") return false;
  if (error.failure === "operation_failed") return error.operation !== undefined;
  return true;
}

// A dropped connection or a reconnect in progress is not the file disappearing. Keeping the
// last server-confirmed read here lets a mounted editor stay mounted with its undo history.
const lastServerFileReads = new Map<string, ProjectReadFileResult>();
const MAX_RETAINED_FILE_READS = 32;
const retainedReadKey = (environmentId: EnvironmentId, cwd: string, relativePath: string): string =>
  `${environmentId}\u0000${cwd}\u0000${relativePath}`;

/** `revision` is the workspace mutation id; a new one refetches the listing. */
export function useProjectEntriesQuery(
  environmentId: EnvironmentId,
  cwd: string,
  directoryPath?: string,
  revision?: string | null,
  providedResolve?: MessageResolver,
): ProjectQueryState<ProjectListEntriesResult> {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const { canReadFiles } = fileAccess;
  const atom = canReadFiles
    ? getProjectEntriesQueryAtom(environmentId, cwd, directoryPath)
    : EMPTY_PROJECT_ENTRIES_QUERY_ATOM;
  const result = useAtomValue(revisionedQuery(atom, canReadFiles ? revision : undefined));
  const refreshAtom = useAtomRefresh(atom);
  const refresh = () => refreshAtom();
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: fileAccess.isPending
      ? null
      : canReadFiles
        ? errorMessage(failureCause(result), resolve)
        : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending: fileAccess.isPending || result.waiting,
    refresh,
  };
}

/** Empty queries return frecency-ranked files without transferring the full workspace listing. */
export function useProjectFilePickerQuery(
  environmentId: EnvironmentId,
  cwd: string,
  query: string,
  limit: number,
  options?: { readonly imageOnly?: boolean },
  providedResolve?: MessageResolver,
) {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const search = useProjectPathSearch(
    {
      environmentId,
      cwd,
      query,
      kind: "file",
      ...(options?.imageOnly ? { imageOnly: true } : {}),
    },
    limit,
    { allowEmptyQuery: true },
    resolve,
  );

  return {
    // Kept entries answer the earlier query, so pickers must not open one while this is pending.
    entries: search.entries,
    error: search.error,
    isPending: search.isPending,
    matchedQuery: search.searchedQuery,
  };
}

export function useProjectFileQuery(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  enabled = true,
  providedResolve?: MessageResolver,
): ProjectFileQueryState {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  // Read media-like paths too; a failed read is how folders with those names are detected.
  const fileAccess = useFilesystemReadAccess(environmentId, resolve);
  const { canReadFiles } = fileAccess;
  const isQueryEnabled = enabled;
  const atom =
    enabled && canReadFiles
      ? getProjectFileQueryAtom(environmentId, cwd, relativePath)
      : EMPTY_PROJECT_FILE_QUERY_ATOM;
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const refresh = () => refreshAtom();
  const cause = failureCause(result);
  const readError = isProjectReadFileError(cause) ? cause : null;
  const readData =
    readError !== null && dropsPreviousReadData(readError)
      ? null
      : AsyncResult.getOrElse(result, () => null);
  const isMissing = readData?.exists === false;
  const optimisticResult = useAtomValue(
    optimisticFileAtom(environmentId, cwd, relativePath ?? EMPTY_PROJECT_FILE_PATH),
  );
  const optimisticFile = relativePath === null ? null : optimisticResult;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the retention map mirrors the external query cache for a later outage.
  useEffect(() => {
    if (relativePath === null) return;
    const key = retainedReadKey(environmentId, cwd, relativePath);
    if (readError !== null && (readData === null || readError.failure === "path_not_file")) {
      lastServerFileReads.delete(key);
      return;
    }
    if (readData === null) return;
    lastServerFileReads.delete(key);
    lastServerFileReads.set(key, readData);
    if (lastServerFileReads.size > MAX_RETAINED_FILE_READS) {
      const oldest = lastServerFileReads.keys().next().value;
      if (oldest !== undefined) lastServerFileReads.delete(oldest);
    }
  }, [environmentId, cwd, relativePath, readData, readError]);
  const transientReadLoss = !canReadFiles && (fileAccess.isPending || fileAccess.error !== null);
  const retainedRead =
    transientReadLoss && relativePath !== null
      ? (lastServerFileReads.get(retainedReadKey(environmentId, cwd, relativePath)) ?? null)
      : null;
  const data = canReadFiles
    ? (optimisticFile?.data ?? (isMissing ? null : readData))
    : transientReadLoss
      ? (optimisticFile?.data ?? retainedRead)
      : null;
  const isNotFile = readError?.failure === "path_not_file";

  return {
    data,
    error:
      !isQueryEnabled || fileAccess.isPending
        ? null
        : canReadFiles
          ? isMissing && !optimisticFile
            ? resolve(msg`'${{ path: relativePath }}' does not exist.`)
            : errorMessage(cause, resolve)
          : retainedRead !== null
            ? null
            : (fileAccess.error ?? resolve(msg("This connection cannot read host files."))),
    isPending: isQueryEnabled && (fileAccess.isPending || result.waiting),
    readError,
    isNotFile,
    isFile: !isNotFile && (data !== null || readError?.failure === "binary_file"),
    refresh,
  };
}
