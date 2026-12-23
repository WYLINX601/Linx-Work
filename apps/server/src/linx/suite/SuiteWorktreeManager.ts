import {
  ThreadId,
  type LinxFailure,
  type LinxSuiteDelegationMergeStatus,
  type LinxSuiteDelegationWorkspaceMode,
  type LinxSuiteDiscardWorktreeResult,
  type LinxSuiteMergeContextToMainResult,
  type LinxSuiteMergeWorktreeResult,
  type LinxSuiteWorktreeStatusResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../../config.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import {
  suiteContextWorktreeBranch,
  suiteContextWorktreeFolderName,
  suiteWorktreeBranch,
} from "./SuiteWorktree.ts";

interface ContextWorktreeRow {
  readonly project_id: string;
  readonly closed_at: string | null;
  readonly context_worktree_path: string | null;
  readonly context_branch: string | null;
  readonly context_head_sha: string | null;
  readonly write_lease_thread_id: string | null;
  readonly main_workspace_dirty: 0 | 1;
}

interface DelegationRow {
  readonly command_id: string;
  readonly task_id: string;
  readonly child_thread_id: string;
  readonly member_key: string;
  readonly state: string;
  readonly workspace_mode: LinxSuiteDelegationWorkspaceMode;
  readonly base_commit_sha: string | null;
  readonly result_commit_sha: string | null;
  readonly changed_files_json: string | null;
  readonly merge_status: LinxSuiteDelegationMergeStatus;
  readonly worktree_path: string | null;
  readonly worktree_branch: string | null;
}

export interface EnsureContextWorktreeResult {
  readonly worktreePath: string;
  readonly branch: string;
  readonly headSha: string;
  readonly mainWorkspaceDirty: boolean;
  readonly created: boolean;
}

export interface CheckpointWorktreeResult {
  readonly committed: boolean;
  readonly commitSha: string;
  readonly changedFiles: ReadonlyArray<string>;
}

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const storageFailure = failure("launch_failed", "Failed to persist Suite worktree state.");
const unavailableFailure = failure("not_found", "The Suite Context worktree is unavailable.");

const decodeStringArray = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export function parseChangedFilesJson(raw: string | null | undefined): ReadonlyArray<string> {
  if (!raw) return [];
  const parsed = decodeStringArray(raw);
  return parsed._tag === "Some" ? parsed.value : [];
}

function parseMergeTreeConflicts(stdout: string): ReadonlyArray<string> {
  const lines = stdout.split(/\r?\n/u);
  const conflicts: Array<string> = [];
  // First line of `git merge-tree --write-tree --name-only` is the tree OID, followed by
  // conflicting paths until the first blank line.
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim() ?? "";
    if (trimmed === "") break;
    conflicts.push(trimmed);
  }
  return Array.from(new Set(conflicts));
}

export class SuiteWorktreeManager extends Context.Service<
  SuiteWorktreeManager,
  {
    readonly ensureContextWorktree: (input: {
      readonly suiteContextId: string;
      readonly projectRoot: string;
    }) => Effect.Effect<EnsureContextWorktreeResult, LinxFailure>;
    readonly checkpointWorktree: (input: {
      readonly worktreePath: string;
      readonly message: string;
    }) => Effect.Effect<CheckpointWorktreeResult, LinxFailure>;
    readonly acquireWriteLease: (input: {
      readonly suiteContextId: string;
      readonly threadId: ThreadId;
    }) => Effect.Effect<
      { readonly acquired: true } | { readonly acquired: false; readonly holderThreadId: string },
      LinxFailure
    >;
    readonly releaseWriteLease: (input: {
      readonly suiteContextId: string;
      readonly threadId?: ThreadId;
    }) => Effect.Effect<void, LinxFailure>;
    readonly releaseWriteLeaseForChild: (
      childThreadId: ThreadId,
    ) => Effect.Effect<void, LinxFailure>;
    readonly getWorktreeStatus: (
      suiteContextId: string,
    ) => Effect.Effect<LinxSuiteWorktreeStatusResult, LinxFailure>;
    readonly mergeParallelWorktree: (input: {
      readonly suiteContextId: string;
      readonly projectRoot: string;
      readonly taskId: string;
      readonly strategy?: "merge" | "squash";
    }) => Effect.Effect<LinxSuiteMergeWorktreeResult, LinxFailure>;
    readonly discardParallelWorktree: (input: {
      readonly suiteContextId: string;
      readonly projectRoot: string;
      readonly taskId: string;
    }) => Effect.Effect<LinxSuiteDiscardWorktreeResult, LinxFailure>;
    readonly mergeContextToMain: (input: {
      readonly suiteContextId: string;
      readonly projectRoot: string;
      readonly strategy?: "squash" | "merge";
    }) => Effect.Effect<LinxSuiteMergeContextToMainResult, LinxFailure>;
  }
>()("t3/linx/suite/SuiteWorktreeManager") {}

export const layer = Layer.effect(
  SuiteWorktreeManager,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const git = yield* GitVcsDriver;
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ensureLock = yield* Semaphore.make(1);
    // Merge and discard must re-read state after any earlier operation on the same task.
    const integrationLock = yield* Semaphore.make(1);

    const runGit = (
      operation: string,
      cwd: string,
      args: ReadonlyArray<string>,
      allowNonZeroExit = false,
    ) =>
      git
        .execute({
          operation,
          cwd,
          args,
          allowNonZeroExit,
        })
        .pipe(
          Effect.mapError((error) =>
            failure("launch_failed", error.message || `Git operation failed: ${operation}`),
          ),
        );

    const resolveHeadSha = (cwd: string) =>
      runGit("SuiteWorktreeManager.revParseHead", cwd, ["rev-parse", "HEAD"]).pipe(
        Effect.map((result) => result.stdout.trim()),
      );

    const isRegisteredWorktree = Effect.fn("SuiteWorktreeManager.isRegisteredWorktree")(function* (
      projectRoot: string,
      worktreePath: string,
      branch: string,
    ) {
      if (!(yield* fs.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))) {
        return false;
      }
      const listed = yield* runGit(
        "SuiteWorktreeManager.worktreeList",
        projectRoot,
        ["worktree", "list", "--porcelain", "-z"],
        true,
      ).pipe(Effect.option);
      if (listed._tag === "None" || listed.value.exitCode !== 0) return false;
      const realWt = yield* fs
        .realPath(worktreePath)
        .pipe(Effect.orElseSucceed(() => worktreePath));
      return listed.value.stdout.split("\0\0").some((entry) => {
        const fields = entry.split("\0");
        return (
          fields[0] === `worktree ${realWt}` &&
          fields.includes(`branch refs/heads/${branch}`) &&
          !fields.some((field) => field === "prunable" || field.startsWith("prunable "))
        );
      });
    });

    const cleanupParallelCheckout = Effect.fn("SuiteWorktreeManager.cleanupParallelCheckout")(
      function* (projectRoot: string, row: DelegationRow) {
        const worktreePath = row.worktree_path;
        const branch = suiteWorktreeBranch(ThreadId.make(row.child_thread_id));
        if (!worktreePath && !row.worktree_branch) return;
        if (
          !worktreePath ||
          row.worktree_branch !== branch ||
          !(yield* isRegisteredWorktree(projectRoot, worktreePath, branch))
        ) {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              "The task checkout no longer matches its registered branch.",
            ),
          );
        }
        const head = yield* resolveHeadSha(worktreePath);
        if (head !== (row.result_commit_sha ?? row.base_commit_sha)) {
          return yield* Effect.fail(
            failure("revision_conflict", "The task branch advanced after its checkpoint."),
          );
        }
        const status = yield* runGit("SuiteWorktreeManager.checkCleanup", worktreePath, [
          "status",
          "--porcelain",
          "--ignored",
          "--untracked-files=normal",
        ]);
        if (status.stdout.length > 0 || status.stdoutTruncated) {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              "The task checkout has local changes or ignored files. It was preserved.",
            ),
          );
        }
        yield* runGit("SuiteWorktreeManager.removeParallelWorktree", projectRoot, [
          "worktree",
          "remove",
          worktreePath,
        ]);
        yield* runGit("SuiteWorktreeManager.deleteParallelBranch", projectRoot, [
          "update-ref",
          "-d",
          `refs/heads/${branch}`,
          head,
        ]);
      },
    );

    const loadContextRow = (suiteContextId: string) =>
      sql<ContextWorktreeRow>`
        SELECT project_id, closed_at, context_worktree_path, context_branch, context_head_sha, write_lease_thread_id, main_workspace_dirty
        FROM suite_contexts
        WHERE suite_context_id = ${suiteContextId}
      `.pipe(
        Effect.mapError(() => storageFailure),
        Effect.flatMap(([row]) =>
          row === undefined ? Effect.fail(unavailableFailure) : Effect.succeed(row),
        ),
      );

    const checkpointWorktree: SuiteWorktreeManager["Service"]["checkpointWorktree"] = Effect.fn(
      "SuiteWorktreeManager.checkpointWorktree",
    )(function* ({ worktreePath, message }) {
      const status = yield* runGit("SuiteWorktreeManager.checkpointStatus", worktreePath, [
        "status",
        "--porcelain",
      ]);
      if (status.stdout.trim().length === 0) {
        const headSha = yield* resolveHeadSha(worktreePath);
        return { committed: false, commitSha: headSha, changedFiles: [] };
      }
      yield* runGit("SuiteWorktreeManager.checkpointAdd", worktreePath, ["add", "-A"]);
      const diffNames = yield* runGit("SuiteWorktreeManager.checkpointDiffNames", worktreePath, [
        "diff",
        "--cached",
        "--name-only",
        "-z",
      ]);
      const changedFiles = diffNames.stdout
        .split("\0")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      yield* runGit("SuiteWorktreeManager.checkpointCommit", worktreePath, [
        "-c",
        "user.name=Linx Suite",
        "-c",
        "user.email=linx-suite@local",
        "commit",
        "--no-verify",
        "-m",
        message,
      ]);
      const commitSha = yield* resolveHeadSha(worktreePath);
      return { committed: true, commitSha, changedFiles };
    });

    const ensureContextWorktree: SuiteWorktreeManager["Service"]["ensureContextWorktree"] =
      Effect.fn("SuiteWorktreeManager.ensureContextWorktree")((input) =>
        ensureLock.withPermits(1)(
          Effect.gen(function* () {
            const { suiteContextId, projectRoot } = input;
            const row = yield* loadContextRow(suiteContextId);
            if (row.closed_at !== null) {
              return yield* Effect.fail(
                failure(
                  "revision_conflict",
                  "Cannot initialize a worktree for a closed Suite Context.",
                ),
              );
            }
            const realProjectRoot = yield* fs
              .realPath(projectRoot)
              .pipe(Effect.mapError(() => unavailableFailure));
            if (row.context_worktree_path !== null && row.context_branch !== null) {
              if (
                yield* isRegisteredWorktree(
                  realProjectRoot,
                  row.context_worktree_path,
                  row.context_branch,
                )
              ) {
                const headSha = yield* resolveHeadSha(row.context_worktree_path);
                if (headSha !== row.context_head_sha) {
                  yield* sql`
                UPDATE suite_contexts
                SET context_head_sha = ${headSha}
                WHERE suite_context_id = ${suiteContextId}
              `.pipe(Effect.mapError(() => storageFailure));
                }
                return {
                  worktreePath: row.context_worktree_path,
                  branch: row.context_branch,
                  headSha,
                  mainWorkspaceDirty: row.main_workspace_dirty === 1,
                  created: false,
                };
              }
            }

            const dirtyStatus = yield* runGit(
              "SuiteWorktreeManager.mainDirtyCheck",
              realProjectRoot,
              ["status", "--porcelain"],
            );
            const mainWorkspaceDirty = dirtyStatus.stdout.trim().length > 0;
            const headSha = yield* resolveHeadSha(realProjectRoot);
            const branch = row.context_branch ?? suiteContextWorktreeBranch(suiteContextId);

            yield* fs
              .makeDirectory(config.worktreesDir, { recursive: true })
              .pipe(Effect.mapError(() => storageFailure));
            const realWorktreesDir = yield* fs
              .realPath(config.worktreesDir)
              .pipe(Effect.mapError(() => storageFailure));
            const repoSegment = path.basename(realProjectRoot) || "project";
            const parentDir = path.join(realWorktreesDir, repoSegment);
            yield* fs
              .makeDirectory(parentDir, { recursive: true })
              .pipe(Effect.mapError(() => storageFailure));
            const worktreeDir = path.join(
              parentDir,
              suiteContextWorktreeFolderName(suiteContextId),
            );

            if (!(yield* isRegisteredWorktree(realProjectRoot, worktreeDir, branch))) {
              const branchExists = yield* runGit(
                "SuiteWorktreeManager.checkBranch",
                realProjectRoot,
                ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
                true,
              );
              if (branchExists.exitCode === 0) {
                yield* runGit("SuiteWorktreeManager.addExistingBranchWorktree", realProjectRoot, [
                  "worktree",
                  "add",
                  worktreeDir,
                  branch,
                ]);
              } else {
                yield* runGit("SuiteWorktreeManager.addNewBranchWorktree", realProjectRoot, [
                  "worktree",
                  "add",
                  "-b",
                  branch,
                  worktreeDir,
                  headSha,
                ]);
              }
            }
            const canonicalWorktree = yield* fs
              .realPath(worktreeDir)
              .pipe(Effect.mapError(() => unavailableFailure));
            const effectiveHead = yield* resolveHeadSha(canonicalWorktree);
            const updated = yield* sql`
          UPDATE suite_contexts
          SET context_worktree_path = ${canonicalWorktree},
              context_branch = ${branch},
              context_head_sha = ${effectiveHead},
              main_workspace_dirty = ${mainWorkspaceDirty ? 1 : 0}
          WHERE suite_context_id = ${suiteContextId}
            AND (context_worktree_path IS NULL OR context_worktree_path = ${canonicalWorktree})
          RETURNING suite_context_id
        `.pipe(Effect.mapError(() => storageFailure));
            if (updated.length === 0) {
              const winner = yield* loadContextRow(suiteContextId);
              if (winner.context_worktree_path && winner.context_branch) {
                return {
                  worktreePath: winner.context_worktree_path,
                  branch: winner.context_branch,
                  headSha: winner.context_head_sha ?? effectiveHead,
                  mainWorkspaceDirty: winner.main_workspace_dirty === 1,
                  created: false,
                };
              }
              return yield* Effect.fail(storageFailure);
            }
            return {
              worktreePath: canonicalWorktree,
              branch,
              headSha: effectiveHead,
              mainWorkspaceDirty,
              created: true,
            };
          }),
        ),
      );

    const acquireWriteLease: SuiteWorktreeManager["Service"]["acquireWriteLease"] = Effect.fn(
      "SuiteWorktreeManager.acquireWriteLease",
    )(function* ({ suiteContextId, threadId }) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* sql<{ readonly write_lease_thread_id: string | null }>`
              SELECT write_lease_thread_id FROM suite_contexts WHERE suite_context_id = ${suiteContextId}
            `;
            if (row === undefined) return yield* Effect.fail(unavailableFailure);
            if (row.write_lease_thread_id !== null && row.write_lease_thread_id !== threadId) {
              return { acquired: false as const, holderThreadId: row.write_lease_thread_id };
            }
            yield* sql`
              UPDATE suite_contexts
              SET write_lease_thread_id = ${threadId}
              WHERE suite_context_id = ${suiteContextId}
            `;
            return { acquired: true as const };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storageFailure)));
    });

    const releaseWriteLease: SuiteWorktreeManager["Service"]["releaseWriteLease"] = Effect.fn(
      "SuiteWorktreeManager.releaseWriteLease",
    )(function* ({ suiteContextId, threadId }) {
      yield* (
        threadId === undefined
          ? sql`UPDATE suite_contexts SET write_lease_thread_id = NULL WHERE suite_context_id = ${suiteContextId}`
          : sql`
            UPDATE suite_contexts
            SET write_lease_thread_id = NULL
            WHERE suite_context_id = ${suiteContextId} AND write_lease_thread_id = ${threadId}
          `
      ).pipe(Effect.mapError(() => storageFailure));
    });

    const releaseWriteLeaseForChild: SuiteWorktreeManager["Service"]["releaseWriteLeaseForChild"] =
      Effect.fn("SuiteWorktreeManager.releaseWriteLeaseForChild")(function* (childThreadId) {
        yield* sql`
          UPDATE suite_contexts
          SET write_lease_thread_id = NULL
          WHERE write_lease_thread_id = ${childThreadId}
        `.pipe(Effect.mapError(() => storageFailure));
      });

    const getWorktreeStatus: SuiteWorktreeManager["Service"]["getWorktreeStatus"] = Effect.fn(
      "SuiteWorktreeManager.getWorktreeStatus",
    )(function* (suiteContextId) {
      const ctx = yield* loadContextRow(suiteContextId);
      const rows = yield* sql<DelegationRow>`
        SELECT command_id, task_id, child_thread_id, member_key, state, workspace_mode,
               base_commit_sha, result_commit_sha, changed_files_json, merge_status,
               worktree_path, worktree_branch
        FROM suite_v2_delegations
        WHERE suite_context_id = ${suiteContextId}
        ORDER BY created_at ASC
      `.pipe(Effect.mapError(() => storageFailure));
      return {
        suiteContextId,
        contextWorktreePath: ctx.context_worktree_path,
        contextBranch: ctx.context_branch,
        contextHeadSha: ctx.context_head_sha,
        writeLeaseThreadId:
          ctx.write_lease_thread_id === null ? null : ThreadId.make(ctx.write_lease_thread_id),
        mainWorkspaceDirty: ctx.main_workspace_dirty === 1,
        delegations: rows.map((row) => ({
          taskId: row.task_id,
          childThreadId: ThreadId.make(row.child_thread_id),
          memberKey: row.member_key,
          state: row.state,
          workspaceMode: row.workspace_mode,
          baseCommitSha: row.base_commit_sha,
          resultCommitSha: row.result_commit_sha,
          mergeStatus: row.merge_status,
          changedFiles: [...parseChangedFilesJson(row.changed_files_json)],
          worktreePath: row.worktree_path,
          worktreeBranch: row.worktree_branch,
        })),
      };
    });

    const mergeParallelWorktree: SuiteWorktreeManager["Service"]["mergeParallelWorktree"] =
      Effect.fn("SuiteWorktreeManager.mergeParallelWorktree")(function* ({
        suiteContextId,
        projectRoot,
        taskId,
        strategy = "merge",
      }) {
        const [row] = yield* sql<DelegationRow>`
          SELECT command_id, task_id, child_thread_id, member_key, state, workspace_mode,
                 base_commit_sha, result_commit_sha, changed_files_json, merge_status,
                 worktree_path, worktree_branch
          FROM suite_v2_delegations
          WHERE suite_context_id = ${suiteContextId} AND task_id = ${taskId}
        `.pipe(Effect.mapError(() => storageFailure));
        if (row === undefined) {
          return yield* Effect.fail(
            failure("not_found", `Delegated task ${taskId} was not found in this Suite Context.`),
          );
        }
        if (row.workspace_mode !== "parallel") {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              `Delegated task ${taskId} is not a parallel worktree task.`,
            ),
          );
        }
        if (row.state !== "released") {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              `Delegated task ${taskId} has not settled yet (state=${row.state}).`,
            ),
          );
        }
        if (row.merge_status === "merged" || row.merge_status === "discarded") {
          return {
            status: "noop" as const,
            taskId,
            targetBranch: (yield* loadContextRow(suiteContextId)).context_branch,
            commitSha: null,
            conflictingFiles: [],
            summary: `Task ${taskId} was already ${row.merge_status}.`,
          };
        }
        if (row.result_commit_sha === null) {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              `Delegated task ${taskId} has no checkpoint commit to merge.`,
            ),
          );
        }

        const ctx = yield* ensureContextWorktree({ suiteContextId, projectRoot });
        const mergeLeaseId = ThreadId.make(`suite:merge:${taskId}`);
        const lease = yield* acquireWriteLease({ suiteContextId, threadId: mergeLeaseId });
        if (!lease.acquired) {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              `Shared Suite worktree is currently locked by ${lease.holderThreadId}; retry merge after it completes.`,
            ),
          );
        }

        return yield* Effect.gen(function* () {
          const pre = yield* checkpointWorktree({
            worktreePath: ctx.worktreePath,
            message: `linx(suite): checkpoint before merging ${row.member_key} (${taskId})`,
          });
          if (pre.committed) {
            yield* sql`
              UPDATE suite_contexts SET context_head_sha = ${pre.commitSha} WHERE suite_context_id = ${suiteContextId}
            `.pipe(Effect.mapError(() => storageFailure));
          }
          const ctxHead = pre.commitSha;
          const ancestor = yield* runGit(
            "SuiteWorktreeManager.isAncestorParallel",
            ctx.worktreePath,
            ["merge-base", "--is-ancestor", row.result_commit_sha!, ctxHead],
            true,
          );
          if (ancestor.exitCode === 0) {
            yield* sql`
              UPDATE suite_v2_delegations
              SET merge_status = 'merged', updated_at = ${DateTime.formatIso(yield* DateTime.now)}
              WHERE command_id = ${row.command_id}
            `.pipe(Effect.mapError(() => storageFailure));
            yield* cleanupParallelCheckout(projectRoot, row).pipe(Effect.ignore);
            return {
              status: "noop" as const,
              taskId,
              targetBranch: ctx.branch,
              commitSha: ctxHead,
              conflictingFiles: [],
              summary: `Parallel task ${row.member_key} (${taskId}) has no unmerged changes.`,
            };
          }

          const mergeTree = yield* runGit(
            "SuiteWorktreeManager.mergeTreeParallel",
            ctx.worktreePath,
            ["merge-tree", "--write-tree", "--name-only", ctxHead, row.result_commit_sha!],
            true,
          );
          if (mergeTree.exitCode === 1) {
            const conflictingFiles = parseMergeTreeConflicts(mergeTree.stdout);
            yield* sql`
              UPDATE suite_v2_delegations
              SET merge_status = 'conflict', updated_at = ${DateTime.formatIso(yield* DateTime.now)}
              WHERE command_id = ${row.command_id}
            `.pipe(Effect.mapError(() => storageFailure));
            return {
              status: "conflict" as const,
              taskId,
              targetBranch: ctx.branch,
              commitSha: null,
              conflictingFiles: [...conflictingFiles],
              summary: `Merge conflict detected with ${ctx.branch} in ${conflictingFiles.join(", ") || "unknown files"}. Parallel worktree preserved at ${row.worktree_path ?? row.worktree_branch ?? taskId}.`,
            };
          }
          if (mergeTree.exitCode !== 0) {
            return yield* Effect.fail(
              failure("launch_failed", mergeTree.stderr || "git merge-tree failed."),
            );
          }

          if (strategy === "squash") {
            yield* runGit("SuiteWorktreeManager.mergeSquashParallel", ctx.worktreePath, [
              "merge",
              "--squash",
              row.result_commit_sha!,
            ]);
            const cachedEmpty = yield* runGit(
              "SuiteWorktreeManager.squashParallelDiffCached",
              ctx.worktreePath,
              ["diff", "--cached", "--quiet"],
              true,
            );
            if (cachedEmpty.exitCode === 0) {
              yield* sql`
                UPDATE suite_v2_delegations
                SET merge_status = 'merged', updated_at = ${DateTime.formatIso(yield* DateTime.now)}
                WHERE command_id = ${row.command_id}
              `.pipe(Effect.mapError(() => storageFailure));
              yield* cleanupParallelCheckout(projectRoot, row).pipe(Effect.ignore);
              return {
                status: "noop" as const,
                taskId,
                targetBranch: ctx.branch,
                commitSha: ctxHead,
                conflictingFiles: [],
                summary: `Parallel task ${row.member_key} (${taskId}) produced no net diff against ${ctx.branch}.`,
              };
            }
            yield* runGit("SuiteWorktreeManager.commitSquashParallel", ctx.worktreePath, [
              "-c",
              "user.name=Linx Suite",
              "-c",
              "user.email=linx-suite@local",
              "commit",
              "--no-verify",
              "-m",
              `linx(suite): merge ${row.member_key} (${taskId})`,
            ]);
          } else {
            yield* runGit("SuiteWorktreeManager.mergeNoFfParallel", ctx.worktreePath, [
              "-c",
              "user.name=Linx Suite",
              "-c",
              "user.email=linx-suite@local",
              "merge",
              "--no-ff",
              "--no-edit",
              "-m",
              `linx(suite): merge ${row.member_key} (${taskId})`,
              row.result_commit_sha!,
            ]);
          }
          const newHead = yield* resolveHeadSha(ctx.worktreePath);
          yield* sql`
            UPDATE suite_contexts SET context_head_sha = ${newHead} WHERE suite_context_id = ${suiteContextId}
          `.pipe(Effect.mapError(() => storageFailure));
          yield* sql`
            UPDATE suite_v2_delegations
            SET merge_status = 'merged', updated_at = ${DateTime.formatIso(yield* DateTime.now)}
            WHERE command_id = ${row.command_id}
          `.pipe(Effect.mapError(() => storageFailure));
          const cleaned = yield* cleanupParallelCheckout(projectRoot, row).pipe(Effect.isSuccess);
          return {
            status: "merged" as const,
            taskId,
            targetBranch: ctx.branch,
            commitSha: newHead,
            conflictingFiles: [],
            summary: `Merged ${row.member_key} (${taskId}) into ${ctx.branch} at ${newHead.slice(0, 8)} ${cleaned ? "and removed the parallel worktree." : "but cleanup needs attention. Check the task checkout and branch."}`,
          };
        }).pipe(
          Effect.ensuring(
            releaseWriteLease({ suiteContextId, threadId: mergeLeaseId }).pipe(Effect.ignore),
          ),
        );
      }, integrationLock.withPermits(1));

    const discardParallelWorktree: SuiteWorktreeManager["Service"]["discardParallelWorktree"] =
      Effect.fn("SuiteWorktreeManager.discardParallelWorktree")(function* ({
        suiteContextId,
        projectRoot,
        taskId,
      }) {
        const [row] = yield* sql<DelegationRow>`
          SELECT command_id, task_id, child_thread_id, member_key, state, workspace_mode,
                 base_commit_sha, result_commit_sha, changed_files_json, merge_status,
                 worktree_path, worktree_branch
          FROM suite_v2_delegations
          WHERE suite_context_id = ${suiteContextId} AND task_id = ${taskId}
        `.pipe(Effect.mapError(() => storageFailure));
        if (row === undefined) {
          return yield* Effect.fail(
            failure("not_found", `Delegated task ${taskId} was not found.`),
          );
        }
        if (row.workspace_mode !== "parallel") {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              `Delegated task ${taskId} is not a parallel worktree task.`,
            ),
          );
        }
        if (row.state !== "released" && row.state !== "failed") {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              `Cannot discard parallel task ${taskId} while still ${row.state}.`,
            ),
          );
        }
        if (row.merge_status === "discarded") {
          return { taskId, discarded: false };
        }
        if (row.merge_status === "merged") {
          return yield* Effect.fail(
            failure("revision_conflict", `Parallel task ${taskId} was already merged.`),
          );
        }
        yield* cleanupParallelCheckout(projectRoot, row);
        yield* sql`
          UPDATE suite_v2_delegations
          SET merge_status = 'discarded', updated_at = ${DateTime.formatIso(yield* DateTime.now)}
          WHERE command_id = ${row.command_id}
        `.pipe(Effect.mapError(() => storageFailure));
        return { taskId, discarded: true };
      }, integrationLock.withPermits(1));

    const mergeContextToMain: SuiteWorktreeManager["Service"]["mergeContextToMain"] = Effect.fn(
      "SuiteWorktreeManager.mergeContextToMain",
    )(function* ({ suiteContextId, projectRoot, strategy = "squash" }) {
      const mergeMainLeaseId = ThreadId.make(`suite:merge-main:${suiteContextId}`);
      const lease = yield* acquireWriteLease({ suiteContextId, threadId: mergeMainLeaseId });
      if (!lease.acquired) {
        return yield* Effect.fail(
          failure(
            "revision_conflict",
            `Cannot merge to main while ${lease.holderThreadId} holds the Suite write lease.`,
          ),
        );
      }

      return yield* Effect.gen(function* () {
        const ctx = yield* loadContextRow(suiteContextId);
        const mainBranchResult = yield* runGit(
          "SuiteWorktreeManager.mainBranch",
          projectRoot,
          ["symbolic-ref", "--quiet", "--short", "HEAD"],
          true,
        );
        const targetBranch =
          mainBranchResult.exitCode === 0 ? mainBranchResult.stdout.trim() : null;
        if (
          ctx.context_worktree_path === null ||
          ctx.context_branch === null ||
          !(yield* isRegisteredWorktree(projectRoot, ctx.context_worktree_path, ctx.context_branch))
        ) {
          return {
            status: "noop" as const,
            targetBranch,
            sourceBranch: ctx.context_branch,
            commitSha: null,
            conflictingFiles: [],
            summary: "No Suite integration worktree has been created for this context.",
          };
        }

        if (!targetBranch) {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              "Check out a branch in the main workspace before merging.",
            ),
          );
        }
        const cp = yield* checkpointWorktree({
          worktreePath: ctx.context_worktree_path,
          message: `linx(suite): checkpoint before merging ${ctx.context_branch} to main`,
        });
        yield* sql`
          UPDATE suite_contexts SET context_head_sha = ${cp.commitSha} WHERE suite_context_id = ${suiteContextId}
        `.pipe(Effect.mapError(() => storageFailure));

        const mainStatus = yield* runGit("SuiteWorktreeManager.mainStatus", projectRoot, [
          "status",
          "--porcelain",
        ]);
        if (mainStatus.stdout.trim().length > 0) {
          return {
            status: "dirty-main" as const,
            targetBranch,
            sourceBranch: ctx.context_branch,
            commitSha: null,
            conflictingFiles: [],
            summary:
              "The main workspace has uncommitted changes. Commit or stash them before merging Suite changes.",
          };
        }

        const mainHeadSha = yield* resolveHeadSha(projectRoot);
        const ancestor = yield* runGit(
          "SuiteWorktreeManager.isAncestorMain",
          projectRoot,
          ["merge-base", "--is-ancestor", cp.commitSha, mainHeadSha],
          true,
        );
        if (ancestor.exitCode === 0) {
          return {
            status: "noop" as const,
            targetBranch,
            sourceBranch: ctx.context_branch,
            commitSha: mainHeadSha,
            conflictingFiles: [],
            summary: `All commits from ${ctx.context_branch} are already included in ${targetBranch ?? "HEAD"}.`,
          };
        }

        const mergeTree = yield* runGit(
          "SuiteWorktreeManager.mergeTreeMain",
          projectRoot,
          ["merge-tree", "--write-tree", "--name-only", mainHeadSha, cp.commitSha],
          true,
        );
        if (mergeTree.exitCode === 1) {
          const conflictingFiles = parseMergeTreeConflicts(mergeTree.stdout);
          return {
            status: "conflict" as const,
            targetBranch,
            sourceBranch: ctx.context_branch,
            commitSha: null,
            conflictingFiles: [...conflictingFiles],
            summary: `Merge conflict with ${targetBranch ?? "main"} in ${conflictingFiles.join(", ") || "unknown files"}. Main workspace was left untouched.`,
          };
        }
        if (mergeTree.exitCode !== 0) {
          return yield* Effect.fail(
            failure("launch_failed", mergeTree.stderr || "git merge-tree failed."),
          );
        }

        if (strategy === "squash") {
          yield* runGit("SuiteWorktreeManager.mergeMainSquash", projectRoot, [
            "merge",
            "--squash",
            cp.commitSha,
          ]);
          const cachedEmpty = yield* runGit(
            "SuiteWorktreeManager.squashMainDiffCached",
            projectRoot,
            ["diff", "--cached", "--quiet"],
            true,
          );
          if (cachedEmpty.exitCode === 0) {
            return {
              status: "noop" as const,
              targetBranch,
              sourceBranch: ctx.context_branch,
              commitSha: mainHeadSha,
              conflictingFiles: [],
              summary: `All changes from ${ctx.context_branch} are already present on ${targetBranch ?? "HEAD"}.`,
            };
          }
          yield* runGit("SuiteWorktreeManager.commitMainSquash", projectRoot, [
            "-c",
            "user.name=Linx Suite",
            "-c",
            "user.email=linx-suite@local",
            "commit",
            "--no-verify",
            "-m",
            `linx(suite): merge ${ctx.context_branch}`,
          ]);
        } else {
          yield* runGit("SuiteWorktreeManager.mergeMainNoFf", projectRoot, [
            "-c",
            "user.name=Linx Suite",
            "-c",
            "user.email=linx-suite@local",
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            `linx(suite): merge ${ctx.context_branch}`,
            cp.commitSha,
          ]);
        }
        const newMainHead = yield* resolveHeadSha(projectRoot);
        return {
          status: "merged" as const,
          targetBranch,
          sourceBranch: ctx.context_branch,
          commitSha: newMainHead,
          conflictingFiles: [],
          summary: `Merged ${ctx.context_branch} into ${targetBranch ?? "HEAD"} at ${newMainHead.slice(0, 8)}.`,
        };
      }).pipe(
        Effect.ensuring(
          releaseWriteLease({ suiteContextId, threadId: mergeMainLeaseId }).pipe(Effect.ignore),
        ),
      );
    }, integrationLock.withPermits(1));

    return SuiteWorktreeManager.of({
      ensureContextWorktree,
      checkpointWorktree,
      acquireWriteLease,
      releaseWriteLease,
      releaseWriteLeaseForChild,
      getWorktreeStatus,
      mergeParallelWorktree,
      discardParallelWorktree,
      mergeContextToMain,
    });
  }),
);
