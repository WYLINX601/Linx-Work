// @effect-diagnostics nodeBuiltinImport:off - deterministic Suite workspace branch from a thread ID.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { ThreadId } from "@t3tools/contracts";
import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";

export function suiteWorktreeBranch(threadId: ThreadId): string {
  return `linx/suite-${NodeCrypto.createHash("sha256").update(threadId).digest("hex")}`;
}

export function suiteContextWorktreeBranch(suiteContextId: string): string {
  return `linx/suite-ctx-${NodeCrypto.createHash("sha256").update(suiteContextId).digest("hex")}`;
}

export function suiteContextWorktreeFolderName(suiteContextId: string): string {
  return `linx-suite-ctx-${NodeCrypto.createHash("sha256").update(suiteContextId).digest("hex").slice(0, 16)}`;
}

export function isAllowedSuiteWorktreeBranch(
  branch: string | null | undefined,
  threadId: ThreadId,
  contextBranch: string | null | undefined,
): boolean {
  if (branch == null || branch === "") return false;
  return (
    branch === suiteWorktreeBranch(threadId) || (contextBranch != null && branch === contextBranch)
  );
}

export function suiteWorktreeStrategy(threadId: ThreadId) {
  return {
    type: "worktree" as const,
    baseRef: "HEAD",
    branch: suiteWorktreeBranch(threadId),
    repositories: [],
  };
}

export function suiteParallelWorktreeStrategy(threadId: ThreadId, baseRef: string) {
  return {
    type: "worktree" as const,
    baseRef,
    branch: suiteWorktreeBranch(threadId),
    startFromOrigin: false as const,
    repositories: [],
  };
}

export function isSuiteWorktreeFile(relativePath: string): boolean {
  return !relativePath.split("/").some((part) => part.toLowerCase() === ".git");
}

/** Validate canonical project and worktree locations before Git or the runtime uses either. */
export const isSafeSuiteWorktreeLocation = Effect.fnUntraced(function* (
  candidate: string,
  projectRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    path.dirname(candidate) === candidate ||
    isWithinRoot(path, candidate, projectRoot) ||
    isWithinRoot(path, projectRoot, candidate)
  ) {
    return false;
  }
  const tempLocations = yield* Effect.forEach([NodeOS.tmpdir(), "/tmp", "/var/tmp"], (temp) =>
    fs.realPath(temp).pipe(Effect.option),
  );
  return !tempLocations.some((temp) =>
    Option.exists(temp, (root) => isWithinRoot(path, candidate, root)),
  );
});
