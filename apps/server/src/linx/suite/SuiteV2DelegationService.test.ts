import { hasWorkflowConflict } from "./SuiteCoordinatorSelection.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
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

import { OrchestratorMcpService } from "../../mcp/OrchestratorMcpService.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as T3Sqlite from "../../persistence/Sqlite.ts";
import { ExpertSnapshotService, layer as expertLayer } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import * as LinxSqlite from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import * as Bindings from "../thread/ThreadBindingRepository.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import * as Delegation from "./SuiteV2DelegationService.ts";
import { SuiteV2ExecutionPolicy, type SuiteActiveCaller } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";

const native = Layer.mergeAll(Receipts.layer, Projections.layer).pipe(
  Layer.provide(T3Sqlite.layerMemory),
);
const services = Delegation.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(native, Bindings.layer)),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ExpertSnapshotService)({}),
      Layer.mock(SuiteContextService)({}),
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

it.effect.each([
  ["completed", "cancelled", "accepted"],
  ["interrupted", "cancelled", "released"],
  ["failed", "failed", "released"],
] as const)(
  "reconciles quota for %s Run and %s task after verified disposal",
  ([runStatus, taskStatus, expected]) =>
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

      yield* projectRun(child, childRun, firstMessage, runStatus);
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, "accepted");
      assert.equal((yield* bindings.getBinding(child))?.runId, childRun);
      assert.equal((yield* bindings.getOutbox(commandId))?.state, "sent");

      yield* projectTask(taskStatus, false);
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, "accepted");
      yield* projectTask(taskStatus, true);
      yield* recovery.reconcile();
      assert.equal((yield* readReservation)?.state, expected);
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

it.effect("releases only definitely unsent reservations for an unverifiable coordinator", () =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    yield* seedReservation(0);
    yield* projectThread(parent);
    yield* projectRun(parent, parentRun, MessageId.make("parent-message"), "running");
    const recovery = yield* Delegation.SuiteV2DelegationService;
    yield* recovery.reconcile();
    yield* recovery.reconcile();
    assert.deepEqual(yield* readReservation, {
      state: "failed",
      recovery_diagnostic: "coordinator_driver_unverified",
      native_submission_started: 0,
    });
    const bindings = yield* Bindings.ThreadBindingRepository;
    assert.equal((yield* bindings.getOutbox(commandId))?.state, "failed");
  }).pipe(Effect.provide(services)),
);

it.effect("keeps an unsent Pi reservation retryable but releases one owned by a non-Pi slot", () =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    yield* seedReservation(0);
    yield* projectThread(parent);
    yield* projectRun(parent, parentRun, MessageId.make("parent-message"), "running");
    const sql = yield* LinxSqlite.LinxSqlClient;
    yield* sql`UPDATE suite_v2_delegations SET driver_kind = 'pi' WHERE command_id = ${commandId}`;
    yield* sql`INSERT INTO suite_frontstage_slots
      (suite_context_id, environment_id, actor, member_key, generation, thread_id, instance_id,
        driver_kind, can_read_project_files, launch_model_json)
      VALUES ('context', 'env', 'actor', 'lead', 1, ${parent}, ${providerInstanceId},
        'pi', 1, ${canonicalExpertV2Json(modelSelection)})`;
    const service = yield* Delegation.SuiteV2DelegationService;
    yield* service.reconcile();
    assert.equal((yield* readReservation)?.state, "pending");
    yield* sql`UPDATE suite_frontstage_slots SET driver_kind = 'codex' WHERE thread_id = ${parent}`;
    yield* service.reconcile();
    assert.equal((yield* readReservation)?.state, "failed");
    assert.equal((yield* readReservation)?.recovery_diagnostic, "coordinator_driver_unverified");
  }).pipe(Effect.provide(services)),
);

it.effect("retains uncertain legacy reservations until a native rejection is verified", () =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    yield* seedReservation(null);
    yield* projectThread(parent);
    const recovery = yield* Delegation.SuiteV2DelegationService;
    yield* recovery.reconcile();
    assert.equal((yield* readReservation)?.state, "pending");
    const receipts = yield* Receipts.CommandReceiptStoreV2;
    yield* receipts.upsert({
      commandId,
      threadId: parent,
      commandType: "delegated_task.request",
      status: "rejected",
      acceptedAt: yield* DateTime.now,
      resultSequence: 1,
      error: null,
    });
    yield* recovery.reconcile();
    assert.equal((yield* readReservation)?.state, "failed");
  }).pipe(Effect.provide(services)),
);

it.effect(
  "rejects missing seat and Context models before target validation, quota or dispatch",
  () =>
    Effect.gen(function* () {
      yield* runLinxMigrations;
      yield* projectThread(parent);
      const projections = yield* Projections.ProjectionStoreV2;
      const experts = yield* ExpertSnapshotService;
      const sql = yield* LinxSqlite.LinxSqlClient;
      const seat = {
        memberKey: "member",
        roleType: "specialist",
        expertId: "specialist",
        expertRevision: 1,
        enabled: true,
        title: "Specialist",
        responsibilities: "Read",
      } as const;
      const environmentId = EnvironmentId.make("env");
      const thread = yield* projections.getThread(parent);
      for (const variant of ["first-variant", "second-variant"] as const) {
        const expert = yield* experts.createV2({
          expertId: seat.expertId,
          revision: variant === "second-variant" ? 2 : 1,
          assemblyHash: "a".repeat(64),
          configuration: {
            title: seat.title,
            description: "",
            roleType: seat.roleType,
            persona: "Read",
            instructions: "",
            roleSource: null,
            skillRoots: [],
            references: [],
            nativeTools: [],
            mcpGrants: [],
          },
        });
        const caller: SuiteActiveCaller = {
          frontstageGeneration: 1,
          runId: parentRun,
          thread,
          role: "coordinator-root",
          memberKey: "lead",
          expertId: "lead",
          actor: { environmentId, actor: "actor", canReadProjectFiles: true },
          context: {
            suiteContextId: "context",
            environmentId,
            ownerActor: "actor",
            projectId,
            suiteSnapshotId: "suite-snapshot",
            scope: { kind: "project" },
            scopeRoot: "/project",
            workspaceRoot: null,
            modelSelection: null,
            contextRevision: 1,
            snapshot: {
              version: 2,
              suiteId: "suite",
              suiteRevision: 1,
              resolvedWorkflows: [],
              resolvedSeats: [
                {
                  memberKey: seat.memberKey,
                  expertId: expert.expertId,
                  snapshotId: expert.snapshotId,
                  revision: expert.revision,
                  contentHash: expert.contentHash,
                  assemblyHash: expert.assemblyHash,
                },
              ],
              configuration: {
                name: "Suite",
                coordinator: {
                  ...seat,
                  memberKey: "lead",
                  expertId: "lead",
                  roleType: "coordinator",
                },
                specialists: [{ ...seat, expertRevision: expert.revision }],
                instructions: "",
                workflows: [],
                referenceSelectors: [],
                policy: {
                  sandbox: "read-only",
                  workspaceIsolation: "shared",
                  approval: "never",
                  maxActiveDelegations: 1,
                },
              },
            },
          },
        };
        const dispatch = Delegation.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(SuiteContextService)({}),
              Layer.mock(SuiteV2ExecutionPolicy)({
                activeCaller: () => Effect.succeed(caller),
                validateModel: () => Effect.die("No model must reach target validation."),
              }),
              Layer.mock(SuiteV2Service)({}),
            ),
          ),
        );
        const result = yield* Effect.gen(function* () {
          const service = yield* Delegation.SuiteV2DelegationService;
          return yield* Effect.flip(
            service.delegate(
              {
                environmentId,
                capabilities: new Set(),
                issuedAt: 0,
                requestNamespace: "test",
                client: undefined,
                thread: { threadId: parent, providerSessionId: "session", providerInstanceId },
              },
              {
                memberKey: seat.memberKey,
                clientRequestId: "request",
                objective: "read",
                acceptance: "",
              },
            ),
          );
        }).pipe(
          Effect.provide(
            Layer.merge(
              dispatch,
              Layer.mock(OrchestratorMcpService)({
                resolveSuiteV2ParentRun: () => Effect.succeed(parentRun),
              }),
            ),
          ),
        );
        assert.equal(result.code, "launch_failed");
        assert.deepEqual(yield* sql`SELECT * FROM suite_v2_delegations`, []);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(native, expertLayer, Bindings.layer).pipe(
          Layer.provideMerge(LinxSqlite.layer(":memory:")),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("preserves coordinator selection including null across released generations", () =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    yield* seedReservation(0);
    const sql = yield* LinxSqlite.LinxSqlClient;
    const conflicts = (workflow: string | null) =>
      hasWorkflowConflict(sql, "context", "lead", workflow);
    assert.isFalse(yield* conflicts("review"));
    yield* sql`INSERT INTO suite_frontstage_slots
      (suite_context_id, environment_id, actor, member_key, generation, thread_id, instance_id,
        driver_kind, can_read_project_files, launch_model_json, released_at)
      VALUES ('context', 'env', 'actor', 'lead', 1, ${parent}, ${providerInstanceId},
        'pi', 1, ${canonicalExpertV2Json(modelSelection)}, '2026-01-01')`;
    assert.isTrue(yield* conflicts("review"));
    assert.isFalse(yield* conflicts(null));
    yield* sql`UPDATE suite_frontstage_slots SET workflow_id = 'review' WHERE thread_id = ${parent}`;
    assert.isFalse(yield* conflicts("review"));
    assert.isTrue(yield* conflicts(null));
    assert.isTrue(yield* conflicts("other"));
  }).pipe(Effect.provide(services)),
);
