import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as T3Sqlite from "../../persistence/Sqlite.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import * as LinxSqlite from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import * as Bindings from "../thread/ThreadBindingRepository.ts";
import { SuiteArtifactService } from "./SuiteArtifactService.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import { SuiteDraftStore } from "./SuiteDraftStore.ts";
import { SuiteGateStore } from "./SuiteGateStore.ts";
import * as Delegation from "./SuiteV2DelegationService.ts";
import { SuiteV2ExecutionPolicy } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";

const native = Layer.mergeAll(Receipts.layer, Projections.layer).pipe(
  Layer.provide(T3Sqlite.layerMemory),
);
const services = Delegation.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(native, Bindings.layer)),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ExpertSnapshotService)({}),
      Layer.mock(SuiteArtifactService)({}),
      Layer.mock(SuiteContextService)({}),
      Layer.mock(SuiteDraftStore)({}),
      Layer.mock(SuiteGateStore)({}),
      Layer.mock(SuiteV2ExecutionPolicy)({}),
      Layer.mock(SuiteV2Service)({}),
    ),
  ),
  Layer.provideMerge(LinxSqlite.layer(":memory:")),
  Layer.provide(NodeServices.layer),
);

const parent = ThreadId.make("linx:suite:v2:coordinator:synthetic");
const parentRun = RunId.make("parent-run");
const childRun = RunId.make("child-first-run");
const projectId = ProjectId.make("synthetic-project");
const providerInstanceId = ProviderInstanceId.make("pi");
const driver = ProviderDriverKind.make("pi");
const modelSelection = { instanceId: providerInstanceId, model: "native-model" };
const commandId = CommandId.make(IdAllocator.SUITE_V2_DELEGATION_COMMAND_PREFIX + "synthetic");
const child = IdAllocator.derive.delegatedTaskThread({ commandId });
const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
const firstMessage = IdAllocator.derive.delegatedTaskMessage({ commandId });

const seedReservation = Effect.fnUntraced(function* (nativeSubmission: 0 | 1 | null) {
  const sql = yield* LinxSqlite.LinxSqlClient;
  const bindings = yield* Bindings.ThreadBindingRepository;
  const stamp = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO expert_snapshots
    (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
    VALUES ('expert-snapshot', 'expert', 1, '{}', 'hash', ${stamp})`;
  yield* sql`INSERT INTO suite_snapshots
    (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
    VALUES ('suite-snapshot', 'suite', 1, '{}', 'hash', ${stamp})`;
  yield* sql`INSERT INTO suite_contexts
    (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, created_at)
    VALUES ('context', 'env', ${projectId}, 'actor', 'suite-snapshot', '{}', ${stamp})`;
  const common = {
    requestHash: "hash",
    projectId,
    snapshotId: "expert-snapshot",
    suiteSnapshotId: "suite-snapshot",
    suiteContextId: "context",
  };
  yield* bindings.bindAndEnqueue({
    ...common,
    idempotencyKey: parent,
    commandId: parent,
    kind: "suite-member",
    threadId: parent,
    memberKey: "lead",
  });
  yield* bindings.bindAndEnqueue({
    ...common,
    idempotencyKey: commandId,
    commandId,
    kind: "suite-v2-delegation",
    threadId: child,
    parentThreadId: parent,
    memberKey: "member",
  });
  yield* sql`INSERT INTO suite_v2_delegations
    (environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id,
     client_request_id, request_hash, command_id, child_thread_id, task_id, instance_id, model_json,
     handoff_targets_json, handoff_receipts_json, can_read_project_files, state, created_at, native_submission_started)
    VALUES ('env', 'context', 'actor', 'member', ${parent}, ${parentRun}, 'request', 'hash',
      ${commandId}, ${child}, ${taskId}, ${providerInstanceId}, ${canonicalExpertV2Json(modelSelection)},
      '[]', '[]', 1, 'pending', ${stamp}, ${nativeSubmission})`;
});

const projectThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const native = yield* Projections.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* native.apply({
    id: EventId.make(`${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      id: threadId,
      projectId,
      title: threadId,
      providerInstanceId,
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: threadId === parent ? null : parent,
        relationshipToParent: threadId === parent ? null : "subagent",
        rootThreadId: parent,
      },
      forkedFrom: threadId === parent ? null : { type: "node", nodeId: taskId },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      createdBy: "user",
      creationSource: "web",
    },
  });
});

const projectRun = Effect.fnUntraced(function* (
  threadId: ThreadId,
  runId: RunId,
  messageId: MessageId,
  status: OrchestrationV2Run["status"],
) {
  const native = yield* Projections.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const rootNodeId = NodeId.make(`${runId}:root`);
  yield* native.apply({
    id: EventId.make(`${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: runId === childRun ? 1 : 2,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: messageId,
      rootNodeId,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: null,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
});

const projectTask = Effect.fnUntraced(function* (
  status: OrchestrationV2Subagent["status"],
  disposed: boolean,
) {
  const native = yield* Projections.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* native.apply({
    id: EventId.make(`task:${status}:${disposed}`),
    type: "subagent.updated",
    threadId: parent,
    runId: parentRun,
    nodeId: taskId,
    occurredAt: now,
    payload: {
      id: taskId,
      threadId: parent,
      runId: parentRun,
      parentNodeId: NodeId.make("parent-root"),
      origin: "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: child,
      nativeTaskRef: null,
      prompt: "Synthetic task",
      title: null,
      model: modelSelection.model,
      modelSelection,
      status,
      result: null,
      startedAt: now,
      completedAt: status === "running" ? null : now,
      updatedAt: now,
      ...(disposed ? { completionDelivery: { state: "disposed", observedByRunId: null } } : {}),
    },
  });
});

const readReservation = Effect.gen(function* () {
  const sql = yield* LinxSqlite.LinxSqlClient;
  const [row] = yield* sql<{
    state: string;
    recovery_diagnostic: string | null;
    native_submission_started: number | null;
  }>`SELECT state, recovery_diagnostic, native_submission_started
      FROM suite_v2_delegations WHERE command_id = ${commandId}`;
  return row;
});

it.effect(
  "retains claimed quota through an unverified native receipt until the exact child Run appears",
  () =>
    Effect.gen(function* () {
      yield* runLinxMigrations;
      yield* seedReservation(0);
      yield* projectThread(parent);
      yield* projectRun(parent, parentRun, MessageId.make("parent-message"), "completed");
      const recovery = yield* Delegation.SuiteV2DelegationService;
      const bindings = yield* Bindings.ThreadBindingRepository;
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      yield* receipts.upsert({
        commandId,
        threadId: parent,
        commandType: "delegated_task.request",
        status: "accepted",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        error: null,
      });

      yield* recovery.reconcile();
      assert.deepEqual(yield* readReservation, {
        state: "pending",
        recovery_diagnostic: "native_task_projection_pending",
        native_submission_started: 1,
      });
      yield* TestClock.adjust("6 minutes");
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.recovery_diagnostic, "native_identity_unverified");
      assert.isNull((yield* bindings.getBinding(child))?.runId);

      yield* projectThread(child);
      yield* projectTask("running", false);
      yield* projectRun(
        child,
        RunId.make("unrelated-run"),
        MessageId.make("unrelated-message"),
        "completed",
      );
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, "pending");

      yield* projectRun(child, childRun, firstMessage, "completed");
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, "accepted");
      assert.equal((yield* bindings.getBinding(child))?.runId, childRun);
      assert.equal((yield* bindings.getOutbox(commandId))?.state, "sent");

      yield* projectTask("cancelled", false);
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, "accepted");
      yield* projectTask("cancelled", true);
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, "released");
    }).pipe(Effect.provide(services)),
);

it.effect("releases a provably unsent reservation after the parent has finished", () =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    yield* seedReservation(0);
    yield* projectThread(parent);
    yield* projectRun(parent, parentRun, MessageId.make("parent-message"), "completed");
    const recovery = yield* Delegation.SuiteV2DelegationService;
    yield* recovery.reconcile();
    assert.deepEqual(yield* readReservation, {
      state: "failed",
      recovery_diagnostic: "parent_stopped_before_submission",
      native_submission_started: 0,
    });
    const bindings = yield* Bindings.ThreadBindingRepository;
    assert.equal((yield* bindings.getOutbox(commandId))?.state, "failed");
  }).pipe(Effect.provide(services)),
);
