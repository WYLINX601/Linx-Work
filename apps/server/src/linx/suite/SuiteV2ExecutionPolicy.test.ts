import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";

import { SessionStore } from "../../auth/SessionStore.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { layer as sqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import Migration015 from "../persistence/Migrations/015_SuiteFrontstageSlots.ts";
import Migration027 from "../persistence/Migrations/027_SuiteIsolatedReplay.ts";
import Migration026 from "../persistence/Migrations/026_SuiteProviderInputEvidence.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "../thread/ThreadBindingRepository.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import {
  layer,
  mergeSkillClosure,
  SuiteV2ExecutionPolicy,
  suiteV2ChildPrefix,
  suiteV2CoordinatorPrefix,
  suiteV2MemberPrefix,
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
