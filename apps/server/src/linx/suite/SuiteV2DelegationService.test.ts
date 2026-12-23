import { hasWorkflowConflict } from "./SuiteCoordinatorSelection.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import {
  OrchestratorMcpService,
  type OrchestratorMcpServiceShape,
} from "../../mcp/OrchestratorMcpService.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Projections from "../../orchestration-v2/ProjectionStore.ts";
import * as T3Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ExpertSnapshotService, layer as expertLayer } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import * as LinxSqlite from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import * as Bindings from "../thread/ThreadBindingRepository.ts";
import { SuiteContextService, type ResolvedSuiteContext } from "./SuiteContextService.ts";
import * as Delegation from "./SuiteV2DelegationService.ts";
import { SuiteV2ExecutionPolicy, type SuiteActiveCaller } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2DelegationAuthority } from "./SuiteV2DelegationAuthority.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { SuiteScratchReservations } from "./SuiteScratchReservations.ts";
import { suiteContextWorktreeBranch, suiteWorktreeBranch } from "./SuiteWorktree.ts";
import { layer as suiteWorktreeManagerLayer } from "./SuiteWorktreeManager.ts";

const native = Layer.mergeAll(Receipts.layer, Projections.layer).pipe(
  Layer.provide(T3Sqlite.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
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
            taskPermission: null,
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
          taskPermission: null,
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

it.effect(
  "narrows delegated child task permissions and persists them on the child binding and reservation",
  () =>
    Effect.gen(function* () {
      yield* runLinxMigrations;
      const projections = yield* Projections.ProjectionStoreV2;
      const sql = yield* LinxSqlite.LinxSqlClient;
      const experts = yield* ExpertSnapshotService;
      const bindings = yield* Bindings.ThreadBindingRepository;
      const environmentId = EnvironmentId.make("env-delegation-permission");
      yield* projectThread(parent);
      const parentThread = yield* projections.getThread(parent);
      const seat = {
        memberKey: "member",
        roleType: "specialist" as const,
        expertId: "specialist",
        expertRevision: 1,
        enabled: true,
        title: "Specialist",
        responsibilities: "Read",
      };
      const expert = yield* experts.createV2({
        expertId: seat.expertId,
        revision: 1,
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
          nativeTools: ["read_file"],
          mcpGrants: [{ connectionId: "mcp-1", revision: 1, tools: ["search"] }],
        },
      });
      const context: ResolvedSuiteContext = {
        suiteContextId: "context",
        environmentId,
        ownerActor: "actor",
        projectId,
        suiteSnapshotId: "suite-snapshot",
        scope: { kind: "project" },
        scopeRoot: "/project",
        workspaceRoot: null,
        modelSelection,
        taskPermission: {
          chat: true,
          read: true,
          scratchWrite: false,
          projectWrite: true,
          mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
          nativeTools: ["read_file"],
          delegate: true,
        },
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
              revision: 1,
              contentHash: expert.contentHash,
              assemblyHash: expert.assemblyHash,
            },
          ],
          configuration: {
            name: "Suite",
            coordinator: {
              memberKey: "lead",
              expertId: "lead",
              expertRevision: 1,
              title: "Lead",
              responsibilities: "Lead",
              roleType: "coordinator",
              enabled: true,
              sandbox: "workspace-write",
            },
            specialists: [seat],
            instructions: "",
            workflows: [],
            referenceSelectors: [],
            policy: { maxActiveDelegations: 4 },
          },
        },
      };
      const caller: SuiteActiveCaller = {
        frontstageGeneration: 1,
        runId: parentRun,
        thread: parentThread,
        role: "coordinator-root",
        memberKey: "lead",
        expertId: "lead",
        actor: {
          environmentId,
          actor: "actor",
          canReadProjectFiles: true,
          canWriteProjectFiles: true,
        },
        context,
        taskPermission: {
          chat: true,
          read: true,
          scratchWrite: false,
          projectWrite: true,
          mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
          nativeTools: ["read_file"],
          delegate: true,
        },
      };
      let scratchPrepared = 0;
      let scratchFails = false;
      const dispatchLayer = Delegation.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SuiteContextService)({
              authorizeOpenMember: () => Effect.succeed(context),
              assertRequiredReferencesAvailable: () => Effect.void,
              listSeatReferences: () => Effect.succeed([]),
            }),
            Layer.mock(SuiteV2ExecutionPolicy)({
              activeCaller: () => Effect.succeed(caller),
              validateModel: () => Effect.succeed(driver),
            }),
            Layer.mock(SuiteV2Service)({ assertActiveSeat: () => Effect.void }),
            Layer.succeed(SuiteScratchReservations, {
              prepare: (input: {
                readonly commandId: CommandId;
                readonly taskPermissionJson?: string | null;
              }) =>
                Effect.suspend(() => {
                  scratchPrepared += 1;
                  if (scratchFails) return Effect.fail("scratch failed");
                  return Effect.succeed({
                    folder: "/tmp/suite-scratch",
                    commandId: input.commandId,
                  });
                }),
              reconcile: () => Effect.void,
              releaseTerminal: () => Effect.void,
              reclaimReleased: () => Effect.void,
              release: () => Effect.void,
            } as never),
          ),
        ),
      );
      const mcpMock = Layer.mock(OrchestratorMcpService)({
        resolveSuiteV2ParentRun: () => Effect.succeed(parentRun),
        delegateTaskWithCommand: (
          _scope: Parameters<OrchestratorMcpServiceShape["delegateTaskWithCommand"]>[0],
          nativeInput: Parameters<OrchestratorMcpServiceShape["delegateTaskWithCommand"]>[1],
          delegatedCommandId: Parameters<OrchestratorMcpServiceShape["delegateTaskWithCommand"]>[2],
        ) =>
          Effect.gen(function* () {
            const permit = yield* SuiteV2DelegationAuthority;
            permit?.onDispatchStart?.();
            void permit;
            const derivedChildId = IdAllocator.derive.delegatedTaskThread({
              commandId: delegatedCommandId,
            });
            const derivedTaskId = IdAllocator.derive.delegatedTaskNode({
              commandId: delegatedCommandId,
            });
            const derivedMsgId = IdAllocator.derive.delegatedTaskMessage({
              commandId: delegatedCommandId,
            });
            const derivedRunId = RunId.make(`run:${delegatedCommandId}`);
            const now = yield* DateTime.now;
            yield* projections.apply({
              id: EventId.make(`${delegatedCommandId}:child`),
              type: "thread.created",
              threadId: derivedChildId,
              occurredAt: now,
              payload: {
                id: derivedChildId,
                projectId,
                title: nativeInput.title ?? derivedChildId,
                providerInstanceId,
                modelSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: parent,
                  relationshipToParent: "subagent",
                  rootThreadId: parent,
                },
                forkedFrom: { type: "node", nodeId: derivedTaskId },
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
            yield* projections.apply({
              id: EventId.make(`${delegatedCommandId}:run`),
              type: "run.created",
              threadId: derivedChildId,
              runId: derivedRunId,
              nodeId: NodeId.make(`${derivedRunId}:root`),
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: derivedRunId,
                threadId: derivedChildId,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: derivedMsgId,
                rootNodeId: NodeId.make(`${derivedRunId}:root`),
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            });
            yield* projections.apply({
              id: EventId.make(`${delegatedCommandId}:task`),
              type: "subagent.updated",
              threadId: parent,
              runId: parentRun,
              nodeId: derivedTaskId,
              occurredAt: now,
              payload: {
                id: derivedTaskId,
                threadId: parent,
                runId: parentRun,
                parentNodeId: NodeId.make("parent-root"),
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId,
                providerThreadId: null,
                childThreadId: derivedChildId,
                nativeTaskRef: null,
                prompt: nativeInput.task,
                title: nativeInput.title ?? derivedTaskId,
                model: modelSelection.model,
                modelSelection,
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            });
            return { taskId: derivedTaskId } as never;
          }).pipe(Effect.orDie),
      });
      const result = yield* Effect.gen(function* () {
        yield* sql`
          INSERT INTO suite_definitions (suite_id, name, current_revision, created_at, updated_at)
          VALUES ('suite', 'Suite', 1, '2026-01-01', '2026-01-01')
        `;
        yield* sql`
          INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
          VALUES ('suite-snapshot', 'suite', 1, '{}', 'hash', '2026-01-01')
        `;
        yield* sql`
          INSERT INTO suite_contexts
            (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id,
             scope_json, task_permission_json, created_at)
          VALUES ('context', ${environmentId}, ${projectId}, 'actor', 'suite-snapshot',
            '{"kind":"project"}', ${JSON.stringify(context.taskPermission)}, '2026-01-01')
        `;
        yield* bindings.bindAndEnqueue({
          idempotencyKey: parent,
          commandId: parent,
          kind: "suite-member",
          requestHash: "h-parent",
          threadId: parent,
          projectId,
          snapshotId: expert.snapshotId,
          suiteSnapshotId: "suite-snapshot",
          suiteContextId: "context",
          memberKey: "lead",
        });
        yield* sql`
          INSERT INTO suite_frontstage_slots
            (suite_context_id, environment_id, actor, member_key, generation, thread_id, instance_id,
             driver_kind, can_read_project_files, launch_model_json)
          VALUES ('context', ${environmentId}, 'actor', 'lead', 1, ${parent},
            ${providerInstanceId}, 'pi', 1, ${canonicalExpertV2Json(modelSelection)})
        `;
        const service = yield* Delegation.SuiteV2DelegationService;
        yield* service.delegate(
          {
            environmentId,
            capabilities: new Set<"orchestration">(["orchestration"]),
            issuedAt: 0,
            requestNamespace: "test",
            client: undefined,
            thread: {
              threadId: parent,
              providerSessionId: "session",
              providerInstanceId,
            },
          },
          {
            memberKey: seat.memberKey,
            clientRequestId: "delegated-permission",
            objective: "Read the project",
            acceptance: "ok",
            workspaceMode: "read-only",
            taskPermission: {
              read: true,
              projectWrite: true,
              mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
              nativeTools: ["read_file"],
              delegate: true,
            },
          },
        );
        const [delegation] = yield* sql<{
          task_permission_json: string | null;
          child_thread_id: string;
        }>`
          SELECT task_permission_json, child_thread_id FROM suite_v2_delegations
          WHERE client_request_id = 'delegated-permission'
        `;
        const binding =
          delegation?.child_thread_id === undefined
            ? null
            : yield* bindings.getBinding(delegation.child_thread_id);
        return { delegation, binding, scratchPrepared };
      }).pipe(Effect.provide(Layer.merge(dispatchLayer, mcpMock)));
      assert.equal(
        result.delegation?.task_permission_json,
        JSON.stringify({
          chat: true,
          read: true,
          scratchWrite: false,
          projectWrite: true,
          mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
          nativeTools: ["read_file"],
          delegate: true,
        }),
      );
      assert.deepEqual(result.binding?.taskPermission, {
        chat: true,
        read: true,
        scratchWrite: false,
        projectWrite: true,
        mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
        nativeTools: ["read_file"],
        delegate: true,
      });
      assert.equal(result.binding?.threadId, result.delegation?.child_thread_id);
      assert.equal(result.scratchPrepared, 0);

      scratchFails = true;
      const scratchContext: ResolvedSuiteContext = {
        ...context,
        scope: { kind: "scratch" },
        snapshot: {
          ...context.snapshot,
          configuration: {
            ...context.snapshot.configuration,
            policy: { maxActiveDelegations: 4 },
          },
        },
        taskPermission: { ...context.taskPermission!, scratchWrite: true },
      };
      const scratchCaller: SuiteActiveCaller = {
        ...caller,
        context: scratchContext,
        taskPermission: { ...caller.taskPermission!, scratchWrite: true },
      };
      const scratchDispatchLayer = Delegation.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SuiteContextService)({
              authorizeOpenMember: () => Effect.succeed(scratchContext),
              assertRequiredReferencesAvailable: () => Effect.void,
              listSeatReferences: () => Effect.succeed([]),
            }),
            Layer.mock(SuiteV2ExecutionPolicy)({
              activeCaller: () => Effect.succeed(scratchCaller),
              validateModel: () => Effect.succeed(driver),
            }),
            Layer.mock(SuiteV2Service)({ assertActiveSeat: () => Effect.void }),
            Layer.succeed(SuiteScratchReservations, {
              prepare: () => Effect.fail("scratch failed"),
              reconcile: () => Effect.void,
              releaseTerminal: () => Effect.void,
              reclaimReleased: () => Effect.void,
              release: () => Effect.void,
            } as never),
          ),
        ),
      );
      const scratchResult = yield* Effect.gen(function* () {
        const service = yield* Delegation.SuiteV2DelegationService;
        return yield* Effect.result(
          service.delegate(
            {
              environmentId,
              capabilities: new Set<"orchestration">(["orchestration"]),
              issuedAt: 0,
              requestNamespace: "test-scratch-failure",
              client: undefined,
              thread: { threadId: parent, providerSessionId: "session", providerInstanceId },
            },
            {
              memberKey: seat.memberKey,
              clientRequestId: "delegated-scratch-failure",
              objective: "Write Scratch",
              acceptance: "ok",
              workspaceMode: "read-only",
              taskPermission: { read: true, scratchWrite: true, delegate: true },
            },
          ),
        );
      }).pipe(Effect.provide(Layer.merge(scratchDispatchLayer, mcpMock)));
      assert.equal(scratchResult._tag, "Failure");
      const [failed] = yield* sql<{
        state: string;
        recovery_diagnostic: string | null;
        command_id: string;
      }>`
        SELECT state, recovery_diagnostic, command_id FROM suite_v2_delegations
        WHERE client_request_id = 'delegated-scratch-failure'
      `;
      assert.equal(failed?.state, "failed");
      assert.equal(failed?.recovery_diagnostic, "scratch_reservation_failed");
      const outbox = yield* Bindings.ThreadBindingRepository;
      const failedOutbox = failed === undefined ? null : yield* outbox.getOutbox(failed.command_id);
      assert.equal(failedOutbox?.state, "failed");

      const legacyCaller: SuiteActiveCaller = { ...scratchCaller, taskPermission: null };
      const legacyDispatchLayer = Delegation.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SuiteContextService)({
              authorizeOpenMember: () =>
                Effect.succeed({ ...scratchContext, taskPermission: null }),
              assertRequiredReferencesAvailable: () => Effect.void,
              listSeatReferences: () => Effect.succeed([]),
            }),
            Layer.mock(SuiteV2ExecutionPolicy)({
              activeCaller: () => Effect.succeed(legacyCaller),
              validateModel: () => Effect.succeed(driver),
            }),
            Layer.mock(SuiteV2Service)({ assertActiveSeat: () => Effect.void }),
          ),
        ),
      );
      const legacyResult = yield* Effect.gen(function* () {
        const service = yield* Delegation.SuiteV2DelegationService;
        return yield* Effect.result(
          service.delegate(
            {
              environmentId,
              capabilities: new Set<"orchestration">(["orchestration"]),
              issuedAt: 0,
              requestNamespace: "test-legacy-permission",
              client: undefined,
              thread: { threadId: parent, providerSessionId: "session", providerInstanceId },
            },
            {
              memberKey: seat.memberKey,
              clientRequestId: "delegated-legacy-permission",
              objective: "Read",
              acceptance: "ok",
              workspaceMode: "read-only",
              taskPermission: { read: true, delegate: true },
            },
          ),
        );
      }).pipe(Effect.provide(Layer.merge(legacyDispatchLayer, mcpMock)));
      assert.equal(legacyResult._tag, "Failure");
      if (legacyResult._tag === "Failure" && "code" in legacyResult.failure) {
        assert.equal(legacyResult.failure.code, "revision_conflict");
      }
      const deniedResult = yield* Effect.gen(function* () {
        const service = yield* Delegation.SuiteV2DelegationService;
        return yield* Effect.result(
          service.delegate(
            {
              environmentId,
              capabilities: new Set<"orchestration">(["orchestration"]),
              issuedAt: 0,
              requestNamespace: "test-denied-permission",
              client: undefined,
              thread: { threadId: parent, providerSessionId: "session", providerInstanceId },
            },
            {
              memberKey: seat.memberKey,
              clientRequestId: "delegated-denied-permission",
              objective: "Read",
              acceptance: "ok",
              workspaceMode: "read-only",
              taskPermission: { read: true, delegate: true, nativeTools: ["missing"] },
            },
          ),
        );
      }).pipe(Effect.provide(Layer.merge(scratchDispatchLayer, mcpMock)));
      assert.equal(deniedResult._tag, "Failure");
      if (deniedResult._tag === "Failure" && "code" in deniedResult.failure) {
        assert.equal(deniedResult.failure.code, "forbidden");
        assert.include(deniedResult.failure.message, "native:missing");
      }
      const noDelegateCaller = {
        ...scratchCaller,
        taskPermission: { ...scratchCaller.taskPermission!, delegate: false },
      };
      const noDelegateLayer = Delegation.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(SuiteContextService)({
              authorizeOpenMember: () => Effect.succeed(scratchContext),
              assertRequiredReferencesAvailable: () => Effect.void,
              listSeatReferences: () => Effect.succeed([]),
            }),
            Layer.mock(SuiteV2ExecutionPolicy)({
              activeCaller: () => Effect.succeed(noDelegateCaller),
              validateModel: () => Effect.succeed(driver),
            }),
            Layer.mock(SuiteV2Service)({ assertActiveSeat: () => Effect.void }),
          ),
        ),
      );
      const noDelegateResult = yield* Effect.gen(function* () {
        const service = yield* Delegation.SuiteV2DelegationService;
        return yield* Effect.result(
          service.delegate(
            {
              environmentId,
              capabilities: new Set<"orchestration">(["orchestration"]),
              issuedAt: 0,
              requestNamespace: "test-no-delegate",
              client: undefined,
              thread: { threadId: parent, providerSessionId: "session", providerInstanceId },
            },
            {
              memberKey: seat.memberKey,
              clientRequestId: "delegated-no-delegate",
              objective: "Read",
              acceptance: "ok",
              workspaceMode: "read-only",
              taskPermission: { read: true, delegate: true },
            },
          ),
        );
      }).pipe(Effect.provide(Layer.merge(noDelegateLayer, mcpMock)));
      assert.equal(noDelegateResult._tag, "Failure");
      if (noDelegateResult._tag === "Failure" && "code" in noDelegateResult.failure) {
        assert.equal(noDelegateResult.failure.code, "forbidden");
        assert.include(noDelegateResult.failure.message, "delegate");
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

it.live(
  "defaults writable delegation to serial ctx-wt lease, rejects busy serial, supports parallel, and releases lease on reconcile",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const unitWtBase = path.resolve(import.meta.dirname, "../../../../../.e2e/unit-wt");
        yield* fs.makeDirectory(unitWtBase, { recursive: true });
        const tmp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ directory: unitWtBase, prefix: "t3-suite-del-wt-" }),
        );
        const repoRoot = path.join(tmp, "repo");
        const worktreesDir = path.join(tmp, "worktrees");

        const baseDeps = Layer.mergeAll(
          NodeCrypto.layer,
          ServerSettings.layerTest({}),
          ServerConfig.layerTest(process.cwd(), worktreesDir),
          LinxSqlite.layer(":memory:").pipe(Layer.provide(NodeServices.layer)),
        ).pipe(Layer.provideMerge(NodeServices.layer));
        const gitLayer = GitVcsDriver.layer.pipe(
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(baseDeps),
        );
        const wtLayer = suiteWorktreeManagerLayer.pipe(Layer.provideMerge(gitLayer));

        const recordedPermits: Array<{
          readonly commandId: CommandId;
          readonly runtimeMode: string;
          readonly isolation: string;
          readonly workspaceStrategy: unknown;
        }> = [];
        const environmentId = EnvironmentId.make("env");
        const seat = {
          memberKey: "writer",
          roleType: "specialist" as const,
          expertId: "writer-exp",
          expertRevision: 1,
          enabled: true,
          title: "Writer",
          responsibilities: "Write files",
          sandbox: "workspace-write" as const,
        };

        let caller!: SuiteActiveCaller;
        const dispatchLayer = Delegation.layer.pipe(
          Layer.provideMerge(wtLayer),
          Layer.provideMerge(Layer.mergeAll(native, expertLayer, Bindings.layer)),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(SuiteContextService)({
                authorizeOpenMember: () => Effect.succeed(caller.context),
                assertRequiredReferencesAvailable: () => Effect.void,
                listSeatReferences: () => Effect.succeed([]),
              }),
              Layer.mock(SuiteV2ExecutionPolicy)({
                activeCaller: () => Effect.succeed(caller),
                validateModel: () => Effect.succeed(driver),
              }),
              Layer.mock(SuiteV2Service)({
                assertActiveSeat: () => Effect.void,
              }),
            ),
          ),
          Layer.provideMerge(gitLayer),
        );

        return yield* Effect.gen(function* () {
          yield* runLinxMigrations;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const sql = yield* LinxSqlite.LinxSqlClient;
          const experts = yield* ExpertSnapshotService;
          const bindings = yield* Bindings.ThreadBindingRepository;
          const projections = yield* Projections.ProjectionStoreV2;

          yield* fs.makeDirectory(repoRoot, { recursive: true });
          const runGit = (cwd: string, ...args: ReadonlyArray<string>) =>
            git.execute({ operation: "test.git", cwd, args });
          yield* runGit(repoRoot, "init", "-b", "main");
          yield* fs.writeFileString(path.join(repoRoot, "README.md"), "base\n");
          yield* runGit(repoRoot, "add", ".");
          yield* runGit(
            repoRoot,
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=tester@local",
            "commit",
            "-m",
            "init",
          );

          yield* projectThread(parent);
          const parentThread = {
            ...(yield* projections.getThread(parent)),
            runtimeMode: "auto" as const,
          };
          const expert = yield* experts.createV2({
            expertId: seat.expertId,
            revision: 1,
            assemblyHash: "c".repeat(64),
            configuration: {
              title: seat.title,
              description: "",
              roleType: seat.roleType,
              persona: "Write",
              instructions: "",
              roleSource: null,
              skillRoots: [],
              references: [],
              nativeTools: [],
              mcpGrants: [],
            },
          });

          const context: ResolvedSuiteContext = {
            suiteContextId: "context",
            environmentId,
            ownerActor: "actor",
            projectId,
            suiteSnapshotId: "suite-snapshot",
            scope: { kind: "project" },
            scopeRoot: repoRoot,
            workspaceRoot: repoRoot,
            modelSelection,
            taskPermission: null,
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
                  revision: 1,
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
                  roleType: "coordinator" as const,
                  enabled: true as const,
                  sandbox: "read-only" as const,
                },
                specialists: [seat],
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
          caller = {
            frontstageGeneration: 1,
            runId: parentRun,
            thread: parentThread,
            role: "coordinator-root",
            memberKey: "lead",
            expertId: "lead",
            actor: {
              environmentId,
              actor: "actor",
              canReadProjectFiles: true,
              canWriteProjectFiles: true,
            },
            context,
            taskPermission: null,
          };

          yield* sql`
            INSERT INTO suite_definitions (suite_id, name, current_revision, created_at, updated_at)
            VALUES ('suite', 'Suite', 1, '2026-01-01', '2026-01-01')
          `;
          yield* sql`
            INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
            VALUES ('suite-snapshot', 'suite', 1, '{}', 'hash', '2026-01-01')
          `;
          yield* sql`
            INSERT INTO suite_contexts
            (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, created_at)
            VALUES ('context', ${environmentId}, ${projectId}, 'actor', 'suite-snapshot', '{"kind":"project"}', '2026-01-01')
          `;
          yield* bindings.bindAndEnqueue({
            idempotencyKey: parent,
            commandId: parent,
            kind: "suite-member",
            requestHash: "h-parent",
            threadId: parent,
            projectId,
            snapshotId: expert.snapshotId,
            suiteSnapshotId: "suite-snapshot",
            suiteContextId: "context",
            memberKey: "lead",
          });
          yield* sql`
            INSERT INTO suite_frontstage_slots
            (suite_context_id, environment_id, actor, member_key, generation, thread_id, instance_id,
              driver_kind, can_read_project_files, launch_model_json)
            VALUES ('context', ${environmentId}, 'actor', 'lead', 1, ${parent}, ${providerInstanceId},
              'pi', 1, ${canonicalExpertV2Json(modelSelection)})
          `;

          const service = yield* Delegation.SuiteV2DelegationService;
          const mcpMock = Layer.mock(OrchestratorMcpService)({
            resolveSuiteV2ParentRun: () => Effect.succeed(parentRun),
            delegateTaskWithCommand: ((
              _scope: Parameters<OrchestratorMcpServiceShape["delegateTaskWithCommand"]>[0],
              nativeInput: Parameters<OrchestratorMcpServiceShape["delegateTaskWithCommand"]>[1],
              commandId: Parameters<OrchestratorMcpServiceShape["delegateTaskWithCommand"]>[2],
            ) =>
              Effect.gen(function* () {
                const permit = yield* SuiteV2DelegationAuthority;
                if (nativeInput.task.includes("reject before dispatch")) {
                  return yield* Effect.fail({ message: "Provider rejected runtime mode" });
                }
                permit?.onDispatchStart?.();
                const runtimeMode =
                  nativeInput.runtimeMode === "inherit" || nativeInput.runtimeMode === undefined
                    ? "approval-required"
                    : nativeInput.runtimeMode;
                recordedPermits.push({
                  commandId,
                  runtimeMode,
                  isolation: nativeInput.isolation ?? "shared",
                  workspaceStrategy: permit?.workspaceStrategy,
                });
                const derivedChildId = IdAllocator.derive.delegatedTaskThread({ commandId });
                const derivedTaskId = IdAllocator.derive.delegatedTaskNode({ commandId });
                const derivedMsgId = IdAllocator.derive.delegatedTaskMessage({ commandId });
                const derivedRunId = RunId.make(`run:${commandId}`);
                const now = yield* DateTime.now;
                yield* projections
                  .apply({
                    id: EventId.make(`${commandId}:child`),
                    type: "thread.created",
                    threadId: derivedChildId,
                    occurredAt: now,
                    payload: {
                      id: derivedChildId,
                      projectId,
                      title: nativeInput.title ?? derivedChildId,
                      providerInstanceId,
                      modelSelection,
                      runtimeMode,
                      interactionMode: "default",
                      branch:
                        permit?.workspaceStrategy.type === "root"
                          ? null
                          : (permit?.workspaceStrategy.branch ?? null),
                      worktreePath:
                        permit?.workspaceStrategy.type === "existing_worktree"
                          ? permit.workspaceStrategy.worktreePath
                          : null,
                      activeProviderThreadId: null,
                      lineage: {
                        parentThreadId: parent,
                        relationshipToParent: "subagent",
                        rootThreadId: parent,
                      },
                      forkedFrom: { type: "node", nodeId: derivedTaskId },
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
                  })
                  .pipe(Effect.orDie);
                yield* projections
                  .apply({
                    id: EventId.make(`${commandId}:run`),
                    type: "run.created",
                    threadId: derivedChildId,
                    runId: derivedRunId,
                    nodeId: NodeId.make(`${derivedRunId}:root`),
                    driver,
                    providerInstanceId,
                    occurredAt: now,
                    payload: {
                      id: derivedRunId,
                      threadId: derivedChildId,
                      ordinal: 1,
                      providerInstanceId,
                      modelSelection,
                      providerThreadId: null,
                      userMessageId: derivedMsgId,
                      rootNodeId: NodeId.make(`${derivedRunId}:root`),
                      activeAttemptId: null,
                      status: "running",
                      requestedAt: now,
                      startedAt: null,
                      completedAt: null,
                      checkpointId: null,
                      contextHandoffId: null,
                    },
                  })
                  .pipe(Effect.orDie);
                yield* projections
                  .apply({
                    id: EventId.make(`${commandId}:task`),
                    type: "subagent.updated",
                    threadId: parent,
                    runId: parentRun,
                    nodeId: derivedTaskId,
                    occurredAt: now,
                    payload: {
                      id: derivedTaskId,
                      threadId: parent,
                      runId: parentRun,
                      parentNodeId: NodeId.make("parent-root"),
                      origin: "app_owned",
                      createdBy: "agent",
                      driver,
                      providerInstanceId,
                      providerThreadId: null,
                      childThreadId: derivedChildId,
                      nativeTaskRef: null,
                      prompt: nativeInput.task,
                      title: nativeInput.title ?? derivedTaskId,
                      model: modelSelection.model,
                      modelSelection,
                      status: "running",
                      result: null,
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                    },
                  })
                  .pipe(Effect.orDie);
                return { taskId: derivedTaskId } as never;
              })) as unknown as OrchestratorMcpServiceShape["delegateTaskWithCommand"],
          });

          const mcpScope = {
            environmentId,
            capabilities: new Set<"orchestration">(["orchestration"]),
            issuedAt: 0,
            requestNamespace: "test",
            client: undefined,
            thread: { threadId: parent, providerSessionId: "session", providerInstanceId },
          };

          // 1. Default writable delegation chooses serial, creates ctx-wt, and acquires write lease.
          const firstRes = yield* service
            .delegate(mcpScope, {
              memberKey: seat.memberKey,
              clientRequestId: "serial-1",
              objective: "Step 1",
              acceptance: "ok",
            })
            .pipe(Effect.provide(mcpMock));
          assert.equal(firstRes.workspaceMode, "serial");
          assert.equal(recordedPermits.length, 1);
          assert.equal(recordedPermits[0]!.runtimeMode, "auto");
          assert.equal(recordedPermits[0]!.isolation, "shared");
          const serialStrategy = recordedPermits[0]!.workspaceStrategy as {
            type: string;
            branch?: string;
            worktreePath?: string;
          };
          assert.equal(serialStrategy.type, "existing_worktree");
          assert.equal(serialStrategy.branch, suiteContextWorktreeBranch("context"));

          const child1Id = IdAllocator.derive.delegatedTaskThread({
            commandId: recordedPermits[0]!.commandId,
          });
          const [ctxRow1] = yield* sql<{ readonly write_lease_thread_id: string | null }>`
            SELECT write_lease_thread_id FROM suite_contexts WHERE suite_context_id = 'context'
          `;
          assert.equal(ctxRow1?.write_lease_thread_id, child1Id);

          // 2. Second serial delegation while child1 holds lease fails with conflict.
          const conflictErr = yield* Effect.flip(
            service
              .delegate(mcpScope, {
                memberKey: seat.memberKey,
                clientRequestId: "serial-2",
                workspaceMode: "serial",
                objective: "Step 2",
                acceptance: "ok",
              })
              .pipe(Effect.provide(mcpMock)),
          );
          assert.equal(conflictErr.code, "revision_conflict");

          // 3. Parallel delegation succeeds even while serial child1 holds write lease.
          const parallelRes = yield* service
            .delegate(mcpScope, {
              memberKey: seat.memberKey,
              clientRequestId: "parallel-1",
              workspaceMode: "parallel",
              objective: "Parallel branch",
              acceptance: "ok",
            })
            .pipe(Effect.provide(mcpMock));
          assert.equal(parallelRes.workspaceMode, "parallel");
          assert.equal(recordedPermits.length, 2);
          assert.equal(recordedPermits[1]!.isolation, "worktree");
          const parCmdId = recordedPermits[1]!.commandId;
          const parChildId = IdAllocator.derive.delegatedTaskThread({ commandId: parCmdId });
          const parStrategy = recordedPermits[1]!.workspaceStrategy as {
            type: string;
            branch?: string;
          };
          assert.equal(parStrategy.type, "worktree");
          assert.equal(parStrategy.branch, suiteWorktreeBranch(parChildId));
          const [parRow] = yield* sql<{
            readonly workspace_mode: string;
            readonly merge_status: string;
          }>`SELECT workspace_mode, merge_status FROM suite_v2_delegations WHERE command_id = ${parCmdId}`;
          assert.equal(parRow?.workspace_mode, "parallel");
          assert.equal(parRow?.merge_status, "pending");

          // 4. Settling serial row clears stale write lease during reconcile.
          yield* sql`UPDATE suite_v2_delegations SET state = 'released' WHERE child_thread_id = ${child1Id}`;
          yield* sql`UPDATE suite_v2_delegations SET state = 'released' WHERE child_thread_id = ${parChildId}`;
          yield* service.reconcile("context");
          const [ctxRowAfter] = yield* sql<{ readonly write_lease_thread_id: string | null }>`
            SELECT write_lease_thread_id FROM suite_contexts WHERE suite_context_id = 'context'
          `;
          assert.isNull(ctxRowAfter?.write_lease_thread_id);
          const rejected = yield* service
            .delegate(mcpScope, {
              memberKey: seat.memberKey,
              clientRequestId: "serial-rejected",
              workspaceMode: "serial",
              objective: "reject before dispatch",
              acceptance: "ok",
            })
            .pipe(Effect.provide(mcpMock), Effect.flip);
          assert.equal(rejected.code, "launch_failed");
          const [afterReject] = yield* sql<{ state: string; write_lease_thread_id: string | null }>`
            SELECT d.state, c.write_lease_thread_id FROM suite_v2_delegations d
            JOIN suite_contexts c ON d.suite_context_id=c.suite_context_id
            WHERE d.client_request_id = 'serial-rejected'
          `;
          assert.equal(afterReject?.state, "failed");
          assert.isNull(afterReject?.write_lease_thread_id);
        }).pipe(Effect.provide(dispatchLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
