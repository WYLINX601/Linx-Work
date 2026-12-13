// @effect-diagnostics nodeBuiltinImport:off - resource storage owns fsync and atomic link semantics.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as PlatformError from "effect/PlatformError";

import { LinxResourcePathError, LinxStorageError } from "./Errors.ts";

const isResourcePathError = Schema.is(LinxResourcePathError);
const KIND_PATTERN = /^[a-z0-9-]+$/;
const EXTENSION_PATTERN = /^[a-z0-9]{1,10}$/;
const RELATIVE_PATH_PATTERN =
  /^([a-z0-9-]+)\/([0-9a-f]{2})\/([0-9a-f]{64})(?:\.([a-z0-9]{1,10}))?$/;

const suiteResourceKinds = ["suite-context-references", "suite-drafts", "suite-manual"] as const;

const isCanonicalSuiteResource = (relativePath: string) => {
  const match = RELATIVE_PATH_PATTERN.exec(relativePath);
  return (
    match !== null &&
    suiteResourceKinds.some((kind) => kind === match[1]) &&
    match[2] === match[3]?.slice(0, 2) &&
    match[4] === undefined
  );
};

const retentionFailure = (operation: "read" | "write") =>
  new LinxStorageError({ operation, entity: "Suite resource retention", category: "filesystem" });

type ResourceError = LinxResourcePathError | PlatformError.PlatformError;

export class LinxResourceStore extends Context.Service<
  LinxResourceStore,
  {
    readonly put: (input: {
      readonly kind: string;
      readonly bytes: Uint8Array;
      readonly extension?: string;
    }) => Effect.Effect<{ readonly relativePath: string; readonly sha256: string }, ResourceError>;
    readonly read: (
      relativePath: string,
      expectedBytes?: number,
      maxBytes?: number,
    ) => Effect.Effect<Uint8Array, ResourceError>;
    readonly listSuiteResources: () => Effect.Effect<ReadonlyArray<string>, LinxStorageError>;
    readonly removeSuiteResource: (
      relativePath: string,
      markedAtMillis: number,
    ) => Effect.Effect<void, LinxStorageError>;
  }
>()("t3/linx/persistence/LinxResourceStore") {}

const failPath = (operation: "put" | "read", category: string) =>
  new LinxResourcePathError({ operation, category });

const resolveInside = (root: string, relativePath: string): string | null => {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\")
  ) {
    return null;
  }
  const absolute = NodePath.resolve(root, relativePath);
  return absolute.startsWith(`${root}${NodePath.sep}`) ? absolute : null;
};

const sha256 = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const fsyncFile = (filePath: string): void => {
  const descriptor = NodeFS.openSync(filePath, "r");
  try {
    NodeFS.fsyncSync(descriptor);
  } finally {
    NodeFS.closeSync(descriptor);
  }
};

export const layer = (resourceDir: string) =>
  Layer.effect(
    LinxResourceStore,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = NodePath.resolve(resourceDir);

      const assertDirectory = (directory: string, operation: "put" | "read") =>
        Effect.try({
          try: () => NodeFS.lstatSync(directory).isDirectory(),
          catch: () => failPath(operation, "missing-directory"),
        }).pipe(
          Effect.flatMap((valid) =>
            valid ? Effect.void : Effect.fail(failPath(operation, "not-a-directory")),
          ),
        );

      const put = Effect.fn("LinxResourceStore.put")(function* (input: {
        readonly kind: string;
        readonly bytes: Uint8Array;
        readonly extension?: string;
      }) {
        if (!KIND_PATTERN.test(input.kind)) return yield* failPath("put", "invalid-kind");
        const extension = input.extension?.replace(/^\./, "").toLowerCase();
        if (extension !== undefined && !EXTENSION_PATTERN.test(extension)) {
          return yield* failPath("put", "invalid-extension");
        }
        const hash = sha256(input.bytes);
        const suffix = extension === undefined ? "" : `.${extension}`;
        const relativePath = `${input.kind}/${hash.slice(0, 2)}/${hash}${suffix}`;
        const absolute = resolveInside(root, relativePath);
        if (absolute === null) return yield* failPath("put", "path-escape");

        yield* assertDirectory(root, "put");
        const kindDir = path.join(root, input.kind);
        const shardDir = path.dirname(absolute);
        for (const directory of [kindDir, shardDir]) {
          yield* fileSystem.makeDirectory(directory, { recursive: true });
          yield* assertDirectory(directory, "put");
        }
        const verifyExistingBytes = Effect.gen(function* () {
          const existing = yield* read(relativePath);
          if (Buffer.compare(existing, input.bytes) !== 0) {
            return yield* failPath("put", "hash-collision");
          }
        });
        if (yield* fileSystem.exists(absolute)) {
          yield* verifyExistingBytes;
          return { relativePath, sha256: hash };
        }

        const partPath = `${absolute}.${NodeCrypto.randomUUID()}.part`;
        const write = Effect.gen(function* () {
          yield* fileSystem.writeFile(partPath, input.bytes, { mode: 0o600 });
          yield* Effect.try({
            try: () => fsyncFile(partPath),
            catch: () => failPath("put", "fsync-failed"),
          });
          const linked = yield* fileSystem.link(partPath, absolute).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!linked) yield* verifyExistingBytes;
          return { relativePath, sha256: hash };
        });
        return yield* write.pipe(
          Effect.ensuring(fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)),
        );
      });

      const read = Effect.fn("LinxResourceStore.read")(function* (
        relativePath: string,
        expectedBytes?: number,
        maxBytes?: number,
      ) {
        const match = RELATIVE_PATH_PATTERN.exec(relativePath);
        if (match === null || match[2] !== match[3]?.slice(0, 2)) {
          return yield* failPath("read", "invalid-path");
        }
        const absolute = resolveInside(root, relativePath);
        if (absolute === null) return yield* failPath("read", "path-escape");

        return yield* Effect.tryPromise({
          try: async () => {
            const fs = NodeFS.promises;
            const rootStat = await fs.lstat(root);
            if (!rootStat.isDirectory()) throw failPath("read", "not-a-directory");
            const realRoot = await fs.realpath(root);
            const expected = NodePath.resolve(realRoot, relativePath);
            const assertRoot = async () => {
              const stat = await fs.lstat(realRoot);
              const original = await fs.lstat(root);
              if (
                [stat, original].some(
                  (dir) =>
                    !dir.isDirectory() || dir.dev !== rootStat.dev || dir.ino !== rootStat.ino,
                )
              ) {
                throw failPath("read", "root-changed");
              }
            };
            await assertRoot();
            const assertPath = async () => {
              const stat = await fs.lstat(expected);
              if (!stat.isFile() || (await fs.realpath(absolute)) !== expected) {
                throw failPath("read", "symlink-or-nonregular-file");
              }
              return stat;
            };
            const before = await assertPath();
            if (maxBytes !== undefined && before.size > maxBytes)
              throw failPath("read", "size-limit");
            if (expectedBytes !== undefined && before.size !== expectedBytes) {
              throw failPath("read", "size-mismatch");
            }
            const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
            const handle = await fs.open(
              expected,
              O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0),
            );
            try {
              const sameFile = (stat: NodeFS.Stats) =>
                stat.isFile() &&
                stat.dev === before.dev &&
                stat.ino === before.ino &&
                stat.size === before.size &&
                // The publishing writer can still unlink its temporary hard link, changing ctime.
                stat.mtimeMs === before.mtimeMs;
              if (!sameFile(await handle.stat())) throw failPath("read", "file-changed");
              const bytes = Buffer.alloc(before.size);
              let offset = 0;
              while (offset < bytes.length) {
                const { bytesRead } = await handle.read(
                  bytes,
                  offset,
                  bytes.length - offset,
                  offset,
                );
                if (bytesRead === 0) break;
                offset += bytesRead;
              }
              await assertRoot();
              if (
                offset !== bytes.length ||
                !sameFile(await handle.stat()) ||
                !sameFile(await assertPath())
              ) {
                throw failPath("read", "file-changed");
              }
              if (sha256(bytes) !== match[3]) throw failPath("read", "hash-mismatch");
              return bytes;
            } finally {
              await handle.close();
            }
          },
          catch: (error) => (isResourcePathError(error) ? error : failPath("read", "unreadable")),
        });
      });

      const listSuiteResources = Effect.fn("LinxResourceStore.listSuiteResources")(() =>
        Effect.tryPromise({
          try: async () => {
            const fs = NodeFS.promises;
            const rootStat = await fs.lstat(root);
            if (!rootStat.isDirectory()) return [];
            const canonicalRoot = await fs.realpath(root);
            if (canonicalRoot === NodePath.parse(canonicalRoot).root) return [];
            const directory = async (absolute: string) => {
              const actual = await fs.realpath(absolute).catch((cause: NodeJS.ErrnoException) => {
                if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return null;
                throw cause;
              });
              if (actual !== absolute || !(await fs.lstat(absolute)).isDirectory()) return [];
              return fs.readdir(absolute, { withFileTypes: true });
            };
            const paths: string[] = [];
            for (const kind of suiteResourceKinds) {
              const kindPath = NodePath.join(canonicalRoot, kind);
              for (const shard of await directory(kindPath)) {
                if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue;
                const shardPath = NodePath.join(kindPath, shard.name);
                for (const file of await directory(shardPath)) {
                  const relative = `${kind}/${shard.name}/${file.name}`;
                  if (file.isFile() && isCanonicalSuiteResource(relative)) paths.push(relative);
                }
              }
            }
            return paths;
          },
          catch: () => retentionFailure("read"),
        }),
      );

      const removeSuiteResource = Effect.fn("LinxResourceStore.removeSuiteResource")(
        (relativePath: string, markedAtMillis: number) =>
          Effect.try({
            try: () => {
              if (!isCanonicalSuiteResource(relativePath) || !Number.isFinite(markedAtMillis))
                return;
              const stat = (absolute: string) =>
                NodeFS.lstatSync(absolute, { throwIfNoEntry: false });
              const rootStat = stat(root);
              if (rootStat?.isDirectory() !== true) return;
              const canonicalRoot = NodeFS.realpathSync(root);
              if (canonicalRoot === NodePath.parse(canonicalRoot).root) return;
              const absolute = resolveInside(canonicalRoot, relativePath);
              if (absolute === null) return;
              const shard = NodePath.dirname(absolute);
              const kind = NodePath.dirname(shard);
              if (stat(kind)?.isDirectory() !== true || stat(shard)?.isDirectory() !== true) return;
              const file = stat(absolute);
              if (
                file?.isFile() !== true ||
                file.ctimeMs > markedAtMillis ||
                NodeFS.realpathSync(NodePath.join(root, relativePath)) !== absolute
              )
                return;
              const currentRoot = stat(root);
              if (
                currentRoot?.isDirectory() !== true ||
                currentRoot.dev !== rootStat.dev ||
                currentRoot.ino !== rootStat.ino
              )
                return;
              NodeFS.unlinkSync(absolute);
            },
            catch: () => retentionFailure("write"),
          }),
      );

      return LinxResourceStore.of({ put, read, listSuiteResources, removeSuiteResource });
    }),
  );
