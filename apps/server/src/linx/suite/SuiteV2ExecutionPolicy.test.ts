import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import {
  ExpertSnapshotService,
  layer as expertSnapshotLayer,
} from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { expertAdmissionFromEligibility } from "../expert/ExpertAdmission.ts";
import { makeExpertAvailabilitySnapshot } from "../expert/ExpertAvailabilitySnapshot.ts";
import { makeExpertModelCatalog } from "../expert/ExpertModelCatalog.ts";
import { type ExpertAvailabilitySnapshot } from "../expert/ExpertAvailabilitySnapshot.ts";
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
import {
  layer as suiteWorktreeManagerLayer,
  SuiteWorktreeManager,
} from "./SuiteWorktreeManager.ts";
import { SuiteSessionAdmission } from "./SuiteSessionAdmission.ts";
import { encodeTaskPermission, NO_WRITE_TASK_PERMISSION } from "./SuiteTaskPermission.ts";
import { suiteContextWorktreeBranch, suiteWorktreeBranch } from "./SuiteWorktree.ts";
import { SuiteContextService, type ResolvedSuiteContext } from "./SuiteContextService.ts";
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
      Layer.mock(ProviderRegistry)({
        getExpertAvailabilitySnapshot: () => Effect.undefined,
        getExpertAvailabilitySnapshots: () => Effect.succeed(new Map()),
      }),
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

const providerRegistryOverSnapshot = (snapshot: ServerProvider) => {
  const availability = () =>
    makeExpertAvailabilitySnapshot({
      admission: expertAdmissionFromEligibility(
        {
          version: 1,
          revision: "admission-test",
          byEntry: {
            standalone: { state: "ready" },
            "direct-member-root": { state: "ready" },
            "delegated-child": { state: "ready" },
            "coordinator-root": { state: "ready" },
            "isolated-replay": { state: "ready" },
          },
        },
        snapshot.instanceId,
        snapshot.driver,
      ),
      catalog: makeExpertModelCatalog({
        instanceId: snapshot.instanceId,
        models: snapshot.models,
        retainedSlugs: new Set(),
      }),
    });
  return Layer.mock(ProviderRegistry)({
    getExpertAvailabilitySnapshot: (instanceId) =>
      Effect.succeed(instanceId === snapshot.instanceId ? availability() : undefined),
    getExpertAvailabilitySnapshots: (instanceIds) =>
      Effect.succeed(
        new Map(
          (instanceIds ?? [snapshot.instanceId])
            .filter((instanceId) => instanceId === snapshot.instanceId)
            .map((instanceId) => [instanceId, availability()] as const),
        ),
      ),
  });
};

it.effect(
  "uses canonical snapshots for live, retained, missing, options, revision and start-failure checks",
  () =>
    Effect.gen(function* () {
      const claude = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const selection: ModelSelection = { instanceId, model: "claude-opus-5-5" };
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
      const admission = expertAdmissionFromEligibility(
        {
          version: 1,
          revision: "admission-policy",
          byEntry: {
            standalone: { state: "ready" },
            "direct-member-root": { state: "ready" },
            "delegated-child": { state: "ready" },
            "coordinator-root": { state: "ready" },
            "isolated-replay": { state: "ready" },
          },
        },
        instanceId,
        claude,
      );
      const makeSnapshot = (
        models: ReadonlyArray<{
          readonly slug: string;
          readonly name: string;
          readonly isCustom: boolean;
          readonly capabilities: null | {
            readonly optionDescriptors: ReadonlyArray<{
              readonly id: string;
              readonly label: string;
              readonly type: "select";
              readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>;
            }>;
          };
        }>,
        retainedSlugs: ReadonlySet<string> = new Set(),
      ) =>
        makeExpertAvailabilitySnapshot({
          admission,
          catalog: makeExpertModelCatalog({
            instanceId,
            models: models as never,
            retainedSlugs,
          }),
        });
      const live = makeSnapshot([
        {
          slug: selection.model,
          name: "Opus",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ]);
      const retained = makeSnapshot(
        [
          {
            slug: selection.model,
            name: "Opus",
            isCustom: false,
            capabilities: null,
          },
        ],
        new Set([selection.model]),
      );
      const empty = makeSnapshot([]);
      const registryState = yield* Ref.make<{
        current: ExpertAvailabilitySnapshot;
        next?: ExpertAvailabilitySnapshot;
      }>({ current: live });
      const refreshCount = yield* Ref.make(0);
      const providerRegistryLayer = Layer.mock(ProviderRegistry)({
        getExpertAvailabilitySnapshot: (id) =>
          id === instanceId
            ? Ref.modify(registryState, (state) =>
                state.next === undefined
                  ? [state.current, state]
                  : [state.next, { current: state.next }],
              )
            : Effect.undefined,
        refreshExpertCatalog: (id) =>
          id === instanceId
            ? Ref.update(refreshCount, (count) => count + 1).pipe(
                Effect.andThen(Ref.get(registryState)),
                Effect.map((state) => state.current),
              )
            : Effect.undefined,
      });
      const testServices = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SessionStore)({ cookieName: "synthetic", legacyCookieName: undefined }),
            Layer.succeed(ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            Layer.mock(ProviderInstanceRegistry)({}),
            providerRegistryLayer,
            Layer.mock(ProjectStoreV2)({
              get: (id) =>
                Effect.succeed(id === projectId ? Option.some(projectRow) : Option.none()),
            }),
            Layer.mock(ProjectionStoreV2)({ getThread: (id) => Effect.succeed(makeThread(id)) }),
            ServerSettings.layerTest({}),
            Layer.mock(SuiteContextService)({}),
            Layer.mock(ThreadBindingRepository)({}),
            Layer.mock(ExpertSnapshotService)({}),
            Layer.mock(SkillPackageService)({}),
          ),
        ),
        Layer.provideMerge(sqliteLayer(":memory:")),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const policy = yield* SuiteV2ExecutionPolicy;
        assert.equal(
          yield* policy.validateModel(projectId, selection, "standalone"),
          "claudeAgent",
        );

        yield* Ref.set(registryState, { current: retained });
        assert.equal(
          yield* policy.validateModel(projectId, selection, "standalone"),
          "claudeAgent",
        );
        assert.equal(
          yield* policy.validateModel(
            projectId,
            { ...selection, options: [{ id: "thinking", value: "deep" }] },
            "standalone",
          ),
          "claudeAgent",
        );

        yield* Ref.set(registryState, { current: live });
        const missing = yield* Effect.flip(
          policy.validateModel(projectId, { ...selection, model: "missing-model" }, "standalone"),
        );
        assert.equal(missing.reason, "MODEL_NOT_IN_CATALOG");
        const invalidOptions = yield* Effect.flip(
          policy.validateModel(
            projectId,
            { ...selection, options: [{ id: "effort", value: "extreme" }] },
            "standalone",
          ),
        );
        assert.equal(invalidOptions.reason, "MODEL_OPTIONS_INVALID");

        yield* Ref.set(registryState, { current: live, next: empty });
        const changed = yield* Effect.flip(
          policy.validateModel(projectId, selection, "standalone", {
            expectedSnapshotRevision: "stale-preview",
          }),
        );
        assert.equal(changed.reason, "MODEL_NOT_IN_CATALOG");

        yield* Ref.set(registryState, { current: live });
        const startFailure = yield* policy.handleModelStartFailure(
          selection,
          new ProviderAdapter.ProviderAdapterModelStartError({
            driver: claude,
            reason: "MODEL_UNAVAILABLE_AT_START",
            model: selection.model,
          }),
        );
        assert.equal(startFailure?.reason, "MODEL_UNAVAILABLE_AT_START");
        assert.equal(yield* Ref.get(refreshCount), 1);
      }).pipe(Effect.provide(testServices));
    }),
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
      yield* sql`ALTER TABLE suite_provider_input_evidence ADD COLUMN message_attachments_sha256 TEXT`;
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
        messageAttachmentsSha256: "e".repeat(64),
      };
      yield* policy.recordProviderInput(threadId, runId, turnId, 1, sealed);
      yield* policy.recordProviderInput(threadId, runId, turnId, 1, evidence);
      assert.deepEqual(
        yield* sql`SELECT single_user_text_sha256, message_attachments_sha256 FROM suite_provider_input_evidence`,
        [
          {
            single_user_text_sha256: sealed.singleUserTextSha256,
            message_attachments_sha256: sealed.messageAttachmentsSha256,
          },
        ],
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
            providerRegistryOverSnapshot(providerSnapshot),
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

const resolvedTaskPermission = {
  chat: true,
  read: true,
  scratchWrite: false,
  projectWrite: false,
  mcpTools: [],
  nativeTools: [],
} as const;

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
  assert.equal(policy.expertNativeExecution, true);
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
  assert.isUndefined(policy.expertNativeExecution);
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
  assert.equal(policy.expertNativeExecution, true);
});

it("does not open a project write root when the task permission denies project writes", () => {
  const policy = intersectSuiteRuntimePolicy({
    base: baseSuitePolicy(),
    seat: { runtimeMode: "auto-accept-edits" },
    entry: "direct-member-root",
    verifiedWorktreeRoot: "/worktrees/member",
    replayFrozen: false,
    taskPermission: {
      ...resolvedTaskPermission,
      read: true,
    },
  });
  assert.deepEqual(policy.sandboxPolicy, { type: "readOnly", networkAccess: false });
});

it("does not open a Scratch write root from a project worktree", () => {
  const policy = intersectSuiteRuntimePolicy({
    base: baseSuitePolicy(),
    seat: { runtimeMode: "auto-accept-edits" },
    entry: "direct-member-root",
    verifiedWorktreeRoot: "/worktrees/member",
    replayFrozen: false,
    taskPermission: {
      ...resolvedTaskPermission,
      projectWrite: true,
      scratchWrite: true,
    },
  });
  assert.deepEqual(policy.sandboxPolicy, { type: "readOnly", networkAccess: false });
});

it("opens a verified project worktree for an explicit projectWrite task", () => {
  const policy = intersectSuiteRuntimePolicy({
    base: baseSuitePolicy(),
    seat: { runtimeMode: "auto-accept-edits" },
    entry: "direct-member-root",
    verifiedWorktreeRoot: "/worktrees/member",
    replayFrozen: false,
    taskPermission: {
      ...resolvedTaskPermission,
      projectWrite: true,
    },
  });
  assert.deepEqual(policy.sandboxPolicy, {
    type: "workspaceWrite",
    writableRoots: ["/worktrees/member"],
    networkAccess: false,
  });
});

it.effect("rejects malformed, workflow-bound, and non-root standalone Expert identities", () =>
  Effect.gen(function* () {
    const standaloneThread = standaloneExpertThreadId("standalone-identity-test");
    const deniedThreads = new Map<ThreadId, OrchestrationV2AppThread>();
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
      models: [{ slug: model.model, name: model.model, isCustom: false, capabilities: null }],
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
          providerRegistryOverSnapshot(providerSnapshot),
          Layer.mock(ProjectStoreV2)({
            get: (id) => Effect.succeed(id === projectId ? Option.some(projectRow) : Option.none()),
          }),
          Layer.mock(ProjectionStoreV2)({
            getThread: (id) => Effect.succeed(deniedThreads.get(id) ?? makeThread(id)),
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
      const bindings = yield* ThreadBindingRepository;
      const sql = yield* LinxSqlClient;
      const policy = yield* SuiteV2ExecutionPolicy;
      yield* sql`
          INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
          VALUES ('snap-standalone', 'exp-standalone', 1, '{}', 'hash', '2026-12-10T00:00:00Z')
        `;
      yield* sql`
          INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
          VALUES ('suite-snap-invalid', 'suite-invalid', 1, '{}', 'hash', '2026-12-10T00:00:00Z')
        `;
      yield* sql`
          INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, context_revision, created_at)
          VALUES ('suite-context', ${environmentId}, ${projectId}, 'actor-1', 'suite-snap-invalid', '{"kind":"project"}', 1, '2026-12-10T00:00:00Z')
        `;
      yield* sql`
          INSERT INTO skill_assembly_locks (assembly_hash, assembly_json)
          VALUES ('hash', '{}')
        `;
      yield* bindings.bindAndEnqueue({
        idempotencyKey: "standalone-identity-key",
        kind: "launch",
        requestHash: "req-identity",
        commandId: "cmd-identity",
        threadId: standaloneThread,
        projectId,
        snapshotId: "snap-standalone",
      });
      yield* sql`
          UPDATE thread_expert_bindings SET task_permission_json = '{'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      yield* sql`
          UPDATE thread_expert_bindings SET task_permission_json = NULL
          WHERE t3_thread_id = ${standaloneThread}
        `;
      yield* sql`
          UPDATE thread_expert_bindings SET workflow_id = 'workflow-1'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      yield* sql`
          UPDATE thread_expert_bindings SET workflow_id = NULL, suite_context_id = 'suite-context'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      yield* sql`
          UPDATE thread_expert_bindings SET suite_context_id = NULL
          WHERE t3_thread_id = ${standaloneThread}
        `;
      yield* sql`
          UPDATE thread_expert_bindings SET parent_thread_id = 'parent-thread'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      yield* sql`
          UPDATE thread_expert_bindings SET parent_thread_id = NULL, member_key = 'member'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      yield* sql`
          UPDATE thread_expert_bindings SET member_key = NULL, suite_snapshot_id = 'suite-snapshot'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      yield* sql`
          UPDATE thread_expert_bindings
          SET suite_snapshot_id = NULL, workflow_skill_ref_json = '{}', workflow_assembly_hash = 'hash'
          WHERE t3_thread_id = ${standaloneThread}
        `;
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
      for (const lineage of [
        {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: standaloneThread,
          sideChat: true,
        },
        {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: standaloneThread,
          workflowStep: true,
        },
      ]) {
        deniedThreads.set(standaloneThread, {
          ...makeThread(standaloneThread),
          lineage: lineage as OrchestrationV2AppThread["lineage"],
        });
        assert.equal(
          (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
          "BINDING_LOCKED",
        );
      }
      deniedThreads.set(standaloneThread, {
        ...makeThread(standaloneThread),
        forkedFrom: {
          type: "node",
          nodeId: NodeId.make("fork-node"),
        },
      });
      assert.equal(
        (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
        "BINDING_LOCKED",
      );
    }).pipe(
      Effect.provide(standaloneServices),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Architecture, "arm64"),
    );
  }),
);

it.effect(
  "restores archived standalone Experts without weakening selection or identity gates",
  () =>
    Effect.gen(function* () {
      const standaloneThread = standaloneExpertThreadId("standalone-restoration-test");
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
        models: [{ slug: model.model, name: model.model, isCustom: false, capabilities: null }],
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
      const instance = {
        instanceId: model.instanceId,
        driverKind: piDriver,
        enabled: true,
        managedExpertProfile: true,
        snapshot: { getSnapshot: Effect.succeed(providerSnapshot) },
      } as unknown as ProviderInstance;
      const threads = new Map<ThreadId, OrchestrationV2AppThread>();
      const restorationServices = layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SessionStore)({ cookieName: "synthetic", legacyCookieName: undefined }),
            Layer.succeed(ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            Layer.mock(ProviderInstanceRegistry)({
              getInstance: (id) => Effect.succeed(id === model.instanceId ? instance : undefined),
            }),
            providerRegistryOverSnapshot(providerSnapshot),
            Layer.mock(ProjectStoreV2)({
              get: (id) =>
                Effect.succeed(id === projectId ? Option.some(projectRow) : Option.none()),
            }),
            Layer.mock(ProjectionStoreV2)({
              getThread: (id) =>
                Effect.succeed(
                  threads.get(id) ?? {
                    ...makeThread(id),
                    archivedAt: DateTime.makeUnsafe("2026-12-11T00:00:00Z"),
                  },
                ),
            }),
            ServerSettings.layerTest({}),
            Layer.mock(SuiteContextService)({}),
            threadBindingLayer,
            Layer.mock(ExpertSnapshotService)({
              getById: () => Effect.succeed({ expertId: "exp-standalone" } as never),
            }),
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
        const bindings = yield* ThreadBindingRepository;
        const sql = yield* LinxSqlClient;
        const policy = yield* SuiteV2ExecutionPolicy;
        yield* sql`
          INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
          VALUES ('snap-standalone', 'exp-standalone', 1, '{}', 'hash', '2026-12-10T00:00:00Z')
        `;
        yield* sql`
          INSERT INTO expert_definitions
            (expert_id, current_revision, title, archived_at, created_at, updated_at)
          VALUES ('exp-standalone', 1, 'Standalone', NULL, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
        `;
        yield* bindings.bindAndEnqueue({
          idempotencyKey: "standalone-restoration-key",
          kind: "launch",
          requestHash: "req-restoration",
          commandId: "cmd-restoration",
          threadId: standaloneThread,
          projectId,
          snapshotId: "snap-standalone",
        });

        const archivedThread = {
          ...makeThread(standaloneThread),
          archivedAt: DateTime.makeUnsafe("2026-12-11T00:00:00Z"),
        };
        threads.set(standaloneThread, archivedThread);

        assert.equal(
          (yield* Effect.flip(policy.validateSelection(standaloneThread, model))).reason,
          "BINDING_LOCKED",
        );
        yield* policy.validateSelection(standaloneThread, model, { allowArchived: true });
        yield* policy.validateStandaloneRestoration(standaloneThread);

        threads.set(standaloneThread, {
          ...archivedThread,
          deletedAt: DateTime.makeUnsafe("2026-12-11T00:00:00Z"),
        });
        assert.equal(
          (yield* Effect.flip(
            policy.validateSelection(standaloneThread, model, { allowArchived: true }),
          )).reason,
          "BINDING_LOCKED",
        );
        assert.equal(
          (yield* Effect.flip(policy.validateStandaloneRestoration(standaloneThread)))._tag,
          "SuiteV2ExecutionRefused",
        );

        threads.set(standaloneThread, {
          ...archivedThread,
          forkedFrom: { type: "node", nodeId: NodeId.make("fork-node") },
        });
        assert.equal(
          (yield* Effect.flip(
            policy.validateSelection(standaloneThread, model, { allowArchived: true }),
          )).reason,
          "BINDING_LOCKED",
        );
        assert.equal(
          (yield* Effect.flip(policy.validateStandaloneRestoration(standaloneThread)))._tag,
          "SuiteV2ExecutionRefused",
        );
        threads.set(standaloneThread, archivedThread);

        yield* sql`
          UPDATE expert_definitions SET archived_at = '2026-12-11T00:00:00Z'
          WHERE expert_id = 'exp-standalone'
        `;
        assert.equal(
          (yield* Effect.flip(policy.validateStandaloneRestoration(standaloneThread)))._tag,
          "SuiteV2ExecutionRefused",
        );
        yield* sql`
          UPDATE expert_definitions SET archived_at = NULL
          WHERE expert_id = 'exp-standalone'
        `;
        yield* sql`DELETE FROM expert_definitions WHERE expert_id = 'exp-standalone'`;
        assert.equal(
          (yield* Effect.flip(policy.validateStandaloneRestoration(standaloneThread)))._tag,
          "SuiteV2ExecutionRefused",
        );
      }).pipe(
        Effect.provide(restorationServices),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
      );
    }),
);

it.effect(
  "validates shared ctx-wt, enforces write lease, and checkpoints settled serial tasks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const unitWtBase = path.resolve(import.meta.dirname, "../../../../../.e2e/unit-wt");
        yield* fs.makeDirectory(unitWtBase, { recursive: true });
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({
            directory: unitWtBase,
            prefix: "t3-suite-policy-ctx-wt-",
          }),
        );
        const repoRoot = path.join(tmp, "repo");
        const worktreesDir = path.join(tmp, "worktrees");

        const baseDeps = Layer.mergeAll(
          NodeCrypto.layer,
          ServerSettings.layerTest({}),
          ServerConfig.layerTest(process.cwd(), worktreesDir),
          Layer.effectDiscard(runLinxMigrations).pipe(Layer.provideMerge(sqliteLayer(":memory:"))),
        ).pipe(Layer.provideMerge(NodeServices.layer));
        const gitLayer = GitVcsDriver.layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(baseDeps),
        );
        const wtLayer = suiteWorktreeManagerLayer.pipe(Layer.provideMerge(gitLayer));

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
        const instance = {
          instanceId: model.instanceId,
          driverKind: piDriver,
          enabled: true,
          managedExpertProfile: true,
          snapshot: { getSnapshot: Effect.succeed(providerSnapshot) },
        } as unknown as ProviderInstance;
        const projectRow = {
          projectId,
          title: "Project",
          hasCustomTitle: false,
          workspaceRoot: repoRoot,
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

        const actorId = AuthSessionId.make("actor-wt");
        const coordThread = ThreadId.make(`${suiteV2CoordinatorPrefix}coord-ctx-wt`);
        const coordRunId = RunId.make("coord-run-1");
        const delCmd = CommandId.make(`${IdAllocator.SUITE_V2_DELEGATION_COMMAND_PREFIX}ctx-wt-1`);
        const childThread = IdAllocator.derive.delegatedTaskThread({ commandId: delCmd });
        const childTaskId = IdAllocator.derive.delegatedTaskNode({ commandId: delCmd });
        const parallelCmd = CommandId.make(
          `${IdAllocator.SUITE_V2_DELEGATION_COMMAND_PREFIX}ctx-wt-parallel`,
        );
        const parallelThread = IdAllocator.derive.delegatedTaskThread({ commandId: parallelCmd });
        const parallelTaskId = IdAllocator.derive.delegatedTaskNode({ commandId: parallelCmd });
        const deniedCmd = CommandId.make(
          `${IdAllocator.SUITE_V2_DELEGATION_COMMAND_PREFIX}ctx-wt-denied`,
        );
        const deniedThread = IdAllocator.derive.delegatedTaskThread({ commandId: deniedCmd });
        const deniedTaskId = IdAllocator.derive.delegatedTaskNode({ commandId: deniedCmd });
        const foreignThread = ThreadId.make("foreign-context-thread");

        const threads = new Map<ThreadId, OrchestrationV2AppThread>([
          [coordThread, { ...makeThread(coordThread), runtimeMode: "auto" }],
          [
            childThread,
            {
              ...makeThread(childThread),
              runtimeMode: "auto",
              lineage: {
                parentThreadId: coordThread,
                relationshipToParent: "subagent",
                rootThreadId: coordThread,
              },
              forkedFrom: { type: "node", nodeId: childTaskId },
            },
          ],
          [
            parallelThread,
            {
              ...makeThread(parallelThread),
              runtimeMode: "auto",
              lineage: {
                parentThreadId: coordThread,
                relationshipToParent: "subagent",
                rootThreadId: coordThread,
              },
              forkedFrom: { type: "node", nodeId: parallelTaskId },
            },
          ],
          [
            deniedThread,
            {
              ...makeThread(deniedThread),
              runtimeMode: "auto",
              lineage: {
                parentThreadId: coordThread,
                relationshipToParent: "subagent",
                rootThreadId: coordThread,
              },
              forkedFrom: { type: "node", nodeId: deniedTaskId },
            },
          ],
        ]);
        const childSubagent: OrchestrationV2Subagent = {
          id: childTaskId,
          threadId: coordThread,
          runId: coordRunId,
          origin: "app_owned",
          driver: piDriver,
          providerInstanceId: model.instanceId,
          modelSelection: model,
          childThreadId: childThread,
          title: "Serial Writer",
          status: "running",
          startedAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
          result: null,
        } as unknown as OrchestrationV2Subagent;
        const makeChildSubagent = (
          taskId: NodeId,
          childThreadId: ThreadId,
          title: string,
        ): OrchestrationV2Subagent =>
          ({
            ...childSubagent,
            id: taskId,
            childThreadId,
            title,
          }) as unknown as OrchestrationV2Subagent;
        const parallelSubagent = makeChildSubagent(
          parallelTaskId,
          parallelThread,
          "Parallel Writer",
        );
        const deniedSubagent = makeChildSubagent(deniedTaskId, deniedThread, "Read-only Writer");
        const subagents = [childSubagent, parallelSubagent, deniedSubagent];

        let resolvedContext!: ResolvedSuiteContext;
        const testLayer = layer.pipe(
          Layer.provideMerge(wtLayer),
          Layer.provideMerge(threadBindingLayer),
          Layer.provideMerge(expertSnapshotLayer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(SessionStore)({
                cookieName: "synthetic",
                legacyCookieName: undefined,
                listActive: () =>
                  Effect.succeed([
                    {
                      sessionId: actorId,
                      permissions: [
                        AuthOrchestrationOperateScope,
                        AuthFilesystemReadScope,
                        AuthFilesystemWriteScope,
                      ],
                    } as never,
                  ]),
              }),
              Layer.succeed(ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(environmentId),
              }),
              Layer.mock(ProviderInstanceRegistry)({
                getInstance: (id) => Effect.succeed(id === model.instanceId ? instance : undefined),
              }),
              providerRegistryOverSnapshot(providerSnapshot),
              Layer.mock(ProjectStoreV2)({
                get: (id) =>
                  Effect.succeed(id === projectId ? Option.some(projectRow) : Option.none()),
              }),
              Layer.mock(ProjectionStoreV2)({
                getThread: (id) => Effect.succeed(threads.get(id) ?? makeThread(id)),
                findThread: (id) => Effect.succeed(threads.get(id) ?? null),
                getThreadWorktreePaths: () =>
                  Effect.succeed(
                    Array.from(threads.values()).flatMap((entry) =>
                      entry.worktreePath !== null
                        ? [{ threadId: entry.id, worktreePath: entry.worktreePath }]
                        : [],
                    ),
                  ),
                getThreadRecords: (_threadId, _fields, filter) =>
                  Effect.succeed({
                    subagents:
                      filter?.subagentIds === undefined
                        ? subagents
                        : subagents.filter((subagent) => filter.subagentIds!.includes(subagent.id)),
                    runs: filter?.runIds?.includes(coordRunId)
                      ? [{ id: coordRunId, ordinal: 1, restartContinuationOfRunId: null }]
                      : [],
                    turnItems: [],
                    messages: [],
                    providerThreads: [],
                    runtimeRequests: [],
                    contextTransfers: [],
                    queuedRuns: [],
                    nodes: [],
                    checkpoints: [],
                  } as never),
              }),
              ServerSettings.layerTest({}),
              Layer.mock(SuiteContextService)({
                read: () => Effect.succeed(resolvedContext),
                authorizeOpenMember: () => Effect.succeed(resolvedContext),
                assertRequiredReferencesAvailable: () => Effect.void,
                assertDelegatedReferencesAvailable: () => Effect.void,
              }),
              Layer.mock(SkillPackageService)({}),
              Layer.succeed(SuiteSessionAdmission, {
                snapshot: {
                  projectLaunch: true,
                  scratchLaunch: true,
                  replay: true,
                  source: "test" as const,
                },
              } as never),
            ),
          ),
          Layer.provideMerge(gitLayer),
        );

        return yield* Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const sql = yield* LinxSqlClient;
          const experts = yield* ExpertSnapshotService;
          const bindings = yield* ThreadBindingRepository;
          const mgr = yield* SuiteWorktreeManager;
          const policy = yield* SuiteV2ExecutionPolicy;

          yield* fs.makeDirectory(repoRoot, { recursive: true });
          const run = (cwd: string, ...args: ReadonlyArray<string>) =>
            git.execute({ operation: "test.git", cwd, args });
          yield* run(repoRoot, "init", "-b", "main");
          yield* fs.writeFileString(path.join(repoRoot, "README.md"), "base\n");
          yield* run(repoRoot, "add", ".");
          yield* run(
            repoRoot,
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=tester@local",
            "commit",
            "-m",
            "init",
          );

          const coordExp = yield* experts.createV2({
            expertId: "exp-coord",
            revision: 1,
            assemblyHash: "a".repeat(64),
            configuration: {
              title: "Coord",
              description: "",
              roleType: "coordinator",
              persona: "Coord",
              instructions: "",
              roleSource: null,
              skillRoots: [],
              references: [],
              nativeTools: [],
              mcpGrants: [],
            },
          });
          const writerExp = yield* experts.createV2({
            expertId: "exp-writer",
            revision: 1,
            assemblyHash: "b".repeat(64),
            configuration: {
              title: "Writer",
              description: "",
              roleType: "specialist",
              persona: "Write",
              instructions: "",
              roleSource: null,
              skillRoots: [],
              references: [],
              nativeTools: [],
              mcpGrants: [],
            },
          });
          const coordSeat = {
            memberKey: "lead",
            roleType: "coordinator" as const,
            expertId: "exp-coord",
            expertRevision: 1,
            enabled: true as const,
            title: "Lead",
            responsibilities: "Lead",
            sandbox: "read-only" as const,
          };
          const writerSeat = {
            memberKey: "writer",
            roleType: "specialist" as const,
            expertId: "exp-writer",
            expertRevision: 1,
            enabled: true,
            title: "Writer",
            responsibilities: "Write",
            sandbox: "workspace-write" as const,
          };
          resolvedContext = {
            suiteContextId: "ctx-shared-test",
            environmentId,
            ownerActor: actorId,
            projectId,
            suiteSnapshotId: "suite-snap-shared",
            scope: { kind: "project" },
            scopeRoot: repoRoot,
            workspaceRoot: repoRoot,
            modelSelection: null,
            taskPermission: null,
            contextRevision: 1,
            snapshot: {
              version: 2,
              suiteId: "suite-shared",
              suiteRevision: 1,
              resolvedWorkflows: [],
              resolvedSeats: [
                {
                  memberKey: "lead",
                  expertId: "exp-coord",
                  snapshotId: coordExp.snapshotId,
                  revision: 1,
                  contentHash: coordExp.contentHash,
                  assemblyHash: coordExp.assemblyHash,
                },
                {
                  memberKey: "writer",
                  expertId: "exp-writer",
                  snapshotId: writerExp.snapshotId,
                  revision: 1,
                  contentHash: writerExp.contentHash,
                  assemblyHash: writerExp.assemblyHash,
                },
              ],
              configuration: {
                name: "Shared",
                coordinator: coordSeat,
                specialists: [writerSeat],
                instructions: "",
                workflows: [],
                referenceSelectors: [],
                policy: {
                  sandbox: "workspace-write",
                  workspaceIsolation: "worktree",
                  approval: "never",
                  maxActiveDelegations: 4,
                },
              },
            },
          };

          yield* sql`
            INSERT INTO suite_definitions (suite_id, name, current_revision, created_at, updated_at)
            VALUES ('suite-shared', 'Shared', 1, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
          `;
          yield* sql`
            INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
            VALUES ('suite-snap-shared', 'suite-shared', 1, '{}', 'hash', '2026-12-10T00:00:00Z')
          `;
          yield* sql`
            INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, context_revision, created_at)
            VALUES ('ctx-shared-test', ${environmentId}, ${projectId}, ${actorId}, 'suite-snap-shared', '{"kind":"project"}', 1, '2026-12-10T00:00:00Z')
          `;
          yield* bindings.bindAndEnqueue({
            idempotencyKey: "bind-coord",
            kind: "suite-member",
            requestHash: "h-coord",
            commandId: CommandId.make("cmd-coord"),
            threadId: coordThread,
            projectId,
            snapshotId: coordExp.snapshotId,
            suiteSnapshotId: "suite-snap-shared",
            suiteContextId: "ctx-shared-test",
            memberKey: "lead",
          });
          yield* bindings.bindAndEnqueue({
            idempotencyKey: "bind-child",
            kind: "suite-v2-delegation",
            requestHash: "h-child",
            commandId: delCmd,
            threadId: childThread,
            parentThreadId: coordThread,
            projectId,
            snapshotId: writerExp.snapshotId,
            suiteSnapshotId: "suite-snap-shared",
            suiteContextId: "ctx-shared-test",
            memberKey: "writer",
          });
          yield* sql`
            INSERT INTO suite_frontstage_slots
            (suite_context_id, environment_id, actor, member_key, generation, thread_id, instance_id, driver_kind, can_read_project_files, launch_model_json)
            VALUES ('ctx-shared-test', ${environmentId}, ${actorId}, 'lead', 1, ${coordThread}, ${model.instanceId}, 'pi', 1, ${canonicalExpertV2Json(model)})
          `;
          yield* policy.lockProvider(coordThread, coordRunId, model, {
            driver: "pi",
            providerInstanceId: model.instanceId,
          });
          assert.deepEqual(
            yield* sql`
              SELECT thread_id, driver_kind FROM suite_v2_run_receipts
              WHERE environment_id = ${environmentId} AND run_id = ${coordRunId}
            `,
            [{ thread_id: coordThread, driver_kind: "pi" }],
          );
          yield* sql`
            INSERT INTO suite_v2_delegations
            (environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id,
             client_request_id, request_hash, command_id, child_thread_id, task_id, instance_id, driver_kind, model_json,
             handoff_targets_json, handoff_receipts_json, can_read_project_files, state, created_at, workspace_mode)
            VALUES (${environmentId}, 'ctx-shared-test', ${actorId}, 'writer', ${coordThread}, 'coord-run-1',
              'req-wt-1', 'h-wt-1', ${delCmd}, ${childThread}, ${childTaskId}, ${model.instanceId}, 'pi', ${canonicalExpertV2Json(model)},
              '[]', '[]', 1, 'accepted', '2026-12-10T00:00:00Z', 'serial')
          `;
          yield* bindings.bindAndEnqueue({
            idempotencyKey: "bind-parallel-child",
            kind: "suite-v2-delegation",
            requestHash: "h-parallel-child",
            commandId: parallelCmd,
            threadId: parallelThread,
            parentThreadId: coordThread,
            projectId,
            snapshotId: writerExp.snapshotId,
            suiteSnapshotId: "suite-snap-shared",
            suiteContextId: "ctx-shared-test",
            memberKey: "writer",
          });
          yield* sql`
            INSERT INTO suite_v2_delegations
            (environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id,
             client_request_id, request_hash, command_id, child_thread_id, task_id, instance_id, driver_kind, model_json,
             handoff_targets_json, handoff_receipts_json, can_read_project_files, task_permission_json,
             state, created_at, workspace_mode)
            VALUES (${environmentId}, 'ctx-shared-test', ${actorId}, 'writer', ${coordThread}, 'coord-run-1',
              'req-wt-parallel', 'h-wt-parallel', ${parallelCmd}, ${parallelThread}, ${parallelTaskId}, ${model.instanceId}, 'pi',
              ${canonicalExpertV2Json(model)}, '[]', '[]', 1,
              ${encodeTaskPermission({ ...NO_WRITE_TASK_PERMISSION, read: true, projectWrite: true })},
              'accepted', '2026-12-10T00:00:00Z', 'parallel')
          `;
          yield* bindings.bindAndEnqueue({
            idempotencyKey: "bind-denied-child",
            kind: "suite-v2-delegation",
            requestHash: "h-denied-child",
            commandId: deniedCmd,
            threadId: deniedThread,
            parentThreadId: coordThread,
            projectId,
            snapshotId: writerExp.snapshotId,
            suiteSnapshotId: "suite-snap-shared",
            suiteContextId: "ctx-shared-test",
            memberKey: "writer",
          });
          yield* sql`
            INSERT INTO suite_v2_delegations
            (environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id,
             client_request_id, request_hash, command_id, child_thread_id, task_id, instance_id, driver_kind, model_json,
             handoff_targets_json, handoff_receipts_json, can_read_project_files, task_permission_json,
             state, created_at, workspace_mode)
            VALUES (${environmentId}, 'ctx-shared-test', ${actorId}, 'writer', ${coordThread}, 'coord-run-1',
              'req-wt-denied', 'h-wt-denied', ${deniedCmd}, ${deniedThread}, ${deniedTaskId}, ${model.instanceId}, 'pi',
              ${canonicalExpertV2Json(model)}, '[]', '[]', 1,
              ${encodeTaskPermission({ ...NO_WRITE_TASK_PERMISSION, read: true, projectWrite: false })},
              'accepted', '2026-12-10T00:00:00Z', 'serial')
          `;

          // Dynamic frontstage escalation attaches shared ctx-wt.
          const attached = yield* policy.ensureWritableWorktreeForThread(coordThread);
          assert.equal(attached.branch, suiteContextWorktreeBranch("ctx-shared-test"));
          assert.isTrue(yield* policy.isAllowedWorktreeBranch(coordThread, attached.branch));
          assert.isFalse(yield* policy.isAllowedWorktreeBranch(coordThread, "wrong-branch"));

          threads.set(coordThread, {
            ...threads.get(coordThread)!,
            worktreePath: attached.worktreePath,
            branch: attached.branch,
          });
          threads.set(childThread, {
            ...threads.get(childThread)!,
            worktreePath: attached.worktreePath,
            branch: attached.branch,
          });

          // Both same-context threads validate cleanly on shared ctx-wt.
          yield* policy.validateWorkspace(coordThread);
          yield* policy.validateWorkspace(childThread);

          // A parallel child on the shared context worktree and a project-write-denied
          // child on a writable workspace must both be refused.
          threads.set(parallelThread, {
            ...threads.get(parallelThread)!,
            worktreePath: attached.worktreePath,
            branch: attached.branch,
          });
          assert.equal(
            (yield* Effect.flip(policy.validateWorkspace(parallelThread)))._tag,
            "SuiteV2ExecutionRefused",
          );
          const parallelWorktree = path.join(worktreesDir, "worktrees", "repo", "parallel-task");
          yield* fs.makeDirectory(path.dirname(parallelWorktree), { recursive: true });
          yield* run(
            repoRoot,
            "worktree",
            "add",
            "-b",
            suiteWorktreeBranch(parallelThread),
            parallelWorktree,
            "HEAD",
          );
          threads.set(parallelThread, {
            ...threads.get(parallelThread)!,
            worktreePath: parallelWorktree,
            branch: suiteWorktreeBranch(parallelThread),
          });
          yield* policy.validateWorkspace(parallelThread);
          assert.isTrue(yield* policy.canWriteWorktree(parallelThread, model.instanceId));
          threads.delete(parallelThread);

          threads.set(deniedThread, {
            ...threads.get(deniedThread)!,
            worktreePath: attached.worktreePath,
            branch: attached.branch,
          });
          assert.equal(
            (yield* Effect.flip(policy.validateWorkspace(deniedThread)))._tag,
            "SuiteV2ExecutionRefused",
          );
          threads.delete(deniedThread);

          // Cross-context overlap on the same path is rejected.
          threads.set(foreignThread, {
            ...makeThread(foreignThread),
            worktreePath: attached.worktreePath,
            branch: attached.branch,
          });
          assert.equal(
            (yield* Effect.flip(policy.validateWorkspace(coordThread)))._tag,
            "SuiteV2ExecutionRefused",
          );
          threads.delete(foreignThread);

          // Single-writer lease blocks coordinator write access while active serial child holds it.
          assert.deepEqual(
            yield* mgr.acquireWriteLease({
              suiteContextId: "ctx-shared-test",
              threadId: childThread,
            }),
            { acquired: true },
          );
          assert.isFalse(yield* policy.canWriteWorktree(coordThread, model.instanceId));
          assert.isTrue(yield* policy.canWriteWorktree(childThread, model.instanceId));

          // Settling serial child checkpoints changes, persists metadata, and releases lease.
          yield* fs.writeFileString(
            path.join(attached.worktreePath, "serial-deliverable.txt"),
            "serial data\n",
          );
          const settledMsg = yield* policy.onDelegatedTaskSettled(childThread, "completed");
          assert.include(settledMsg, "workspaceMode=serial");
          assert.include(settledMsg, "serial-deliverable.txt");
          assert.isTrue(yield* policy.canWriteWorktree(coordThread, model.instanceId));
          const [delRow] = yield* sql<{
            readonly result_commit_sha: string | null;
            readonly changed_files_json: string | null;
          }>`SELECT result_commit_sha, changed_files_json FROM suite_v2_delegations WHERE child_thread_id = ${childThread}`;
          assert.isNotNull(delRow?.result_commit_sha);
          assert.include(delRow?.changed_files_json ?? "", "serial-deliverable.txt");
        }).pipe(
          Effect.provide(testLayer),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
