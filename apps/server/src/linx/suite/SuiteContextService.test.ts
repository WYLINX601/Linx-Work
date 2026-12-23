import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tests use a real project root for canonical path checks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- canonical path checks compare native path operations.
import * as NodePath from "node:path";
import * as DateTime from "effect/DateTime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type LinxOpenSuiteContextInput,
  type LinxSuiteV2Configuration,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import * as LinxSqlite from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import {
  layer as suiteContextLayer,
  SuiteContextService,
  type SuiteContextActor,
} from "./SuiteContextService.ts";
import { NO_WRITE_TASK_PERMISSION } from "./SuiteTaskPermission.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";

const commandId = CommandId.make(IdAllocator.SUITE_V2_DELEGATION_COMMAND_PREFIX + "catalog");
const child = IdAllocator.derive.delegatedTaskThread({ commandId });
const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
const environmentId = EnvironmentId.make("scratch-context-environment");
const projectId = ProjectId.make("scratch-context-project");
const actor: SuiteContextActor = {
  environmentId,
  actor: "scratch-owner",
  canReadProjectFiles: false,
  canWriteProjectFiles: false,
};

const coordinator = {
  memberKey: "lead",
  expertId: "lead-expert",
  expertRevision: 1,
  title: "Lead",
  responsibilities: "Coordinate the team.",
  roleType: "coordinator",
  enabled: true,
} as const;
const producer = {
  memberKey: "producer",
  expertId: "producer-expert",
  expertRevision: 1,
  title: "Producer",
  responsibilities: "Produce a draft.",
  roleType: "specialist",
  enabled: true,
} as const;
const reviewer = {
  memberKey: "reviewer",
  expertId: "reviewer-expert",
  expertRevision: 1,
  title: "Reviewer",
  responsibilities: "Review another expert's work.",
  roleType: "specialist",
  enabled: true,
} as const;

const configuration = (policy: LinxSuiteV2Configuration["policy"]): LinxSuiteV2Configuration => ({
  name: "Scratch team",
  coordinator,
  specialists: [producer, reviewer],
  instructions: "Keep all work inside this Suite context.",
  policy,
  workflows: [],
  referenceSelectors: [],
});

const resolvedSeats = [coordinator, producer, reviewer].map((seat) => ({
  memberKey: seat.memberKey,
  expertId: seat.expertId,
  revision: seat.expertRevision,
  snapshotId: `${seat.expertId}-snapshot`,
  contentHash: "a".repeat(64),
  assemblyHash: "b".repeat(64),
}));

const services = (suiteConfiguration: LinxSuiteV2Configuration) =>
  suiteContextLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              id: projectId,
              title: "No project",
              workspaceRoot: "/managed/scratch",
              archivedAt: null,
              deletedAt: null,
            } as never),
        }),
        Layer.mock(ManagedProjectFolders)({
          isScratchProject: (id: ProjectId) => Effect.succeed(id === projectId),
        } as never),
        Layer.mock(SuiteV2Service)({
          getRevision: (suiteId, revision) =>
            Effect.succeed({
              schemaVersion: 2,
              suiteId,
              revision,
              configuration: suiteConfiguration,
              createdAt: "2026-12-13T00:00:00.000Z",
            }),
          assertActive: () => Effect.void,
          assertActiveSeat: () => Effect.void,
          resolveSeats: () => Effect.succeed(resolvedSeats),
          resolveWorkflows: () => Effect.succeed([]),
          listActive: () => Effect.succeed([]),
        }),
        Layer.mock(WorkspaceFileSystem)({}),
        Layer.mock(LinxResourceStore)({}),
        Layer.mock(ProjectionStoreV2)({
          getThreadRecords: () =>
            Effect.succeed({
              runs: [],
              subagents: [
                {
                  id: taskId,
                  origin: "app_owned",
                  threadId: "coordinator-thread",
                  runId: "run-1",
                  childThreadId: child,
                  status: "completed",
                  updatedAt: DateTime.makeUnsafe(0),
                  result: "secret",
                },
              ],
            } as never),
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              title: String(threadId),
              projectId,
              deletedAt: null,
              archivedAt: null,
              createdAt: "2026-12-13T00:00:00Z",
            } as never),
        }),
      ),
    ),
    Layer.provideMerge(
      Layer.effectDiscard(runLinxMigrations).pipe(Layer.provideMerge(LinxSqlite.layer(":memory:"))),
    ),
    Layer.provide(NodeServices.layer),
  );

const input = (clientRequestId: string) =>
  ({
    suiteId: "scratch-team",
    revision: 1,
    projectId,
    scope: { kind: "scratch" },
    sessionProtocol: 1,
    clientRequestId,
  }) as const;

const legacyInput = {
  suiteId: "scratch-team",
  revision: 1,
  projectId,
  scope: { kind: "scratch" },
  clientRequestId: "legacy-scratch",
} as const;

const projectScopeInput = {
  ...input("project-scope-for-scratch"),
  scope: { kind: "project" },
} as const;

const projectServices = (suiteConfiguration: LinxSuiteV2Configuration) => {
  const workspaceRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-suite-context-"));
  return suiteContextLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Suite project",
              workspaceRoot,
              archivedAt: null,
              deletedAt: null,
            } as never),
        }),
        Layer.mock(ManagedProjectFolders)({
          isScratchProject: () => Effect.succeed(false),
        } as never),
        Layer.mock(SuiteV2Service)({
          getRevision: (suiteId, revision) =>
            Effect.succeed({
              schemaVersion: 2,
              suiteId,
              revision,
              configuration: suiteConfiguration,
              createdAt: "2026-12-13T00:00:00.000Z",
            }),
          assertActive: () => Effect.void,
          assertActiveSeat: () => Effect.void,
          resolveSeats: () => Effect.succeed(resolvedSeats),
          resolveWorkflows: () => Effect.succeed([]),
          listActive: () => Effect.succeed([]),
        }),
        Layer.mock(WorkspaceFileSystem)({
          realPath: (value: string) => Effect.succeed(value),
          readFile: () => Effect.fail("missing" as never),
        } as never),
        Layer.mock(LinxResourceStore)({}),
        Layer.mock(ProjectionStoreV2)({}),
      ),
    ),
    Layer.provideMerge(
      Layer.effectDiscard(runLinxMigrations).pipe(Layer.provideMerge(LinxSqlite.layer(":memory:"))),
    ),
    Layer.provide(NodeServices.layer),
  );
};

it.effect("opens an owner-bound Scratch Context with no project references", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const opened = yield* contexts.open(input("open-scratch"), actor);
    const replayed = yield* contexts.open(input("open-scratch"), actor);
    assert.equal(replayed.suiteContextId, opened.suiteContextId);
    assert.deepEqual(opened.references, []);

    const [row] = yield* sql<{
      scope_json: string;
      scope_root: string;
      workspace_root: string | null;
    }>`SELECT scope_json, scope_root, workspace_root FROM suite_contexts
      WHERE suite_context_id = ${opened.suiteContextId}`;
    assert.deepEqual(row, {
      scope_json: '{"kind":"scratch"}',
      scope_root: "",
      workspace_root: null,
    });
    const references = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM suite_context_references
      WHERE suite_context_id = ${opened.suiteContextId}
    `;
    assert.equal(references[0]?.count, 0);

    yield* contexts.authorizeOpenMember(opened.suiteContextId, actor);
    const other = yield* Effect.flip(
      contexts.authorizeOpenMember(opened.suiteContextId, { ...actor, actor: "other-owner" }),
    );
    assert.propertyVal(other, "code", "not_found");
    const otherHistory = yield* Effect.flip(
      contexts.authorizeHistory(opened.suiteContextId, { ...actor, actor: "other-owner" }),
    );
    assert.propertyVal(otherHistory, "code", "not_found");
  }).pipe(
    Effect.provide(
      services(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);

it.effect("rejects legacy and project-scoped access before writing a Context", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const legacy = yield* Effect.flip(contexts.open(legacyInput, actor));
    assert.propertyVal(legacy, "code", "incompatible");
    const projectScope = yield* Effect.flip(contexts.open(projectScopeInput, actor));
    assert.propertyVal(projectScope, "code", "not_found");
    const rows = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM suite_contexts WHERE project_id = ${projectId}
    `;
    assert.equal(rows[0]?.count, 0);
  }).pipe(
    Effect.provide(
      services(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);

it.effect("allows a writable legacy policy to open a read-only Scratch Context by default", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const opened = yield* contexts.open(input("writable-scratch"), actor);
    const resolved = yield* contexts.read(opened.suiteContextId);
    assert.isFalse(resolved.taskPermission?.projectWrite ?? true);
    assert.isFalse(resolved.taskPermission?.scratchWrite ?? true);
  }).pipe(
    Effect.provide(
      services(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "workspace-write",
          workspaceIsolation: "worktree",
          approval: "on-request",
        }),
      ),
    ),
  ),
);

it.effect("persists requested task permissions and keeps legacy Context rows null", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const requested = {
      ...input("task-permission"),
      scope: { kind: "project" } as const,
      taskPermission: {
        read: true,
        projectWrite: true,
        nativeTools: ["read_file"],
        mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
      },
    } satisfies LinxOpenSuiteContextInput;
    const activeActor: SuiteContextActor = {
      ...actor,
      canReadProjectFiles: true,
      canWriteProjectFiles: true,
    };
    const opened = yield* contexts.open(requested, activeActor);
    const resolved = yield* contexts.read(opened.suiteContextId);
    assert.deepEqual(resolved.taskPermission, {
      chat: true,
      read: true,
      scratchWrite: false,
      projectWrite: true,
      mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
      nativeTools: ["read_file"],
    });
    const [row] = yield* sql<{ task_permission_json: string | null }>`
      SELECT task_permission_json FROM suite_contexts
      WHERE suite_context_id = ${opened.suiteContextId}
    `;
    assert.isNotNull(row?.task_permission_json);

    const fallback = yield* contexts.open(
      { ...input("legacy-null"), scope: { kind: "project" } },
      activeActor,
    );
    yield* sql`
      UPDATE suite_contexts SET task_permission_json = NULL
      WHERE suite_context_id = ${fallback.suiteContextId}
    `;
    const legacy = yield* contexts.read(fallback.suiteContextId);
    assert.isNull(legacy.taskPermission);
  }).pipe(
    Effect.provide(
      projectServices(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "workspace-write",
          workspaceIsolation: "worktree",
          approval: "on-request",
        }),
      ),
    ),
  ),
);

it.effect("fails closed on malformed stored task permissions", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const opened = yield* contexts.open(input("malformed-task-permission"), actor);
    yield* sql`
      UPDATE suite_contexts SET task_permission_json = '{bad'
      WHERE suite_context_id = ${opened.suiteContextId}
    `;
    const failure = yield* Effect.flip(contexts.read(opened.suiteContextId));
    assert.equal(failure.code, "snapshot_integrity");
  }).pipe(
    Effect.provide(
      services(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);

it.effect("rejects requested writes under an explicit read-only Suite policy", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const requested = {
      ...input("read-only-policy"),
      scope: { kind: "project" } as const,
      taskPermission: { read: true, projectWrite: true },
    } satisfies LinxOpenSuiteContextInput;
    const failure = yield* Effect.flip(
      contexts.open(requested, {
        ...actor,
        canReadProjectFiles: true,
        canWriteProjectFiles: true,
      }),
    );
    assert.equal(failure.code, "forbidden");
    assert.include(failure.message, "read-only policy");
    const rows = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM suite_contexts WHERE project_id = ${projectId}
    `;
    assert.equal(rows[0]?.count, 0);
  }).pipe(
    Effect.provide(
      projectServices(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);

it.effect("hides and refuses project references when task read is denied", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const activeActor: SuiteContextActor = {
      ...actor,
      canReadProjectFiles: true,
    };
    const opened = yield* contexts.open(
      {
        ...input("read-denied-context"),
        scope: { kind: "project" },
        taskPermission: { ...NO_WRITE_TASK_PERMISSION, read: false },
      },
      activeActor,
    );
    const context = yield* contexts.authorizeOpenMember(opened.suiteContextId, activeActor);
    assert.isFalse(context.taskPermission?.read ?? true);
    assert.deepEqual(
      yield* contexts.listSeatReferences(context, producer.memberKey, activeActor),
      [],
    );
    assert.isFalse(
      yield* contexts.canReadDecisionDocument(
        context,
        activeActor,
        "PROJECT.md",
        producer.memberKey,
      ),
    );
  }).pipe(
    Effect.provide(
      projectServices(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);

it.effect("rejects a real project passed as a Scratch container", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const refused = yield* Effect.flip(
      contexts.open(
        {
          ...input("real-project-as-scratch"),
          projectId: ProjectId.make("real-project"),
        },
        actor,
      ),
    );
    assert.propertyVal(refused, "code", "not_found");
    const rows = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM suite_contexts
    `;
    assert.equal(rows[0]?.count, 0);
  }).pipe(
    Effect.provide(
      services(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);

it.effect("blocks a Scratch seat whose required project reference is absent", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const opened = yield* contexts.open(input("required-scratch"), actor);
    const context = yield* contexts.authorizeOpenMember(opened.suiteContextId, actor);
    const refused = yield* Effect.flip(
      contexts.assertRequiredReferencesAvailable(context, producer.memberKey, actor),
    );
    assert.propertyVal(refused, "code", "dependency_missing");
    yield* contexts.assertRequiredReferencesAvailable(context, reviewer.memberKey, actor);
  }).pipe(
    Effect.provide(
      services({
        ...configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
        referenceSelectors: [
          {
            key: "requirements",
            base: "project",
            relativePath: "requirements.md",
            versionPolicy: "pinAtOpen",
            requiredFor: [producer.memberKey],
          },
        ],
      }),
    ),
  ),
);

it.effect("lists delegated children separately in the workspace catalog", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const opened = yield* contexts.open(input("catalog-scratch"), actor);
    yield* sql`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES ('fixture-snapshot', 'fixture-expert', 1, '{}', 'fixture-hash', '2026-12-13T00:00:00Z')
    `;
    yield* sql`
      INSERT INTO thread_expert_bindings
        (t3_thread_id, snapshot_id, t3_project_id, parent_thread_id, created_at)
      VALUES
        ('coordinator-thread', 'fixture-snapshot', ${projectId}, NULL, '2026-12-13T00:00:00Z'),
        ('direct-thread', 'fixture-snapshot', ${projectId}, NULL, '2026-12-13T00:00:00Z'),
        (${child}, 'fixture-snapshot', ${projectId}, 'coordinator-thread', '2026-12-13T00:00:00Z')
    `;
    yield* sql`
      INSERT INTO suite_frontstage_slots
        (suite_context_id, environment_id, actor, member_key, generation, thread_id,
         can_read_project_files, launch_model_json)
      VALUES
        (${opened.suiteContextId}, ${actor.environmentId}, ${actor.actor},
         ${coordinator.memberKey}, 1, 'coordinator-thread', 1, '{}'),
        (${opened.suiteContextId}, ${actor.environmentId}, ${actor.actor},
         ${producer.memberKey}, 1, 'direct-thread', 1, '{}')
    `;
    // A delegated child is observable in the catalog but never treated as a root row.
    yield* sql`
      INSERT INTO suite_v2_delegations
        (suite_context_id, environment_id, actor, parent_thread_id, child_thread_id,
         command_id, task_id, parent_run_id, member_key, instance_id,
         model_json, handoff_targets_json, handoff_receipts_json, can_read_project_files,
         state, created_at, client_request_id, request_hash)
      VALUES (${opened.suiteContextId}, ${actor.environmentId}, ${actor.actor},
        'coordinator-thread', ${child}, ${commandId}, ${taskId}, 'run-1',
        ${producer.memberKey}, 'pi', '{}', '[]', '[]', 1,
        'accepted', '2026-12-13T00:00:00Z', 'req-1', 'hash-1')
    `;
    const id = opened.suiteContextId;
    const parent = ThreadId.make("coordinator-thread");
    const snapshot = (yield* contexts.authorizeHistory(id, actor)).suiteSnapshotId;
    yield* sql`INSERT INTO expert_snapshots (snapshot_id,expert_id,revision,content_json,content_hash,created_at)
        VALUES (${producer.expertId + "-snapshot"},${producer.expertId},1,'{}','producer-hash','2026-12-13T00:00:00Z')`;
    yield* sql`UPDATE thread_expert_bindings SET suite_context_id=${id},suite_snapshot_id=${snapshot},
        member_key=CASE WHEN t3_thread_id=${parent} THEN ${coordinator.memberKey} ELSE ${producer.memberKey} END`;
    yield* sql`UPDATE thread_expert_bindings SET snapshot_id=${producer.expertId + "-snapshot"} WHERE t3_thread_id=${child}`;
    assert.deepEqual((yield* contexts.getState(id, actor, false, parent)).delegations, [
      {
        taskId,
        parentThreadId: parent,
        childThreadId: child,
        memberKey: producer.memberKey,
        status: "completed",
        updatedAt: "1970-01-01T00:00:00.000Z",
        workspaceMode: "read-only",
        baseCommitSha: null,
        resultCommitSha: null,
        mergeStatus: "none",
        changedFiles: [],
      },
    ]);
    assert.deepEqual(
      (yield* contexts.getState(id, actor, false, ThreadId.make("direct-thread"))).delegations,
      [],
    );
    assert.deepEqual((yield* contexts.getState(id, actor, false, parent, taskId)).delegations, []);
    assert.equal((yield* contexts.getState(id, actor)).pendingParallelMerges, 0);
    yield* sql`UPDATE suite_v2_delegations SET workspace_mode = 'parallel',
        merge_status = 'conflict', result_commit_sha = ${"a".repeat(40)},
        updated_at = '2026-12-14T00:00:00.000Z' WHERE task_id = ${taskId}`;
    const summary = yield* contexts.getState(id, actor);
    assert.equal(summary.pendingParallelMerges, 1);
    assert.isUndefined(summary.delegations);
    yield* sql`UPDATE suite_v2_delegations SET updated_at = '2026-12-13T01:00:00.000Z'
      WHERE task_id = ${taskId}`;
    const withPending = yield* contexts.getState(id, actor, true, parent);
    assert.equal(withPending.pendingDelegations, 1);
    assert.equal(withPending.delegations?.length, 1);
    assert.equal(withPending.delegations?.[0]?.updatedAt, "1970-01-01T00:00:00.000Z");
    assert.isTrue(
      yield* Effect.isFailure(contexts.getState(id, { ...actor, actor: "other" }, true, parent)),
    );
    assert.isTrue(
      yield* Effect.isFailure(contexts.getState(id, { ...actor, actor: "other" }, false, parent)),
    );
    yield* sql`UPDATE thread_expert_bindings SET parent_thread_id=NULL WHERE t3_thread_id=${child}`;
    assert.isTrue(yield* Effect.isFailure(contexts.getState(id, actor, false, parent)));
    const catalog = yield* contexts.workspaceCatalog(projectId, actor, { kind: "scratch" });
    const [context] = catalog.contexts;
    const roots = context?.threads.filter((thread) => thread.entryKind !== "delegated-child");
    const delegated = context?.threads.filter((thread) => thread.entryKind === "delegated-child");
    assert.deepEqual(
      roots?.map(({ threadId, memberKey }) => ({ threadId, memberKey })),
      [
        { threadId: ThreadId.make("coordinator-thread"), memberKey: coordinator.memberKey },
        { threadId: ThreadId.make("direct-thread"), memberKey: producer.memberKey },
      ],
    );
    assert.deepEqual(
      delegated?.map(({ threadId, status, taskId }) => ({ threadId, status, taskId })),
      [{ threadId: child, status: "completed", taskId }],
    );
    assert.equal(delegated?.[0]?.updatedAt, "2026-12-13T01:00:00.000Z");
    const otherCatalog = yield* contexts.workspaceCatalog(
      projectId,
      { ...actor, actor: "other" },
      { kind: "scratch" },
    );
    assert.deepEqual(otherCatalog.contexts, []);
  }).pipe(
    Effect.provide(
      services(
        configuration({
          maxActiveDelegations: 2,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        }),
      ),
    ),
  ),
);
