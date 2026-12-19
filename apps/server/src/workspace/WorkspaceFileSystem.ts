// oxlint-disable effecttsgo/node-builtin-import -- contained reads and writes open with O_NOFOLLOW and O_NONBLOCK, which Effect's FileSystem cannot pass
// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off - the Windows rename retry runs outside any Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;
// Caps a JSON-RPC frame before escaping doubles it, and matches the provider image ceiling.
const WORKSPACE_READ_FILE_HARD_MAX_BYTES = 10 * 1024 * 1024;

export const WORKSPACE_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type WorkspaceImageMimeType = (typeof WORKSPACE_IMAGE_MIME_TYPES)[number];

const WORKSPACE_IMAGE_EXTENSIONS: Readonly<Record<WorkspaceImageMimeType, readonly string[]>> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
};
// Reading a file whose bytes never arrive (macOS evicted it to iCloud and the sync is stalled) holds a
// libuv pool thread until the OS answers; no timeout or interruption frees it. Two lanes leave half of
// the default four-thread pool to the rest of the server.
const FILE_READ_LANES = 2;
const FILE_READ_TIMEOUT = "10 seconds";

// NTFS reaches .git through trailing dots/spaces, stream suffixes and GIT~1; compare uppercased names.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

// Windows' native realpath fails with UNKNOWN on some FUSE drives (rclone over WinFsp)
// whose files open fine; Node's JS realpath walks the path with lstat and resolves them.
const realpathWithFallback = (target: string) =>
  NodeFSP.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return new Promise<string>((resolve, reject) =>
      NodeFS.realpath(target, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
    );
  });

export const Realpath = Context.Reference<(target: string) => Promise<string>>(
  "t3/workspace/WorkspaceFileSystem/Realpath",
  {
    defaultValue: () => realpathWithFallback,
  },
);

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceFileRevisionConflictError extends Schema.TaggedError<WorkspaceFileRevisionConflictError>()(
  "WorkspaceFileRevisionConflictError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    expectedSha256: Schema.NullOr(Schema.String),
    actualSha256: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' changed since revision '${this.expectedSha256 ?? "missing"}'.`;
  }
}

export class WorkspaceFileAlreadyExistsError extends Schema.TaggedError<WorkspaceFileAlreadyExistsError>()(
  "WorkspaceFileAlreadyExistsError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' already exists: ${this.resolvedPath}`;
  }
}

export class WorkspaceFileExtensionMismatchError extends Schema.TaggedError<WorkspaceFileExtensionMismatchError>()(
  "WorkspaceFileExtensionMismatchError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    mimeType: Schema.String,
    extension: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' has extension '${this.extension}', which cannot hold '${this.mimeType}'.`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
  WorkspaceFileRevisionConflictError,
  WorkspaceFileAlreadyExistsError,
  WorkspaceFileExtensionMismatchError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

const isRevisionConflictError = Schema.is(WorkspaceFileRevisionConflictError);
const isCanonicalWriteRefused = Schema.is(WorkspaceFilePathEscapeError);

export interface WorkspaceWriteBytesInput {
  readonly cwd: string;
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly mimeType: WorkspaceImageMimeType;
}

type WorkspaceReadInput = ProjectReadFileInput & {
  /** Server-internal read for resources whose authorization is keyed by canonical path. */
  readonly canonicalOnly?: boolean;
};

// Host-only option. Public project writes never set the canonical authorization boundary.
type WorkspaceWriteInput = ProjectWriteFileInput &
  (
    | { readonly canonicalOnly?: false }
    | {
        readonly canonicalOnly: true;
        readonly expectedSha256: string | null;
        readonly maxBytes?: number;
      }
  );

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: WorkspaceReadInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: WorkspaceWriteInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
    /** Image bytes for server-internal imports; every write is create-only. */
    readonly writeBytes: (
      input: WorkspaceWriteBytesInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const UTF8_BOM = "\uFEFF";

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    // O_NONBLOCK keeps a FIFO with no writer from hanging the save.
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

const UTF8_BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);
const RENAME_RETRY_DELAYS_MS = [20, 50, 100] as const;

const sha256Hex = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const hasUtf8BomBytes = (bytes: Uint8Array) =>
  bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

interface WriteTarget {
  readonly cwd: string;
  readonly relativePath: string;
  readonly realTargetPath: string;
  readonly canonicalOnly?: boolean;
  readonly maxBytes?: number;
}

interface ExistingRevision {
  readonly sha256: string;
  readonly mode: number;
  readonly hasUtf8Bom: boolean;
}

const writeOperationError = (
  target: WriteTarget,
  operation: WorkspaceFileSystemOperationError["operation"],
  cause: unknown,
  operationPath = target.realTargetPath,
) =>
  new WorkspaceFileSystemOperationError({
    workspaceRoot: target.cwd,
    relativePath: target.relativePath,
    resolvedPath: target.realTargetPath,
    operationPath,
    operation,
    cause,
  });

const canonicalWriteRefused = (target: WriteTarget) =>
  new WorkspaceFilePathEscapeError({
    workspaceRoot: target.cwd,
    relativePath: target.relativePath,
    resolvedWorkspaceRoot: target.cwd,
    resolvedPath: target.realTargetPath,
  });

async function assertCanonicalParent(target: WriteTarget): Promise<void> {
  if (target.canonicalOnly !== true) return;
  const parent = NodePath.dirname(target.realTargetPath);
  const canonical = await NodeFSP.realpath(parent).catch(() => null);
  if (canonical !== parent) throw canonicalWriteRefused(target);
}

async function assertCanonicalOpenFile(target: WriteTarget, stat: NodeFS.Stats): Promise<void> {
  if (target.canonicalOnly !== true) return;
  const [resolved, named] = await Promise.all([
    NodeFSP.realpath(target.realTargetPath).catch(() => null),
    NodeFSP.lstat(target.realTargetPath).catch(() => null),
  ]);
  if (
    resolved !== target.realTargetPath ||
    named?.isFile() !== true ||
    stat.nlink !== 1 ||
    named.nlink !== 1 ||
    named.dev !== stat.dev ||
    named.ino !== stat.ino
  ) {
    throw canonicalWriteRefused(target);
  }
}

async function removeCreatedFile(target: WriteTarget, opened: NodeFS.Stats | undefined) {
  if (target.canonicalOnly === true) {
    if (opened === undefined) return;
    await assertCanonicalOpenFile(target, opened);
  }
  await NodeFSP.unlink(target.realTargetPath);
}

async function makeCanonicalWriteDirectory(target: WriteTarget): Promise<void> {
  const parts = NodePath.relative(target.cwd, NodePath.dirname(target.realTargetPath))
    .split(NodePath.sep)
    .filter(Boolean);
  let directory = target.cwd;
  for (const part of parts) {
    if ((await NodeFSP.realpath(directory)) !== directory) throw canonicalWriteRefused(target);
    directory = NodePath.join(directory, part);
    try {
      await NodeFSP.mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if ((await NodeFSP.realpath(directory)) !== directory) throw canonicalWriteRefused(target);
  }
  await assertCanonicalParent(target);
}

const revisionConflict = (
  target: WriteTarget,
  expectedSha256: string | null,
  actualSha256: string | null,
) =>
  new WorkspaceFileRevisionConflictError({
    workspaceRoot: target.cwd,
    relativePath: target.relativePath,
    expectedSha256,
    actualSha256,
  });

/**
 * Serializes revision-checked writes to one path inside this process. Create-only needs no
 * lock, because `O_EXCL` is atomic for every process; updates read-check-write, so two local
 * savers must not both observe the same base revision. Entries disappear when the queue drains.
 */
const pathLocks = new Map<string, { tail: Promise<void>; refs: number }>();

async function withPathLock<T>(target: string, run: () => Promise<T>): Promise<T> {
  let entry = pathLocks.get(target);
  if (entry === undefined) {
    entry = { tail: Promise.resolve(), refs: 0 };
    pathLocks.set(target, entry);
  }
  entry.refs += 1;
  const waitFor = entry.tail;
  let release!: () => void;
  entry.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await waitFor;
    return await run();
  } finally {
    release();
    entry.refs -= 1;
    if (entry.refs === 0 && pathLocks.get(target) === entry) pathLocks.delete(target);
  }
}

async function renameWithWindowsRetry(
  from: string,
  to: string,
  platform: NodeJS.Platform,
  beforeRetry: () => Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await NodeFSP.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        platform !== "win32" ||
        (code !== "EBUSY" && code !== "EPERM") ||
        attempt >= RENAME_RETRY_DELAYS_MS.length
      ) {
        throw error;
      }
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw error;
      // Wait out the lock first, then re-check the target immediately before the retried
      // rename. A writer that moved the file during the backoff must surface as a revision
      // conflict instead of being overwritten.
      await new Promise((resolve) => setTimeout(resolve, delay));
      await beforeRetry();
    }
  }
}

function checkWriteSize(target: WriteTarget, byteLength: number): void {
  if (target.maxBytes !== undefined && byteLength > target.maxBytes) {
    throw writeOperationError(
      target,
      "write-file",
      new Error("The file exceeds the write budget."),
    );
  }
}

async function readBoundedRevision(handle: NodeFSP.FileHandle, maxBytes: number) {
  const buffer = Buffer.alloc(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

/** Reads digest, mode and BOM from one open handle; null only when the path is absent. */
async function readExistingRevision(target: WriteTarget): Promise<ExistingRevision | null> {
  await assertCanonicalParent(target);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(
      target.realTargetPath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw writeOperationError(target, "open", error);
  }
  try {
    const stat = await handle
      .stat()
      .catch((error: unknown) => Promise.reject(writeOperationError(target, "stat", error)));
    if (!stat.isFile()) {
      throw new WorkspacePathNotFileError({
        workspaceRoot: target.cwd,
        relativePath: target.relativePath,
        resolvedPath: target.realTargetPath,
      });
    }
    await assertCanonicalOpenFile(target, stat);
    checkWriteSize(target, stat.size);
    const bytes = await (
      target.maxBytes === undefined
        ? handle.readFile()
        : readBoundedRevision(handle, target.maxBytes)
    ).catch((error: unknown) => Promise.reject(writeOperationError(target, "read", error)));
    checkWriteSize(target, bytes.length);
    await assertCanonicalOpenFile(target, stat);
    return { sha256: sha256Hex(bytes), mode: stat.mode, hasUtf8Bom: hasUtf8BomBytes(bytes) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** `O_EXCL` makes exactly one creator win, and unlike POSIX `rename` it never replaces a file. */
async function createExclusiveFile(
  target: WriteTarget,
  bytes: Uint8Array,
  mode: number,
): Promise<{ sha256: string; byteLength: number; mtimeMs: number }> {
  checkWriteSize(target, bytes.length);
  await assertCanonicalParent(target);
  let handle: NodeFSP.FileHandle;
  try {
    handle = await NodeFSP.open(
      target.realTargetPath,
      NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        (NodeFS.constants.O_NOFOLLOW ?? 0),
      mode,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new WorkspaceFileAlreadyExistsError({
        workspaceRoot: target.cwd,
        relativePath: target.relativePath,
        resolvedPath: target.realTargetPath,
      });
    }
    throw writeOperationError(target, "open", error);
  }
  let wrote = false;
  let opened: NodeFS.Stats | undefined;
  try {
    if (target.canonicalOnly === true) {
      const stat: NodeFS.Stats = await handle
        .stat()
        .catch((error: unknown) => Promise.reject(writeOperationError(target, "stat", error)));
      opened = stat;
      await assertCanonicalOpenFile(target, stat);
    }
    await handle
      .writeFile(bytes)
      .catch((error: unknown) => Promise.reject(writeOperationError(target, "write-file", error)));
    await handle
      .sync()
      .catch((error: unknown) => Promise.reject(writeOperationError(target, "write-file", error)));
    const stat = await handle
      .stat()
      .catch((error: unknown) => Promise.reject(writeOperationError(target, "stat", error)));
    await assertCanonicalOpenFile(target, stat);
    wrote = true;
    return { sha256: sha256Hex(bytes), byteLength: bytes.length, mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close().catch(() => undefined);
    if (!wrote) {
      await removeCreatedFile(target, opened).catch(() => undefined);
    }
  }
}

/**
 * Compares the expected digest, writes a same-directory temp file with the original mode,
 * re-checks, then renames over the target. A non-cooperating writer between the re-check and
 * `rename` is the honest residual window of filesystem CAS; there is no rollback afterwards.
 */
async function casWriteFile(
  target: WriteTarget,
  contents: string,
  expectedSha256: string,
  platform: NodeJS.Platform,
): Promise<{ sha256: string; byteLength: number; mtimeMs: number }> {
  return withPathLock(target.realTargetPath, async () => {
    const current = await readExistingRevision(target);
    if (current === null || current.sha256 !== expectedSha256) {
      throw revisionConflict(target, expectedSha256, current?.sha256 ?? null);
    }
    const composedBytes =
      current.hasUtf8Bom && !contents.startsWith(UTF8_BOM)
        ? Buffer.concat([UTF8_BOM_BYTES, Buffer.from(contents, "utf8")])
        : Buffer.from(contents, "utf8");
    checkWriteSize(target, composedBytes.length);
    const tempPath = NodePath.join(
      NodePath.dirname(target.realTargetPath),
      `.linx-tmp-${NodeCrypto.randomUUID()}`,
    );
    const tempTarget: WriteTarget = { ...target, realTargetPath: tempPath };
    let handle: NodeFSP.FileHandle | null = null;
    let opened: NodeFS.Stats | undefined;
    try {
      await assertCanonicalParent(target);
      const tempHandle = await NodeFSP.open(
        tempPath,
        NodeFS.constants.O_WRONLY |
          NodeFS.constants.O_CREAT |
          NodeFS.constants.O_EXCL |
          (NodeFS.constants.O_NOFOLLOW ?? 0),
        current.mode & 0o777,
      ).catch((error: unknown) =>
        Promise.reject(writeOperationError(target, "open", error, tempPath)),
      );
      handle = tempHandle;
      if (target.canonicalOnly === true) {
        const stat: NodeFS.Stats = await tempHandle
          .stat()
          .catch((error: unknown) =>
            Promise.reject(writeOperationError(target, "stat", error, tempPath)),
          );
        opened = stat;
        await assertCanonicalOpenFile(tempTarget, stat);
      }
      await tempHandle
        .writeFile(composedBytes)
        .catch((error: unknown) =>
          Promise.reject(writeOperationError(target, "write-file", error, tempPath)),
        );
      await tempHandle
        .sync()
        .catch((error: unknown) =>
          Promise.reject(writeOperationError(target, "write-file", error, tempPath)),
        );
      // open(2) applies the process umask to a creation mode, which narrows group and
      // other bits on files that were wider; chmod the handle to the exact original mode.
      if (platform !== "win32") {
        await tempHandle
          .chmod(current.mode & 0o777)
          .catch((error: unknown) =>
            Promise.reject(writeOperationError(target, "write-file", error, tempPath)),
          );
      }
      await tempHandle.close().catch(() => undefined);
      handle = null;

      const recheck = await readExistingRevision(target);
      if (recheck === null || recheck.sha256 !== expectedSha256) {
        throw revisionConflict(target, expectedSha256, recheck?.sha256 ?? null);
      }
      if (opened !== undefined) await assertCanonicalOpenFile(tempTarget, opened);
      await renameWithWindowsRetry(tempPath, target.realTargetPath, platform, async () => {
        const retried = await readExistingRevision(target);
        if (retried === null || retried.sha256 !== expectedSha256) {
          throw revisionConflict(target, expectedSha256, retried?.sha256 ?? null);
        }
        if (opened !== undefined) await assertCanonicalOpenFile(tempTarget, opened);
      }).catch((error: unknown) => {
        if (isRevisionConflictError(error) || isCanonicalWriteRefused(error)) throw error;
        throw writeOperationError(target, "write-file", error, tempPath);
      });
      const stat = await NodeFSP.stat(target.realTargetPath).catch((error: unknown) =>
        Promise.reject(writeOperationError(target, "stat", error)),
      );
      if (opened !== undefined) await assertCanonicalOpenFile(target, opened);
      return {
        sha256: sha256Hex(composedBytes),
        byteLength: composedBytes.length,
        mtimeMs: stat.mtimeMs,
      };
    } finally {
      await handle?.close().catch(() => undefined);
      await removeCreatedFile(tempTarget, opened).catch(() => undefined);
    }
  });
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const readLanes = yield* Semaphore.make(FILE_READ_LANES);

  // The read runs detached, so one the caller stopped waiting for keeps its lane until the OS call returns.
  const inReadLane = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      restore(readLanes.take(1)).pipe(
        Effect.andThen(Effect.forkDetach(Effect.ensuring(read, readLanes.release(1)))),
        Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
      ),
    ).pipe(Effect.timeout(FILE_READ_TIMEOUT));

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(expandedPath) || isNetworkPath(expandedPath)) return null;
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    // Server state files answer like missing paths, as readFile refuses them.
    if (stat._tag === "None" || (yield* isServerInternalPath(expandedPath))) return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* inReadLane(
        Effect.tryPromise({
          try: async () => {
            const handle = await NodeFSP.open(
              expandedPath,
              NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
            );
            try {
              if (!(await handle.stat()).isFile()) return undefined;
              const buffer = Buffer.alloc(512);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              return fileHeaderMimeType(buffer.subarray(0, bytesRead));
            } finally {
              await handle.close();
            }
          },
          catch: () => undefined,
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  /**
   * `filesystem:read` covers the whole OS account, so a workspace-relative path
   * may follow a link out of the root, and an absolute or `~/` path reads a host
   * file in place. A network path must stay inside the root, since Windows signs
   * in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: WorkspaceReadInput,
  ) {
    const resolveRealpath = yield* Realpath;
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      isNetworkPath(hostPath) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => resolveRealpath(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      return { relativePath: requestedPath, realTargetPath, outsideRoot: false };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => resolveRealpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null, outsideRoot: false };
    }
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await resolveRealpath(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // A link out of the workspace reads like an absolute path would; writes still refuse it.
    const outsideRoot = !isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath);
    if (
      (outsideRoot && isNetworkPath(resolved.realTargetPath)) ||
      (input.canonicalOnly === true &&
        (outsideRoot ||
          path.join(realWorkspaceRoot, target.relativePath) !== resolved.realTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolved.realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
      outsideRoot,
    };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (yield* isServerInternalPath(realTargetPath)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    const read = Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking opens prevent FIFO hangs before stat rejects them; Windows lacks the flag.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY |
              (NodeFS.constants.O_NONBLOCK ?? 0) |
              (input.canonicalOnly === true ? (NodeFS.constants.O_NOFOLLOW ?? 0) : 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          if (handle === null) return absentResult;
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const readLimit = Math.min(
            input.maxBytes ?? PROJECT_READ_FILE_MAX_BYTES,
            WORKSPACE_READ_FILE_HARD_MAX_BYTES,
          );
          const bytesToRead = Math.min(stat.size, readLimit);
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "read",
                  cause,
                }),
            });
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          if (input.canonicalOnly === true) {
            const unchanged = yield* Effect.tryPromise({
              try: async () => {
                const targetAfterRead = await NodeFSP.realpath(realTargetPath);
                const [named, opened] = await Promise.all([
                  NodeFSP.lstat(realTargetPath),
                  handle.stat(),
                ]);
                return (
                  targetAfterRead === realTargetPath &&
                  named.isFile() &&
                  stat.nlink === 1 &&
                  named.nlink === 1 &&
                  named.dev === stat.dev &&
                  named.ino === stat.ino &&
                  opened.size === stat.size &&
                  opened.ctimeMs === stat.ctimeMs &&
                  opened.mtimeMs === stat.mtimeMs
                );
              },
              catch: () =>
                new WorkspaceFilePathEscapeError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedWorkspaceRoot: input.cwd,
                  resolvedPath: realTargetPath,
                }),
            });
            if (!unchanged) {
              return yield* new WorkspaceFilePathEscapeError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedWorkspaceRoot: input.cwd,
                resolvedPath: realTargetPath,
              });
            }
          }
          const fileBytes = buffer.subarray(0, offset);
          const truncated = stat.size > readLimit;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          if (fileBytes.includes(0)) return yield* binaryFileError();
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
            catch: binaryFileError,
          });
          return {
            relativePath: target.relativePath,
            contents,
            byteLength: truncated ? stat.size : offset,
            truncated,
            ...(target.outsideRoot ? { readOnly: true } : {}),
            // A truncated or short read would fingerprint bytes nobody saved, so it is omitted.
            ...(truncated || offset < stat.size ? {} : { sha256: sha256Hex(fileBytes) }),
            mtimeMs: stat.mtimeMs,
          };
        }),
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
    return yield* inReadLane(read).pipe(
      Effect.catchTags({
        TimeoutError: (cause) =>
          Effect.fail(
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "read",
              cause,
            }),
          ),
      }),
    );
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: WorkspaceWriteInput,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (input.canonicalOnly === true &&
        (realWorkspaceRoot !== input.cwd ||
          path.dirname(realWorkspaceRoot) === realWorkspaceRoot ||
          target.relativePath !== input.relativePath ||
          namedTargetPath !== realTargetPath ||
          (yield* isServerInternalPath(realTargetPath)))) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const writeTarget: WriteTarget = {
      cwd: input.cwd,
      relativePath: target.relativePath,
      realTargetPath: target.realTargetPath,
      canonicalOnly: input.canonicalOnly === true,
      ...(input.canonicalOnly === true && input.maxBytes !== undefined
        ? { maxBytes: input.maxBytes }
        : {}),
    };
    const directory = path.dirname(target.realTargetPath);
    if (input.canonicalOnly === true) {
      yield* Effect.tryPromise({
        try: () =>
          input.expectedSha256 === null
            ? makeCanonicalWriteDirectory(writeTarget)
            : assertCanonicalParent(writeTarget),
        catch: (cause) =>
          isCanonicalWriteRefused(cause)
            ? cause
            : writeOperationError(writeTarget, "make-directory", cause, directory),
      });
    } else {
      yield* fileSystem
        .makeDirectory(directory, { recursive: true })
        .pipe(
          Effect.mapError((cause) =>
            writeOperationError(writeTarget, "make-directory", cause, directory),
          ),
        );
    }
    const attempt = <A>(run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => cause as WorkspaceFileSystemError });

    if (input.expectedSha256 === null) {
      const created = yield* attempt(() =>
        createExclusiveFile(writeTarget, Buffer.from(input.contents, "utf8"), 0o666),
      ).pipe(
        Effect.catchTags({
          WorkspaceFileAlreadyExistsError: () =>
            Effect.promise(async () => {
              const actual = await readExistingRevision(writeTarget).catch(() => null);
              return revisionConflict(writeTarget, null, actual?.sha256 ?? null);
            }).pipe(Effect.flatMap(Effect.fail)),
        }),
      );
      yield* workspaceEntries.refresh(input.cwd);
      return { relativePath: target.relativePath, ...created };
    }

    if (typeof input.expectedSha256 === "string") {
      const expectedSha256 = input.expectedSha256;
      const written = yield* attempt(() =>
        casWriteFile(writeTarget, input.contents, expectedSha256, platform),
      );
      return { relativePath: target.relativePath, ...written };
    }

    // Legacy overwrite for callers that predate revisions.
    const replacesFile = yield* fileSystem
      .exists(target.realTargetPath)
      .pipe(Effect.orElseSucceed(() => false));
    // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
    const keepsBom =
      replacesFile &&
      !input.contents.startsWith(UTF8_BOM) &&
      (yield* Effect.promise(() => startsWithUtf8Bom(target.realTargetPath)));
    const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;
    yield* Effect.tryPromise({
      // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
      try: () =>
        NodeFSP.writeFile(target.realTargetPath, contents, {
          flag:
            NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_TRUNC |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
        }),
      catch: (cause) => writeOperationError(writeTarget, "write-file", cause),
    });
    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (!replacesFile) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    const writtenBytes = Buffer.from(contents, "utf8");
    const stat = yield* Effect.tryPromise({
      try: () => NodeFSP.stat(target.realTargetPath),
      catch: (cause) => writeOperationError(writeTarget, "stat", cause),
    });
    return {
      relativePath: target.relativePath,
      sha256: sha256Hex(writtenBytes),
      byteLength: writtenBytes.length,
      mtimeMs: stat.mtimeMs,
    };
  });

  const writeBytes: WorkspaceFileSystem["Service"]["writeBytes"] = Effect.fn(
    "WorkspaceFileSystem.writeBytes",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget({
      cwd: input.cwd,
      relativePath: input.relativePath,
      contents: "",
    });
    const writeTarget: WriteTarget = {
      cwd: input.cwd,
      relativePath: target.relativePath,
      realTargetPath: target.realTargetPath,
    };
    const extension = path.extname(target.realTargetPath).toLowerCase();
    if (!WORKSPACE_IMAGE_EXTENSIONS[input.mimeType].includes(extension)) {
      return yield* new WorkspaceFileExtensionMismatchError({
        workspaceRoot: input.cwd,
        relativePath: target.relativePath,
        mimeType: input.mimeType,
        extension,
      });
    }
    yield* fileSystem
      .makeDirectory(path.dirname(target.realTargetPath), { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          writeOperationError(
            writeTarget,
            "make-directory",
            cause,
            path.dirname(target.realTargetPath),
          ),
        ),
      );
    const created = yield* Effect.tryPromise({
      try: () => createExclusiveFile(writeTarget, input.bytes, 0o666),
      catch: (cause) => cause as WorkspaceFileSystemError,
    });
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath, ...created };
  });

  return WorkspaceFileSystem.of({ getMetadata, readFile, writeFile, writeBytes });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
