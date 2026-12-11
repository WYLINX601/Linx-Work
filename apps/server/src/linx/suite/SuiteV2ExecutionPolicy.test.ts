import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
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
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "../thread/ThreadBindingRepository.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import {
  layer,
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
            policy.lockProvider(id, RunId.make("suite-run"), model),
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
