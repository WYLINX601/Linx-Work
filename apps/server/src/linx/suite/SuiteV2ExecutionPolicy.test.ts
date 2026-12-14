import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { SessionStore } from "../../auth/SessionStore.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { layer as sqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import Migration015 from "../persistence/Migrations/015_SuiteFrontstageSlots.ts";
import Migration027 from "../persistence/Migrations/027_SuiteIsolatedReplay.ts";
import Migration026 from "../persistence/Migrations/026_SuiteProviderInputEvidence.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { standaloneExpertThreadId } from "../thread/StandaloneExpertPolicy.ts";
import {
  layer as threadBindingLayer,
  ThreadBindingRepository,
} from "../thread/ThreadBindingRepository.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import {
  intersectSuiteRuntimePolicy,
  layer,
  mergeSkillClosure,
  SuiteV2ExecutionPolicy,
  suiteV2ChildPrefix,
  suiteV2CoordinatorPrefix,
  suiteV2MemberPrefix,
  type SuiteRuntimePolicyIntersectionInput,
} from "./SuiteV2ExecutionPolicy.ts";

const model = { instanceId: ProviderInstanceId.make("pi"), model: "probe-model" };
const projectId = ProjectId.make("project-synthetic");
const environmentId = EnvironmentId.make("environment-synthetic");

const makeThread = (id: ThreadId, project = projectId): OrchestrationV2AppThread => {
  const now = DateTime.makeUnsafe("2026-12-10T00:00:00Z");
  return {
    id,
    projectId: project,
    providerInstanceId: model.instanceId,
    modelSelection: model,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    createdBy: "user",
    creationSource: "web",
    title: "Synthetic Suite thread",
    runtimeMode: "full-access",
    interactionMode: "default",
    activeProviderThreadId: null,
    branch: null,
    worktreePath: null,
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    lastVisitedAt: null,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
  };
};

const services = layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(SessionStore)({ cookieName: "synthetic", legacyCookieName: undefined }),
      Layer.succeed(ServerEnvironmentIdentity, { getEnvironmentId: Effect.succeed(environmentId) }),
      Layer.mock(ProviderInstanceRegistry)({}),
      Layer.mock(ProjectStoreV2)({}),
      Layer.mock(ProjectionStoreV2)({ getThread: (id) => Effect.succeed(makeThread(id)) }),
      ServerSettings.layerTest({}),
      Layer.mock(SuiteContextService)({}),
      Layer.mock(ThreadBindingRepository)({ getBinding: () => Effect.succeed(null) }),
      Layer.mock(ExpertSnapshotService)({}),
      Layer.mock(SkillPackageService)({}),
    ),
  ),
  Layer.provideMerge(sqliteLayer(":memory:")),
  Layer.provide(NodeServices.layer),
);

it.effect(
  "classified Suite v2 roots and children fail closed across policy entry points when the slot is absent or its storage fails",
  () =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      yield* Effect.provideService(Migration015, SqlClient.SqlClient, sql);
      const policy = yield* SuiteV2ExecutionPolicy;
      const base = {
        cwd: "/project",
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      for (const fault of ["missing slot", "storage failure"]) {
        if (fault === "storage failure") yield* sql`DROP TABLE suite_frontstage_slots`;
        for (const prefix of [suiteV2CoordinatorPrefix, suiteV2MemberPrefix, suiteV2ChildPrefix]) {
          const id = ThreadId.make(prefix + "synthetic");
          for (const attempt of [
            policy.resolve(makeThread(id), model, base),
            policy.validateSelection(id, model),
            policy.lockProvider(id, RunId.make("suite-run"), model, {
              driver: "pi",
              providerInstanceId: model.instanceId,
            }),
            policy.validateCaller(id, model.instanceId),
            policy.readReference(id, model.instanceId, "$project"),
            policy.authorizeActor(id, { actor: "synthetic", environmentId }),
          ]) {
            assert.equal((yield* Effect.flip(attempt))._tag, "SuiteV2ExecutionRefused");
          }
        }
      }
      assert.strictEqual(
        yield* policy.resolve(makeThread(ThreadId.make("ordinary")), model, base),
        base,
      );
    }).pipe(Effect.provide(services)),
);

it.effect(
  "records only authorized run receipts and preserves irreversible evidence conflicts",
  () =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const policy = yield* SuiteV2ExecutionPolicy;
      const threadId = ThreadId.make("suite-thread");
      const runId = RunId.make("suite-run");
      const turnId = ProviderTurnId.make("suite-provider-turn");
      yield* sql`
      CREATE TABLE suite_v2_run_receipts (
        environment_id TEXT NOT NULL, run_id TEXT NOT NULL, thread_id TEXT NOT NULL,
        PRIMARY KEY (environment_id, run_id)
      )
    `;
      yield* Effect.provideService(Migration026, SqlClient.SqlClient, sql);
      yield* Effect.provideService(Migration027, SqlClient.SqlClient, sql);
      const evidence = {
        nativeSessionId: "provider-session",
        cutoffEntryId: "leaf",
        ancestorEntryIds: ["previous", "leaf"],
        inputSha256: "a".repeat(64),
      };
      yield* Effect.flip(policy.recordProviderInput(threadId, runId, turnId, 1, evidence));
      yield* sql`INSERT INTO suite_v2_run_receipts VALUES (${environmentId}, ${runId}, ${threadId})`;
      yield* Effect.flip(
        policy.recordProviderInput(ThreadId.make("other-thread"), runId, turnId, 1, evidence),
      );
      yield* policy.recordProviderInput(threadId, runId, turnId, 1, evidence);
      yield* policy.recordProviderInput(threadId, runId, turnId, 1, evidence);
      const sealed = {
        ...evidence,
        singleUserTextSha256: "b".repeat(64),
        singleBranchSha256: "d".repeat(64),
      };
      yield* policy.recordProviderInput(threadId, runId, turnId, 1, sealed);
      yield* policy.recordProviderInput(threadId, runId, turnId, 1, evidence);
      assert.deepEqual(
        yield* sql`SELECT single_user_text_sha256 FROM suite_provider_input_evidence`,
        [{ single_user_text_sha256: sealed.singleUserTextSha256 }],
      );
      yield* Effect.flip(policy.recordProviderInput(threadId, runId, turnId, 2, sealed));
      yield* Effect.flip(
        policy.recordProviderInput(threadId, runId, turnId, 1, {
          ...evidence,
          singleUserTextSha256: "c".repeat(64),
          singleBranchSha256: sealed.singleBranchSha256,
        }),
      );
      yield* Effect.flip(policy.recordProviderInput(threadId, runId, turnId, 1, evidence));
      assert.deepEqual(
        yield* sql`SELECT input_sha256, conflicted FROM suite_provider_input_evidence`,
        [{ input_sha256: evidence.inputSha256, conflicted: 1 }],
      );
    }).pipe(Effect.provide(services)),
);

it("merges the Coordinator closure only when logical names do not conflict", () => {
  const expert = { key: "pkg-a\0 1", name: "Reviewer" };
  const workflow = { key: "pkg-b\0 1", name: "Runbook" };
  assert.deepEqual(mergeSkillClosure([expert, workflow]), { ok: true });
  assert.deepEqual(mergeSkillClosure([expert, { ...workflow, name: "reviewer" }]), {
    ok: false,
    reason: "conflict",
  });
  assert.deepEqual(
    [expert, { ...expert }].reduce(
      (state, entry) =>
        state.ok ? mergeSkillClosure([{ ...entry, name: expert.name }, entry]) : state,
      mergeSkillClosure([expert]) as ReturnType<typeof mergeSkillClosure>,
    ),
    { ok: true },
  );
  const oversized = Array.from({ length: 513 }, (_, index) => ({
    key: `pkg-${index}`,
    name: `skill-${index}`,
  }));
  assert.deepEqual(mergeSkillClosure(oversized), { ok: false, reason: "limit" });
  assert.deepEqual(
    mergeSkillClosure(
      [expert],
      Array.from({ length: 4097 }, (_, index) => ({
        parentKey: `parent-${index}`,
        childKey: `child-${index}`,
      })),
    ),
    { ok: false, reason: "limit" },
  );
});

it.effect(
  "allows standalone Expert bindings with omitted suiteContextId while refusing non-null suiteContextId",
  () =>
    Effect.gen(function* () {
      const piDriver = ProviderDriverKind.make("pi");
      const providerSnapshot: ServerProvider = {
        instanceId: model.instanceId,
        driver: piDriver,
        displayName: "Pi",
        accentColor: "#000000",
        enabled: true,
        installed: true,
        version: "1.5.2",
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        modelsRetained: false,
        checkedAt: "2026-12-10T00:00:00Z",
        models: [
          {
            slug: model.model,
            name: model.model,
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      };
      const projectRow = {
        projectId,
        title: "Synthetic project",
        hasCustomTitle: false,
        workspaceRoot: "/project",
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
        deletedAt: null,
      } as unknown as ProjectRow;
      const standaloneThread = standaloneExpertThreadId("standalone-test");
      const boundSuiteThread = standaloneExpertThreadId("bound-suite-test");
      const instance = {
        instanceId: model.instanceId,
        driverKind: piDriver,
        enabled: true,
        managedExpertProfile: true,
        snapshot: { getSnapshot: Effect.succeed(providerSnapshot) },
      } as unknown as ProviderInstance;
      const standaloneServices = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SessionStore)({ cookieName: "synthetic", legacyCookieName: undefined }),
            Layer.succeed(ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            Layer.mock(ProviderInstanceRegistry)({
              getInstance: (id) => Effect.succeed(id === model.instanceId ? instance : undefined),
            }),
            Layer.mock(ProjectStoreV2)({
              get: (id) =>
                Effect.succeed(id === projectId ? Option.some(projectRow) : Option.none()),
            }),
            Layer.mock(ProjectionStoreV2)({
              getThread: (id) => Effect.succeed(makeThread(id)),
            }),
            ServerSettings.layerTest({}),
            Layer.mock(SuiteContextService)({}),
            threadBindingLayer,
            Layer.mock(ExpertSnapshotService)({}),
            Layer.mock(SkillPackageService)({}),
          ),
        ),
        Layer.provideMerge(threadBindingLayer),
        Layer.provideMerge(
          Layer.effectDiscard(runLinxMigrations).pipe(Layer.provideMerge(sqliteLayer(":memory:"))),
        ),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const sql = yield* LinxSqlClient;
        const bindings = yield* ThreadBindingRepository;
        const policy = yield* SuiteV2ExecutionPolicy;
        yield* sql`
          INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
          VALUES ('snap-standalone', 'exp-standalone', 1, '{}', 'hash', '2026-12-10T00:00:00Z')
        `;
        yield* sql`
          INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
          VALUES ('suite-snap-1', 'suite-1', 1, '{}', 'hash', '2026-12-10T00:00:00Z')
        `;
        yield* sql`
          INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, context_revision, created_at)
          VALUES ('suite-ctx-1', ${environmentId}, ${projectId}, 'actor-1', 'suite-snap-1', '{"kind":"project"}', 1, '2026-12-10T00:00:00Z')
        `;
        yield* bindings.bindAndEnqueue({
          idempotencyKey: "standalone-key",
          kind: "launch",
          requestHash: "req-1",
          commandId: "cmd-1",
          threadId: standaloneThread,
          projectId,
          snapshotId: "snap-standalone",
        });
        yield* bindings.bindAndEnqueue({
          idempotencyKey: "bound-suite-key",
          kind: "launch",
          requestHash: "req-2",
          commandId: "cmd-2",
          threadId: boundSuiteThread,
          projectId,
          snapshotId: "snap-standalone",
          suiteContextId: "suite-ctx-1",
        });

        const standaloneBinding = yield* bindings.getBinding(standaloneThread);
        assert.isUndefined(standaloneBinding?.suiteContextId);
        yield* policy.validateSelection(standaloneThread, model);
        yield* policy.lockProvider(standaloneThread, RunId.make("run-standalone"), model, {
          driver: "pi",
          providerInstanceId: model.instanceId,
        });
        assert.deepEqual(
          yield* sql`SELECT instance_id, driver_kind FROM standalone_expert_engines WHERE thread_id = ${standaloneThread}`,
          [{ instance_id: model.instanceId, driver_kind: "pi" }],
        );

        assert.equal(
          (yield* Effect.flip(policy.validateSelection(boundSuiteThread, model)))._tag,
          "SuiteV2ExecutionRefused",
        );
        assert.equal(
          (yield* Effect.flip(
            policy.lockProvider(boundSuiteThread, RunId.make("run-bound"), model, {
              driver: "pi",
              providerInstanceId: model.instanceId,
            }),
          ))._tag,
          "SuiteV2ExecutionRefused",
        );
      }).pipe(
        Effect.provide(standaloneServices),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
      );
    }),
);

const baseSuitePolicy = (
  overrides: Partial<SuiteRuntimePolicyIntersectionInput["base"]> = {},
): SuiteRuntimePolicyIntersectionInput["base"] => ({
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

it("narrows a Suite seat to the target thread's own runtime mode", () => {
  assert.equal(
    intersectSuiteRuntimePolicy({
      base: baseSuitePolicy({ runtimeMode: "approval-required" }),
      seat: { runtimeMode: "auto-accept-edits" },
      entry: "direct-member-root",
      replayFrozen: false,
    }).runtimeMode,
    "approval-required",
  );
  assert.equal(
    intersectSuiteRuntimePolicy({
      base: baseSuitePolicy(),
      seat: { runtimeMode: "auto-accept-edits" },
      entry: "direct-member-root",
      replayFrozen: false,
    }).runtimeMode,
    "auto-accept-edits",
  );
});

it("keeps a managed ceiling when the seat asks for a broader mode", () => {
  assert.equal(
    intersectSuiteRuntimePolicy({
      base: baseSuitePolicy({
        runtimeMode: "approval-required",
        maxRuntimeMode: "approval-required",
      }),
      seat: { runtimeMode: "auto" },
      entry: "direct-member-root",
      replayFrozen: false,
    }).maxRuntimeMode,
    "approval-required",
  );
});

it("caps a delegated child below full access", () => {
  assert.equal(
    intersectSuiteRuntimePolicy({
      base: baseSuitePolicy(),
      seat: { runtimeMode: "full-access" },
      entry: "delegated-child",
      replayFrozen: false,
    }).runtimeMode,
    "auto",
  );
});

it("forces Plan to a read-only approval policy", () => {
  const policy = intersectSuiteRuntimePolicy({
    base: baseSuitePolicy(),
    seat: { interactionMode: "plan" },
    entry: "direct-member-root",
    verifiedWorktreeRoot: "/worktrees/member",
    replayFrozen: false,
  });
  assert.equal(policy.runtimeMode, "approval-required");
  assert.equal(policy.interactionMode, "plan");
  assert.equal(policy.approvalPolicy, "never");
  assert.deepEqual(policy.sandboxPolicy, { type: "readOnly", networkAccess: false });
});

it("forces replay to zero-write approval even when a worktree exists", () => {
  const policy = intersectSuiteRuntimePolicy({
    base: baseSuitePolicy(),
    seat: {},
    entry: "direct-member-root",
    verifiedWorktreeRoot: "/worktrees/member",
    replayFrozen: true,
  });
  assert.equal(policy.runtimeMode, "approval-required");
  assert.equal(policy.interactionMode, "default");
  assert.equal(policy.approvalPolicy, "never");
  assert.deepEqual(policy.sandboxPolicy, { type: "readOnly", networkAccess: false });
});

it("exposes only the verified worktree as a write root", () => {
  const policy = intersectSuiteRuntimePolicy({
    base: baseSuitePolicy({
      approvalPolicy: "on-request",
    }),
    seat: { runtimeMode: "auto-accept-edits" },
    entry: "direct-member-root",
    verifiedWorktreeRoot: "/worktrees/member",
    replayFrozen: false,
  });
  assert.deepEqual(policy.sandboxPolicy, {
    type: "workspaceWrite",
    writableRoots: ["/worktrees/member"],
    networkAccess: false,
  });
  assert.equal(policy.approvalPolicy, "on-request");
});
