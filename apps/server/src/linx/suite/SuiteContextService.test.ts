import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  type LinxSuiteV2Configuration,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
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
import { SuiteV2Service } from "./SuiteV2Service.ts";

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
  gates: [
    {
      gateId: "review-before-handoff",
      action: "handoff",
      producerMemberKey: producer.memberKey,
      reviewerMemberKey: reviewer.memberKey,
      evidenceKinds: ["draft"],
    },
  ],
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
          resolveSeats: () => Effect.succeed(resolvedSeats),
          listActive: () => Effect.succeed([]),
        }),
        Layer.mock(WorkspaceFileSystem)({}),
        Layer.mock(LinxResourceStore)({}),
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

    const context = yield* contexts.authorizeOpenMember(opened.suiteContextId, actor);
    assert.isFalse(yield* contexts.canPublish(context, actor));
    assert.isFalse(
      yield* contexts.isDecisionOwner(context, actor, {
        documentPath: "decision.md",
        factScope: "decision",
      }),
    );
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

it.effect("rejects a writable frozen policy without creating a Scratch Context", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const refused = yield* Effect.flip(contexts.open(input("writable-scratch"), actor));
    assert.propertyVal(refused, "code", "incompatible");
    const rows = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM suite_contexts WHERE project_id = ${projectId}
    `;
    assert.equal(rows[0]?.count, 0);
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

it.effect("accepts a frozen reviewer only while its owner-bound seat is active", () =>
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const opened = yield* contexts.open(input("review-scratch"), actor);
    const context = yield* contexts.authorizeOpenMember(opened.suiteContextId, actor);
    assert.isFalse(yield* contexts.canReview(context, actor, reviewer.memberKey));

    const now = "2026-12-13T00:00:00.000Z";
    yield* sql`INSERT INTO expert_snapshots
      (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES ('reviewer-snapshot', 'reviewer-expert', 1, '{}', ${"c".repeat(64)}, ${now})`;
    yield* sql`INSERT INTO thread_expert_bindings
      (t3_thread_id, snapshot_id, t3_project_id, suite_snapshot_id, member_key, created_at)
      VALUES ('reviewer-thread', 'reviewer-snapshot', ${projectId}, ${opened.suiteSnapshotId}, 'reviewer', ${now})`;
    yield* sql`INSERT INTO suite_frontstage_slots
      (suite_context_id, environment_id, actor, member_key, generation, thread_id,
       can_read_project_files, launch_model_json)
      VALUES (${opened.suiteContextId}, ${environmentId}, ${actor.actor}, 'reviewer', 1,
        'reviewer-thread', 0, '{}')`;

    assert.isTrue(yield* contexts.canReview(context, actor, reviewer.memberKey));
    assert.isFalse(yield* contexts.canReview(context, actor, producer.memberKey));
    yield* sql`UPDATE suite_frontstage_slots SET closing_command_id = ${CommandId.make("close-review")}
      WHERE thread_id = 'reviewer-thread'`;
    assert.isFalse(yield* contexts.canReview(context, actor, reviewer.memberKey));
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
