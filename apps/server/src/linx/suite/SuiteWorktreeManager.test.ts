import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { makeIsManagedWorktreePath } from "../../worktreesDirectory.ts";
import { layer as linxSqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import {
  layer as suiteWorktreeManagerLayer,
  SuiteWorktreeManager,
} from "./SuiteWorktreeManager.ts";
import { suiteWorktreeBranch } from "./SuiteWorktree.ts";

const makeLayer = (worktreesBaseDir: string) => {
  const baseDeps = Layer.mergeAll(
    NodeCrypto.layer,
    ServerSettings.layerTest({}),
    ServerConfig.layerTest(process.cwd(), worktreesBaseDir),
    linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer)),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const gitLayer = GitVcsDriver.layer.pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(baseDeps),
  );
  return suiteWorktreeManagerLayer.pipe(Layer.provideMerge(gitLayer));
};

const setupGitRepo = Effect.fn("SuiteWorktreeManagerTest.setupGitRepo")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  yield* fs.makeDirectory(root, { recursive: true });
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "test.git", cwd, args });
  yield* run(root, "init", "-b", "main");
  yield* fs.writeFileString(path.join(root, "README.md"), "base line\n");
  yield* run(root, "add", ".");
  yield* run(
    root,
    "-c",
    "user.name=Tester",
    "-c",
    "user.email=tester@local",
    "commit",
    "-m",
    "initial commit",
  );
  return run;
});

const insertContextRow = Effect.fn("SuiteWorktreeManagerTest.insertContextRow")(function* (
  suiteContextId: string,
) {
  const sql = yield* LinxSqlClient;
  yield* sql`
    INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
    VALUES ('snap-1', 'exp-1', 1, '{}', 'ehash-1', '2026-12-15T00:00:00Z')
    ON CONFLICT(snapshot_id) DO NOTHING
  `;
  yield* sql`
    INSERT INTO suite_definitions (suite_id, name, current_revision, created_at, updated_at)
    VALUES ('suite-1', 'Suite 1', 1, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
  `;
  yield* sql`
    INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
    VALUES ('ssnap-1', 'suite-1', 1, '{}', 'hash-1', '2026-12-15T00:00:00Z')
  `;
  yield* sql`
    INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, created_at)
    VALUES (${suiteContextId}, 'env-1', 'proj-1', 'owner-1', 'ssnap-1', '{"kind":"project"}', '2026-12-15T00:00:00Z')
  `;
});

it.effect(
  "lazily creates a clean ctx-wt flagged mainWorkspaceDirty=true and enforces single-writer lease",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-suite-wt-mgr-" }),
        );
        const repoRoot = path.join(tmp, "repo");
        const homeBase = path.join(tmp, "home");

        return yield* Effect.gen(function* () {
          yield* runLinxMigrations;
          const run = yield* setupGitRepo(repoRoot);
          const mgr = yield* SuiteWorktreeManager;
          const isManaged = yield* makeIsManagedWorktreePath;
          yield* insertContextRow("sctx_serial_test");

          // Dirty the main workspace before escalating Suite to writable (Policy A).
          yield* fs.writeFileString(path.join(repoRoot, "uncommitted.txt"), "dirty main\n");

          const first = yield* mgr.ensureContextWorktree({
            suiteContextId: "sctx_serial_test",
            projectRoot: repoRoot,
          });
          assert.isTrue(first.created);
          assert.isTrue(first.mainWorkspaceDirty);
          assert.isTrue(yield* isManaged(first.worktreePath));
          // Policy A: dirty edits stay in main and do not leak into ctx-wt.
          assert.isFalse(yield* fs.exists(path.join(first.worktreePath, "uncommitted.txt")));

          // Idempotent second call reuses existing ctx-wt cleanly.
          const second = yield* mgr.ensureContextWorktree({
            suiteContextId: "sctx_serial_test",
            projectRoot: repoRoot,
          });
          assert.isFalse(second.created);
          assert.equal(second.worktreePath, first.worktreePath);
          assert.equal(second.branch, first.branch);

          // Write lease prevents concurrent serial writers and releases cleanly.
          const childA = ThreadId.make("child-a");
          const childB = ThreadId.make("child-b");
          assert.deepEqual(
            yield* mgr.acquireWriteLease({ suiteContextId: "sctx_serial_test", threadId: childA }),
            { acquired: true },
          );
          assert.deepEqual(
            yield* mgr.acquireWriteLease({ suiteContextId: "sctx_serial_test", threadId: childB }),
            { acquired: false, holderThreadId: childA },
          );
          yield* mgr.releaseWriteLeaseForChild(childA);
          assert.deepEqual(
            yield* mgr.acquireWriteLease({ suiteContextId: "sctx_serial_test", threadId: childB }),
            { acquired: true },
          );

          // Serial checkpoint commit captures child writes for downstream handoff.
          yield* fs.writeFileString(path.join(first.worktreePath, "step1.txt"), "step1\n");
          const cp = yield* mgr.checkpointWorktree({
            worktreePath: first.worktreePath,
            message: "linx(suite): step1",
          });
          assert.isTrue(cp.committed);
          assert.deepEqual(cp.changedFiles, ["step1.txt"]);

          const cpNoop = yield* mgr.checkpointWorktree({
            worktreePath: first.worktreePath,
            message: "linx(suite): noop",
          });
          assert.isFalse(cpNoop.committed);
          assert.equal(cpNoop.commitSha, cp.commitSha);
          const status = yield* run(repoRoot, "status", "--porcelain");
          assert.include(status.stdout, "uncommitted.txt");
        }).pipe(Effect.provide(makeLayer(homeBase)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "handles parallel merge (clean + cleanup), conflict preservation, discard, and mergeContextToMain",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-suite-wt-merge-" }),
        );
        const repoRoot = path.join(tmp, "repo");
        const homeBase = path.join(tmp, "home");

        return yield* Effect.gen(function* () {
          yield* runLinxMigrations;
          const run = yield* setupGitRepo(repoRoot);
          const sql = yield* LinxSqlClient;
          const mgr = yield* SuiteWorktreeManager;
          yield* insertContextRow("sctx_parallel_test");

          const ctx = yield* mgr.ensureContextWorktree({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
          });
          assert.isFalse(ctx.mainWorkspaceDirty);

          const insertParallel = Effect.fnUntraced(function* (
            suffix: string,
            memberKey: string,
            fileName: string,
            contents: string,
          ) {
            const cmdId = CommandId.make(`suite:v2:delegate:par-${suffix}`);
            const childId = ThreadId.make(`linx:suite:v2:child:${suffix}`);
            const branch = suiteWorktreeBranch(childId);
            const taskPath = path.join(tmp, `task-wt-${suffix}`);
            yield* sql`
          INSERT INTO thread_expert_bindings (t3_thread_id, snapshot_id, t3_project_id, created_at)
          VALUES (${childId}, 'snap-1', 'proj-1', '2026-12-15T00:00:00Z')
        `;
            yield* sql`
          INSERT INTO thread_expert_bindings (t3_thread_id, snapshot_id, t3_project_id, created_at)
          VALUES ('parent-thread', 'snap-1', 'proj-1', '2026-12-15T00:00:00Z')
          ON CONFLICT(t3_thread_id) DO NOTHING
        `;
            yield* run(repoRoot, "worktree", "add", "-b", branch, taskPath, ctx.headSha);
            const realTaskPath = yield* fs.realPath(taskPath);
            yield* fs.writeFileString(path.join(realTaskPath, fileName), contents);
            const cp = yield* mgr.checkpointWorktree({
              worktreePath: realTaskPath,
              message: `linx(suite): parallel ${suffix}`,
            });
            yield* sql`
          INSERT INTO suite_v2_delegations (
            environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id,
            client_request_id, request_hash, command_id, child_thread_id, task_id, instance_id,
            driver_kind, model_json, handoff_targets_json, handoff_receipts_json, can_read_project_files,
            state, created_at, workspace_mode, base_commit_sha, result_commit_sha, changed_files_json,
            merge_status, worktree_path, worktree_branch
          )
          VALUES (
            'env-1', 'sctx_parallel_test', 'owner-1', ${memberKey}, 'parent-thread', 'run-1',
            ${`req-${suffix}`}, ${`hash-${suffix}`}, ${cmdId}, ${childId}, ${`task-${suffix}`}, 'pi',
            'pi', '{}', '[]', '[]', 1,
            'released', '2026-12-15T00:00:00Z', 'parallel', ${ctx.headSha}, ${cp.commitSha},
            ${JSON.stringify(cp.changedFiles)}, 'pending', ${realTaskPath}, ${branch}
          )
        `;
            return { taskId: `task-${suffix}`, taskPath: realTaskPath, branch };
          });

          const p1 = yield* insertParallel("1", "fe", "ui.txt", "ui change\n");
          const p2 = yield* insertParallel("2", "be", "shared.txt", "version from p2\n");
          const p3 = yield* insertParallel(
            "3",
            "alt",
            "shared.txt",
            "conflicting version from p3\n",
          );

          // Clean merge p1 and p2 sequentially into ctx-wt.
          const m1 = yield* mgr.mergeParallelWorktree({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
            taskId: p1.taskId,
          });
          assert.equal(m1.status, "merged");
          assert.isFalse(yield* fs.exists(p1.taskPath));

          const m2 = yield* mgr.mergeParallelWorktree({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
            taskId: p2.taskId,
          });
          assert.equal(m2.status, "merged");
          assert.isFalse(yield* fs.exists(p2.taskPath));

          // Conflicting merge p3 rejects safely, preserves worktree, and allows explicit discard.
          const m3 = yield* mgr.mergeParallelWorktree({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
            taskId: p3.taskId,
          });
          assert.equal(m3.status, "conflict");
          assert.deepEqual(m3.conflictingFiles, ["shared.txt"]);
          assert.isTrue(yield* fs.exists(p3.taskPath));

          const extraFile = path.join(p3.taskPath, "after-checkpoint.txt");
          yield* fs.writeFileString(extraFile, "keep this");
          assert.isTrue(
            yield* mgr
              .discardParallelWorktree({
                suiteContextId: "sctx_parallel_test",
                projectRoot: repoRoot,
                taskId: p3.taskId,
              })
              .pipe(Effect.isFailure),
          );
          assert.equal(yield* fs.readFileString(extraFile), "keep this");
          yield* fs.remove(extraFile);
          const discarded = yield* mgr.discardParallelWorktree({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
            taskId: p3.taskId,
          });
          assert.isTrue(discarded.discarded);
          assert.isFalse(yield* fs.exists(p3.taskPath));

          // Dirty main refuses mergeContextToMain cleanly without touching files.
          yield* fs.writeFileString(path.join(repoRoot, "tmp.txt"), "dirty\n");
          const dirtyRes = yield* mgr.mergeContextToMain({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
          });
          assert.equal(dirtyRes.status, "dirty-main");
          yield* fs.remove(path.join(repoRoot, "tmp.txt"));

          yield* run(repoRoot, "checkout", "--detach");
          assert.isTrue(
            yield* mgr
              .mergeContextToMain({
                suiteContextId: "sctx_parallel_test",
                projectRoot: repoRoot,
              })
              .pipe(Effect.isFailure),
          );
          assert.isFalse(yield* fs.exists(path.join(repoRoot, "ui.txt")));
          yield* run(repoRoot, "checkout", "main");

          // Clean main merges squashed ctx-wt changes and sees both merged deliverables.
          const mainRes = yield* mgr.mergeContextToMain({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
            strategy: "squash",
          });
          assert.equal(mainRes.status, "merged");
          assert.equal(yield* fs.readFileString(path.join(repoRoot, "ui.txt")), "ui change\n");
          assert.equal(
            yield* fs.readFileString(path.join(repoRoot, "shared.txt")),
            "version from p2\n",
          );

          // Calling mergeContextToMain again after squash merge is an idempotent noop.
          const repeatMainRes = yield* mgr.mergeContextToMain({
            suiteContextId: "sctx_parallel_test",
            projectRoot: repoRoot,
            strategy: "squash",
          });
          assert.equal(repeatMainRes.status, "noop");
        }).pipe(Effect.provide(makeLayer(homeBase)));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
