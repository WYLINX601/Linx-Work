import { seatAccess } from "./SuiteSeatAccess.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- persisted native reservation IDs are deterministic.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  type LinxSuiteDelegationWorkspaceMode,
  ModelSelection,
  NodeId,
  ProviderDriverKind,
  RunId,
  type RuntimeMode,
  ThreadId,
  type LinxFailure,
  type LinxSuiteDelegateInput,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { OrchestratorMcpService } from "../../mcp/OrchestratorMcpService.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { isTerminalRunStatus } from "../../orchestration-v2/ThreadManagementService.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { ThreadBindingRepository } from "../thread/ThreadBindingRepository.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import { SuiteV2DelegationAuthority } from "./SuiteV2DelegationAuthority.ts";
import { SuiteV2ExecutionPolicy } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteScratchReservations } from "./SuiteScratchReservations.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { suiteParallelWorktreeStrategy, suiteWorktreeStrategy } from "./SuiteWorktree.ts";
import { SuiteWorktreeManager } from "./SuiteWorktreeManager.ts";
import {
  constrainTaskPermissionToExpert,
  encodeTaskPermission,
  intersectResolvedTaskPermissions,
  narrowSuiteTaskPermission,
  taskPermissionDenialReasons,
} from "./SuiteTaskPermission.ts";

interface Reservation {
  readonly environment_id: string;
  readonly suite_context_id: string;
  readonly actor: string;
  readonly member_key: string;
  readonly command_id: string;
  readonly request_hash: string;
  readonly parent_thread_id: string;
  readonly parent_run_id: string;
  readonly child_thread_id: string;
  readonly task_id: string;
  readonly state: "pending" | "accepted" | "released" | "failed";
  readonly native_submission_started: 0 | 1 | null;
  readonly recovery_diagnostic: string | null;
  readonly created_at: string;
  readonly updated_at: string | null;
  readonly instance_id: string;
  readonly driver_kind: string | null;
  readonly model_json: string;
  readonly handoff_evidence_json: string | null;
  readonly handoff: "accepted" | "returned" | "needs-deliverable" | null;
  readonly workspace_mode: LinxSuiteDelegationWorkspaceMode;
  readonly base_commit_sha: string | null;
  readonly result_commit_sha: string | null;
  readonly changed_files_json: string | null;
  readonly merge_status: string;
  readonly worktree_path: string | null;
  readonly worktree_branch: string | null;
  readonly task_permission_json: string | null;
}
const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const missing = failure("not_found", "The Suite delegation is unavailable.");
const storage = failure("launch_failed", "The Suite delegation could not be saved or verified.");
const blocked = failure("dependency_missing", "A required Suite dependency is unavailable.");

const decodeFrozenModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const unverifiable = failure(
  "launch_failed",
  "The native delegation result requires manual reconciliation.",
);
const unavailableModel = failure(
  "launch_failed",
  "The frozen native delegation model could not be verified.",
);
const recoveryWindowMs = 5 * 60_000;
const neverSubmitted = (row: Reservation) =>
  row.state === "pending" && row.native_submission_started === 0;
const maySubmit = (row: Reservation) => neverSubmitted(row) && row.recovery_diagnostic === null;

const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalExpertV2Json(value)).digest("hex");

export class SuiteV2DelegationService extends Context.Service<
  SuiteV2DelegationService,
  {
    readonly delegate: (
      scope: McpInvocationScope,
      input: LinxSuiteDelegateInput,
    ) => Effect.Effect<
      {
        readonly memberKey: string;
        readonly taskId: string;
        readonly workspaceMode?: LinxSuiteDelegationWorkspaceMode;
      },
      LinxFailure,
      OrchestratorMcpService
    >;
    readonly reconcile: (suiteContextId?: string) => Effect.Effect<void, LinxFailure>;
  }
>()("t3/linx/suite/SuiteV2DelegationService") {}

export const layer = Layer.effect(
  SuiteV2DelegationService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const contexts = yield* SuiteContextService;
    const bindings = yield* ThreadBindingRepository;
    const projections = yield* ProjectionStoreV2;
    const receipts = yield* CommandReceiptStoreV2;
    const suites = yield* SuiteV2Service;
    const policy = yield* SuiteV2ExecutionPolicy;
    const experts = yield* ExpertSnapshotService;
    const scratchReservations = yield* Effect.serviceOption(SuiteScratchReservations);
    const worktreeManager = yield* Effect.serviceOption(SuiteWorktreeManager);
    const releaseScratch = (threadId: ThreadId) =>
      Option.isSome(scratchReservations)
        ? scratchReservations.value.release(threadId).pipe(Effect.ignore)
        : Effect.void;
    const releaseWriteLease = (childThreadId: ThreadId) =>
      Option.isSome(worktreeManager)
        ? worktreeManager.value.releaseWriteLeaseForChild(childThreadId).pipe(Effect.ignore)
        : Effect.void;

    const nativeTask = Effect.fn("SuiteV2Delegation.nativeTask")(function* (row: Reservation) {
      const parentThread = ThreadId.make(row.parent_thread_id);
      const taskId = NodeId.make(row.task_id);
      const parent = yield* projections
        .findThread(parentThread)
        .pipe(Effect.mapError(() => storage));
      if (parent === null) return undefined;
      const task = (yield* projections
        .getThreadRecords(parentThread, ["subagents"], { subagentIds: [taskId] })
        .pipe(Effect.mapError(() => storage))).subagents.find(({ id }) => id === taskId);
      if (
        task !== undefined &&
        (task.origin !== "app_owned" ||
          task.threadId !== row.parent_thread_id ||
          task.runId !== row.parent_run_id ||
          task.childThreadId !== row.child_thread_id)
      ) {
        return yield* Effect.fail(unverifiable);
      }
      return task === undefined ? undefined : { parent, task };
    });

    const markDiagnostic = (row: Reservation, reason: string) => {
      const storeUnavailable = reason === "native_store_unavailable";
      return Effect.gen(function* () {
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        return yield* sql`UPDATE suite_v2_delegations SET recovery_diagnostic = ${reason},
        updated_at = ${updatedAt},
          native_submission_started = CASE
            WHEN ${storeUnavailable ? 1 : 0} = 0 THEN 1 ELSE native_submission_started END
          WHERE command_id = ${row.command_id} AND state IN ('pending', 'accepted')
            AND recovery_diagnostic IS NOT ${reason}
            AND (${storeUnavailable ? 1 : 0} = 0 OR recovery_diagnostic IS NULL)`;
      }).pipe(Effect.mapError(() => storage));
    };

    const failReservation = Effect.fn("SuiteV2Delegation.failReservation")(function* (
      row: Reservation,
      reason: string,
      neverSubmittedOnly: boolean,
    ) {
      const failed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const updated =
              yield* sql`UPDATE suite_v2_delegations SET state = 'failed', recovery_diagnostic = ${reason},
                updated_at = ${DateTime.formatIso(yield* DateTime.now)}
              WHERE command_id = ${row.command_id} AND state = 'pending'
                AND (${neverSubmittedOnly ? 1 : 0} = 0 OR native_submission_started = 0)
              RETURNING command_id`;
            if (updated.length === 0) return false;
            yield* bindings.markFailed(row.command_id, reason);
            return true;
          }),
        )
        .pipe(Effect.mapError(() => storage));
      if (failed) {
        const childId = ThreadId.make(row.child_thread_id);
        yield* releaseScratch(childId);
        yield* releaseWriteLease(childId);
      }
    });

    const reconcileReservation = Effect.fn("SuiteV2Delegation.reconcileReservation")(function* (
      row: Reservation,
    ) {
      const commandId = CommandId.make(row.command_id);
      const parentId = ThreadId.make(row.parent_thread_id);
      const childId = ThreadId.make(row.child_thread_id);
      const frozen = decodeFrozenModel(row.model_json);
      if (
        IdAllocator.derive.delegatedTaskThread({ commandId }) !== childId ||
        IdAllocator.derive.delegatedTaskNode({ commandId }) !== row.task_id ||
        Option.isNone(frozen) ||
        frozen.value.instanceId !== row.instance_id
      ) {
        yield* markDiagnostic(row, "native_identity_conflict");
        return;
      }
      const receipt = Option.getOrUndefined(
        yield* receipts.getByCommandId(commandId).pipe(Effect.mapError(() => storage)),
      );
      if (
        receipt !== undefined &&
        (receipt.threadId !== parentId || receipt.commandType !== "delegated_task.request")
      ) {
        yield* markDiagnostic(row, "native_identity_conflict");
        return;
      }
      const missingEvidence = Effect.fnUntraced(function* (reason: string) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const since =
          receipt === undefined
            ? Date.parse(row.created_at)
            : DateTime.toEpochMillis(receipt.acceptedAt);
        yield* markDiagnostic(
          row,
          !Number.isFinite(since) || now - since >= recoveryWindowMs
            ? "native_identity_unverified"
            : reason,
        );
      });
      const observed = yield* nativeTask(row).pipe(
        Effect.catchIf(
          (error) => error === unverifiable,
          () => markDiagnostic(row, "native_identity_conflict").pipe(Effect.as(null)),
        ),
      );
      if (observed === null) return;
      const child = yield* projections.findThread(childId).pipe(Effect.mapError(() => storage));
      if (observed === undefined) {
        if (child !== null) {
          yield* missingEvidence("native_parent_task_missing");
          return;
        }
        if (receipt?.status === "rejected") {
          if (row.state === "pending") {
            yield* failReservation(row, "native_delegation_rejected", false);
          } else {
            yield* markDiagnostic(row, "native_identity_conflict");
          }
          return;
        }
        if (receipt === undefined && neverSubmitted(row)) {
          const parentRunId = RunId.make(row.parent_run_id);
          const parentRun = yield* projections
            .getRun(parentId, parentRunId)
            .pipe(Effect.mapError(() => storage));
          const parentStopping = yield* projections
            .hasRunInterruptRequest(parentId, parentRunId)
            .pipe(Effect.mapError(() => storage));
          const [context] = yield* sql<{ closed_at: string | null; driver_kind: string | null }>`
            SELECT c.closed_at, s.driver_kind FROM suite_contexts c
            LEFT JOIN suite_frontstage_slots s ON s.suite_context_id = c.suite_context_id
              AND s.environment_id = c.environment_id AND s.actor = ${row.actor}
              AND s.thread_id = ${parentId} AND s.released_at IS NULL
              AND s.closing_command_id IS NULL AND s.restoring_command_id IS NULL
            WHERE c.suite_context_id = ${row.suite_context_id}
              AND c.environment_id = ${row.environment_id}
          `.pipe(Effect.mapError(() => storage));
          if (
            parentStopping ||
            context?.closed_at != null ||
            (parentRun !== undefined && isTerminalRunStatus(parentRun.status))
          ) {
            yield* failReservation(row, "parent_stopped_before_submission", true);
          } else if (context?.driver_kind !== "pi") {
            yield* failReservation(row, "coordinator_driver_unverified", true);
          } else if (row.driver_kind === null) {
            yield* failReservation(row, "target_driver_unverified", true);
          } else if (row.recovery_diagnostic === "native_store_unavailable") {
            yield* sql`UPDATE suite_v2_delegations SET recovery_diagnostic = NULL,
              updated_at = ${DateTime.formatIso(yield* DateTime.now)}
              WHERE command_id = ${row.command_id} AND state = 'pending'
                AND native_submission_started = 0 AND recovery_diagnostic = 'native_store_unavailable'`.pipe(
              Effect.mapError(() => storage),
            );
          }
          return;
        }
        yield* missingEvidence("native_task_projection_pending");
        return;
      }

      const { parent, task } = observed;
      const binding = yield* bindings.getBinding(childId).pipe(Effect.mapError(() => storage));
      const parentBinding = yield* bindings
        .getBinding(parentId)
        .pipe(Effect.mapError(() => storage));
      if (
        receipt?.status === "rejected" ||
        binding === null ||
        parentBinding === null ||
        binding.parentThreadId !== parentId ||
        binding.memberKey !== row.member_key ||
        binding.projectId !== parent.projectId ||
        parentBinding.projectId !== parent.projectId ||
        binding.suiteContextId !== row.suite_context_id ||
        parentBinding.suiteContextId !== row.suite_context_id ||
        binding.suiteSnapshotId === null ||
        binding.suiteSnapshotId !== parentBinding.suiteSnapshotId ||
        (row.driver_kind !== null && task.driver !== row.driver_kind) ||
        task.providerInstanceId !== frozen.value.instanceId ||
        task.modelSelection == null ||
        !modelSelectionsEqual(task.modelSelection, frozen.value)
      ) {
        yield* markDiagnostic(row, "native_identity_conflict");
        return;
      }
      const cancelled = task.status === "cancelled" || task.status === "interrupted";
      let released = task.status === "completed";
      let childRunId = binding.runId;
      if (child === null) {
        if (!released || childRunId === null) {
          yield* missingEvidence("native_child_projection_pending");
          return;
        }
      } else {
        if (child.worktreePath !== null && row.worktree_path === null) {
          yield* sql`
            UPDATE suite_v2_delegations SET worktree_path = ${child.worktreePath},
              updated_at = ${DateTime.formatIso(yield* DateTime.now)}
            WHERE command_id = ${row.command_id}
          `.pipe(Effect.ignore);
        }
        if (
          child.projectId !== parent.projectId ||
          child.lineage.parentThreadId !== parentId ||
          child.lineage.relationshipToParent !== "subagent" ||
          child.lineage.rootThreadId !== parentId ||
          child.forkedFrom?.type !== "node" ||
          child.forkedFrom.nodeId !== task.id ||
          child.providerInstanceId !== frozen.value.instanceId ||
          !modelSelectionsEqual(child.modelSelection, frozen.value)
        ) {
          yield* markDiagnostic(row, "native_identity_conflict");
          return;
        }
        const originalMessage = IdAllocator.derive.delegatedTaskMessage({ commandId });
        const { runs } = yield* projections
          .getThreadRecords(childId, ["runs"])
          .pipe(Effect.mapError(() => storage));
        const initialRuns = runs.filter((run) => run.userMessageId === originalMessage);
        const initial = initialRuns[0];
        if (initial === undefined) {
          yield* missingEvidence("native_initial_run_projection_pending");
          return;
        }
        if (
          initialRuns.length !== 1 ||
          initial.threadId !== childId ||
          initial.providerInstanceId !== frozen.value.instanceId ||
          !modelSelectionsEqual(initial.modelSelection, frozen.value) ||
          (childRunId !== null && childRunId !== initial.id)
        ) {
          yield* markDiagnostic(row, "native_identity_conflict");
          return;
        }
        if (cancelled || task.status === "failed") {
          const delivery = task.completionDelivery?.state;
          released = cancelled
            ? delivery === "disposed" &&
              (initial.status === "interrupted" || initial.status === "cancelled")
            : initial.status === "failed" &&
              (delivery === "disposed" || delivery === "delivered" || delivery === "acknowledged");
        }
        childRunId = initial.id;
      }

      const verifiedRunId = childRunId;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql`UPDATE suite_v2_delegations
            SET state = ${released ? "released" : "accepted"}, recovery_diagnostic = NULL,
              updated_at = ${DateTime.formatIso(yield* DateTime.now)}
            WHERE command_id = ${row.command_id} AND state IN ('pending', 'accepted')
            RETURNING command_id`;
            if (updated.length > 0 && (row.state === "pending" || binding.runId === null)) {
              yield* bindings.markSent(row.command_id, verifiedRunId);
            }
          }),
        )
        .pipe(Effect.mapError(() => storage));
      if (released) {
        yield* releaseWriteLease(childId);
      }
    });

    const reconcile = Effect.fn("SuiteV2Delegation.reconcile")(function* (suiteContextId?: string) {
      if (Option.isSome(scratchReservations)) {
        yield* scratchReservations.value.reconcile().pipe(Effect.ignore);
        yield* scratchReservations.value.releaseTerminal().pipe(Effect.ignore);
        yield* scratchReservations.value.reclaimReleased().pipe(Effect.ignore);
      }
      const pending = yield* sql<Reservation>`
      SELECT * FROM suite_v2_delegations WHERE state IN ('pending', 'accepted')
        AND (${suiteContextId ?? null} IS NULL OR suite_context_id = ${suiteContextId ?? null})
    `.pipe(Effect.mapError(() => storage));
      for (const row of pending) {
        // Keep other reservations recoverable if one native read fails.
        yield* reconcileReservation(row).pipe(
          Effect.catch(() => markDiagnostic(row, "native_store_unavailable")),
        );
        if (Option.isSome(scratchReservations)) {
          const currentRows = yield* sql<Reservation>`
            SELECT * FROM suite_v2_delegations WHERE command_id = ${row.command_id}
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Reservation>));
          const [current] = currentRows;
          if (
            current !== undefined &&
            (current.state === "released" || current.state === "failed")
          ) {
            yield* scratchReservations.value
              .release(ThreadId.make(current.child_thread_id))
              .pipe(Effect.ignore);
          }
        }
      }
      const terminal = yield* sql<{ child_thread_id: string }>`
        SELECT delegation.child_thread_id
        FROM suite_v2_delegations AS delegation
        JOIN suite_scratch_directory_reservations AS reservation
          ON reservation.thread_id = delegation.child_thread_id
        WHERE delegation.state IN ('released', 'failed')
          AND reservation.state IN ('reserved', 'ready')
          AND (${suiteContextId ?? null} IS NULL OR delegation.suite_context_id = ${suiteContextId ?? null})
      `.pipe(Effect.mapError(() => storage));
      yield* Effect.forEach(
        terminal,
        ({ child_thread_id }) => releaseScratch(ThreadId.make(child_thread_id)),
        { discard: true },
      );
      if (Option.isSome(worktreeManager)) {
        yield* sql`
          UPDATE suite_contexts SET write_lease_thread_id = NULL
          WHERE write_lease_thread_id IN (
            SELECT child_thread_id FROM suite_v2_delegations
            WHERE state IN ('released', 'failed')
              AND (${suiteContextId ?? null} IS NULL OR suite_context_id = ${suiteContextId ?? null})
          )
        `.pipe(Effect.ignore);
      }
    });

    const delegate = Effect.fn("SuiteV2Delegation.delegate")(function* (
      scope: McpInvocationScope,
      input: LinxSuiteDelegateInput,
    ) {
      const orchestrator = yield* OrchestratorMcpService;
      if (
        scope.thread === undefined ||
        scope.thread.subagent === true ||
        scope.client !== undefined
      )
        return yield* Effect.fail(missing);
      const caller = yield* policy
        .activeCaller(scope.thread.threadId, scope.thread.providerInstanceId)
        .pipe(Effect.mapError(() => missing));
      if (
        caller.role === "delegated-child" ||
        caller.frontstageGeneration === undefined ||
        caller.context.environmentId !== scope.environmentId
      )
        return yield* Effect.fail(missing);
      const generation = caller.frontstageGeneration;
      const { context, actor } = caller;
      if (input.taskPermission?.chat === false) {
        return yield* Effect.fail(
          failure("forbidden", "A delegated task requires chat capability."),
        );
      }
      const { configuration } = context.snapshot;
      const seats = [
        ...(configuration.coordinator === undefined ? [] : [configuration.coordinator]),
        ...configuration.specialists,
      ];
      const parentSeat = seats.find(
        (member) => member.memberKey === caller.memberKey && member.enabled,
      );
      const seat = seats.find((member) => member.memberKey === input.memberKey && member.enabled);
      const frozen = context.snapshot.resolvedSeats.find(
        (member) => member.memberKey === input.memberKey,
      );
      if (parentSeat === undefined || seat === undefined || frozen === undefined) {
        return yield* Effect.fail(missing);
      }
      if (caller.taskPermission == null) {
        if (input.taskPermission !== undefined) {
          return yield* Effect.fail(
            failure(
              "revision_conflict",
              "This Suite Context uses legacy permissions. Start a new Suite Context for task permissions.",
            ),
          );
        }
        const access = seatAccess(
          configuration.policy,
          seat,
          context.scope.kind,
          actor.canWriteProjectFiles,
        );
        const parentAccess = seatAccess(
          configuration.policy,
          parentSeat,
          context.scope.kind,
          actor.canWriteProjectFiles,
        );
        if (access === null || parentAccess === null) {
          return yield* Effect.fail(
            failure("incompatible", "The Suite workspace cannot delegate safely."),
          );
        }
      } else if (caller.taskPermission?.delegate !== true) {
        return yield* Effect.fail(
          failure("forbidden", "This task is not authorized to delegate work."),
        );
      }
      const expert = yield* experts.getById(frozen.snapshotId).pipe(Effect.mapError(() => blocked));
      if (expert?.schemaVersion !== 2) return yield* Effect.fail(blocked);
      const legacyAccess =
        caller.taskPermission == null
          ? seatAccess(configuration.policy, seat, context.scope.kind, actor.canWriteProjectFiles)
          : null;
      const legacyWritable =
        caller.taskPermission == null &&
        (legacyAccess === "worktree" ||
          (caller.verifiedWorktree !== undefined &&
            context.scope.kind !== "scratch" &&
            actor.canWriteProjectFiles === true &&
            runtimeModeRank(caller.thread.runtimeMode) >= runtimeModeRank("auto-accept-edits") &&
            seat.sandbox !== "read-only"));
      const contextCeiling =
        context.taskPermission === null
          ? null
          : intersectResolvedTaskPermissions(
              context.taskPermission,
              constrainTaskPermissionToExpert(context.taskPermission, {
                nativeTools: expert.configuration.nativeTools,
                mcpGrants: expert.configuration.mcpGrants,
              }),
            );
      const taskPermission =
        caller.taskPermission == null
          ? null
          : narrowSuiteTaskPermission(caller.taskPermission, input.taskPermission, {
              scope: context.scope.kind === "scratch" ? "scratch" : "project",
              canReadProjectFiles: actor.canReadProjectFiles,
              canWriteProjectFiles: actor.canWriteProjectFiles === true,
              policy: configuration.policy,
              seat,
              expert: {
                nativeTools: expert.configuration.nativeTools,
                mcpGrants: expert.configuration.mcpGrants,
              },
            });
      if (input.taskPermission?.delegate === true && taskPermission?.delegate !== true) {
        return yield* Effect.fail(
          failure("forbidden", "Requested task capabilities are unavailable: delegate."),
        );
      }
      if (input.taskPermission?.worktree === true && taskPermission?.worktree !== true) {
        return yield* Effect.fail(
          failure("forbidden", "Requested task capabilities are unavailable: worktree."),
        );
      }
      const finalTaskPermission =
        taskPermission === null
          ? null
          : contextCeiling === null
            ? taskPermission
            : intersectResolvedTaskPermissions(contextCeiling, taskPermission);
      if (finalTaskPermission !== null && input.taskPermission !== undefined) {
        const reasons = taskPermissionDenialReasons(input.taskPermission, finalTaskPermission);
        if (reasons.length > 0) {
          return yield* Effect.fail(
            failure(
              "forbidden",
              `Requested task capabilities are unavailable: ${reasons.join(", ")}.`,
            ),
          );
        }
      }
      const taskPermissionJson =
        finalTaskPermission === null ? null : encodeTaskPermission(finalTaskPermission);
      const seatIsWritable =
        finalTaskPermission === null
          ? legacyWritable
          : finalTaskPermission.projectWrite || legacyWritable;
      const workspaceMode: LinxSuiteDelegationWorkspaceMode =
        input.workspaceMode === "read-only"
          ? "read-only"
          : input.workspaceMode === "serial" || input.workspaceMode === "parallel"
            ? seatIsWritable
              ? input.workspaceMode
              : yield* Effect.fail(
                  failure("incompatible", "The target Suite seat cannot write to a worktree."),
                )
            : seatIsWritable
              ? "serial"
              : "read-only";
      const childRuntimeMode: RuntimeMode =
        workspaceMode === "read-only"
          ? "approval-required"
          : runtimeModeRank(caller.thread.runtimeMode) >= runtimeModeRank("auto")
            ? "auto"
            : caller.thread.runtimeMode;
      const requestHash = digest(input);
      const commandId = CommandId.make(
        IdAllocator.SUITE_V2_DELEGATION_COMMAND_PREFIX +
          digest([context.environmentId, caller.thread.id, input.clientRequestId]),
      );
      const childThreadId = IdAllocator.derive.delegatedTaskThread({ commandId });
      const taskId = IdAllocator.derive.delegatedTaskNode({ commandId });
      const select = sql<Reservation>`SELECT * FROM suite_v2_delegations WHERE command_id = ${commandId}`;
      const replay = Effect.fnUntraced(function* (existing: Reservation) {
        if (existing.request_hash !== requestHash) {
          return yield* Effect.fail(
            failure("idempotency_conflict", "The Suite delegation request key was reused."),
          );
        }
        let current = existing;
        for (
          let attempt = 0;
          current.state === "pending" &&
          current.recovery_diagnostic !== "native_identity_conflict" &&
          current.recovery_diagnostic !== "native_identity_unverified" &&
          attempt < 20;
          attempt++
        ) {
          yield* Effect.sleep("100 millis");
          const refreshed = (yield* select.pipe(Effect.mapError(() => storage)))[0];
          if (refreshed === undefined) return yield* Effect.fail(storage);
          current = refreshed;
        }
        if (
          current.state === "pending" ||
          (current.state === "accepted" && current.recovery_diagnostic !== null)
        ) {
          return yield* Effect.fail(unverifiable);
        }
        if (current.state === "failed") {
          return yield* Effect.fail(storage);
        }
        return {
          memberKey: existing.member_key,
          taskId: existing.task_id,
          workspaceMode: existing.workspace_mode,
        };
      });
      yield* reconcile(context.suiteContextId);
      const [prior] = yield* select.pipe(Effect.mapError(() => storage));
      if (prior !== undefined && (!maySubmit(prior) || prior.request_hash !== requestHash)) {
        return yield* replay(prior);
      }
      const parentRunId = yield* orchestrator
        .resolveSuiteV2ParentRun(scope)
        .pipe(Effect.mapError(() => missing));
      if (
        parentRunId !== caller.runId ||
        (prior !== undefined && prior.parent_run_id !== parentRunId)
      ) {
        return yield* Effect.fail(missing);
      }
      const model =
        prior === undefined
          ? (seat.modelSelection ?? context.modelSelection)
          : Option.getOrUndefined(decodeFrozenModel(prior.model_json));
      if (model == null || (prior !== undefined && prior.instance_id !== model.instanceId)) {
        return yield* Effect.fail(unavailableModel);
      }
      const validateTarget = policy.validateModel(context.projectId, model, "delegated-child");
      const driver = yield* validateTarget.pipe(Effect.mapError(() => blocked));
      if (prior !== undefined && prior.driver_kind !== driver) {
        yield* failReservation(prior, "target_driver_changed", true);
        return yield* Effect.fail(unavailableModel);
      }
      const references = input.references ?? [];
      const claimed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [existing] = yield* select;
            if (
              existing !== undefined &&
              (!maySubmit(existing) ||
                existing.request_hash !== requestHash ||
                existing.parent_run_id !== parentRunId ||
                existing.actor !== actor.actor ||
                existing.suite_context_id !== context.suiteContextId ||
                existing.driver_kind !== driver ||
                existing.model_json !== canonicalExpertV2Json(model))
            )
              return { existing };
            // Archive can begin after the initial caller check. Serialize the seat check
            // with both its drain marker and the quota reservation.
            const [parentSlot] = yield* sql`
              SELECT 1 FROM suite_frontstage_slots
              WHERE thread_id = ${caller.thread.id} AND suite_context_id = ${context.suiteContextId}
                AND environment_id = ${context.environmentId} AND actor = ${actor.actor}
                AND member_key = ${caller.memberKey} AND generation = ${generation} AND released_at IS NULL
                AND instance_id = ${caller.thread.providerInstanceId} AND driver_kind = 'pi'
                AND closing_command_id IS NULL AND restoring_command_id IS NULL
            `;
            if (parentSlot === undefined) return yield* Effect.fail(missing);
            const live = yield* contexts.authorizeOpenMember(context.suiteContextId, actor);
            yield* suites
              .assertActiveSeat(context.snapshot.suiteId, seat)
              .pipe(Effect.mapError(() => blocked));
            yield* contexts.assertRequiredReferencesAvailable(live, seat.memberKey, actor);
            const allowed = yield* contexts.listSeatReferences(live, seat.memberKey, actor);
            const targetAllowed = new Set(allowed.map(({ name }) => name));
            const sourceAllowed = new Set(
              (yield* contexts.listSeatReferences(live, caller.memberKey, actor)).map(
                ({ name }) => name,
              ),
            );
            const pins = [];
            for (const reference of references) {
              if (!targetAllowed.has(reference.refId) || !sourceAllowed.has(reference.refId))
                return yield* Effect.fail(blocked);
              const [artifact] = yield* sql<{
                version: number;
                sha256: string;
                resource_path: string;
                producer_member_key: string;
                producer_expert_id: string;
                producer_thread_id: string;
                draft_id: string;
              }>`
          SELECT * FROM suite_artifact_versions WHERE suite_context_id = ${live.suiteContextId} AND ref_id = ${reference.refId}
          ORDER BY version DESC LIMIT 1
        `;
              if (artifact === undefined || String(artifact.version) !== reference.version)
                return yield* Effect.fail(blocked);
              pins.push({
                refId: reference.refId,
                version: String(artifact.version),
                sha256: artifact.sha256,
                resourcePath: artifact.resource_path,
              });
            }
            if (existing !== undefined) return { existing: null };
            const [quota] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM suite_v2_delegations WHERE suite_context_id = ${context.suiteContextId}
          AND state IN ('pending', 'accepted')
      `;
            if ((quota?.count ?? 0) >= configuration.policy.maxActiveDelegations) {
              return yield* Effect.fail(
                failure("limit_exceeded", "The Suite Context delegation limit is reached."),
              );
            }
            yield* bindings
              .bindAndEnqueue({
                idempotencyKey: commandId,
                requestHash,
                commandId,
                kind: "suite-v2-delegation",
                threadId: childThreadId,
                parentThreadId: caller.thread.id,
                projectId: context.projectId,
                snapshotId: frozen.snapshotId,
                suiteSnapshotId: context.suiteSnapshotId,
                suiteContextId: context.suiteContextId,
                memberKey: seat.memberKey,
                launchModelJson: canonicalExpertV2Json(model),
                taskPermissionJson,
              })
              .pipe(Effect.mapError(() => storage));
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`INSERT INTO suite_v2_delegations
        (environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id, client_request_id,
         request_hash, command_id, child_thread_id, task_id, instance_id, driver_kind, model_json, handoff_targets_json, handoff_receipts_json, can_read_project_files, task_permission_json, state, created_at, updated_at, native_submission_started)
        VALUES (${context.environmentId}, ${context.suiteContextId}, ${actor.actor}, ${seat.memberKey}, ${caller.thread.id},
          ${parentRunId}, ${input.clientRequestId}, ${requestHash}, ${commandId}, ${childThreadId}, ${taskId},
          ${model.instanceId}, ${driver}, ${canonicalExpertV2Json(model)}, '[]',
          '[]', ${actor.canReadProjectFiles ? 1 : 0}, ${taskPermissionJson}, 'pending', ${now}, ${now}, 0)`;
            for (const pin of pins) {
              yield* sql`INSERT INTO suite_v2_delegated_refs
                (child_thread_id, suite_context_id, ref_id, version, sha256, resource_path)
              VALUES (${childThreadId}, ${context.suiteContextId}, ${pin.refId}, ${pin.version}, ${pin.sha256}, ${pin.resourcePath})`;
            }
            return { existing: null };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
      if (claimed.existing !== null) return yield* replay(claimed.existing);

      // Recheck both ends after the quota transaction and before crossing the native boundary.
      const stillAuthorized = yield* Effect.all([
        orchestrator.resolveSuiteV2ParentRun(scope).pipe(Effect.map((run) => run === parentRunId)),
        validateTarget.pipe(Effect.map((current) => current === driver)),
      ]).pipe(
        Effect.map(([parent, target]) => parent && target),
        Effect.orElseSucceed(() => false),
      );
      if (!stillAuthorized) {
        const [reserved] = yield* select.pipe(Effect.mapError(() => storage));
        if (reserved !== undefined)
          yield* failReservation(reserved, "dispatch_authorization_lost", true);
        return yield* Effect.fail(blocked);
      }

      let scratchFolder: Option.Option<string> = Option.none();
      const needsScratchWorkspace =
        context.scope.kind === "scratch" &&
        (finalTaskPermission !== null
          ? finalTaskPermission.scratchWrite
          : legacyAccess === "managed-scratch");
      if (needsScratchWorkspace) {
        const failScratchReservation = Effect.fn("SuiteV2Delegation.failScratchReservation")(
          function* (reason: string) {
            const [reserved] = yield* select.pipe(Effect.mapError(() => storage));
            if (reserved !== undefined) yield* failReservation(reserved, reason, true);
            return yield* Effect.fail(blocked);
          },
        );
        if (Option.isNone(scratchReservations)) {
          return yield* failScratchReservation("scratch_reservation_unavailable");
        }
        const prepared = yield* scratchReservations.value
          .prepare({
            environmentId: context.environmentId,
            projectId: context.projectId,
            suiteContextId: context.suiteContextId,
            actor: actor.actor,
            memberKey: seat.memberKey,
            threadId: childThreadId,
            commandId,
            kind: "delegated",
            parentThreadId: caller.thread.id,
            parentRunId,
            taskPermissionJson,
          })
          .pipe(
            Effect.mapError(() => failure("dependency_missing", "The Scratch reservation failed.")),
            Effect.catch(() => failScratchReservation("scratch_reservation_failed")),
          );
        scratchFolder = Option.some(prepared.folder);
      }
      if (needsScratchWorkspace && Option.isNone(scratchFolder)) {
        return yield* Effect.fail(blocked);
      }
      type DelegationWorkspaceStrategy = Extract<
        | ReturnType<typeof suiteWorktreeStrategy>
        | { type: "existing_worktree"; worktreePath: string; branch?: string }
        | { type: "root" },
        { type: "root" | "worktree" | "existing_worktree" }
      >;
      let workspaceStrategy: DelegationWorkspaceStrategy;
      if (workspaceMode === "read-only") {
        if (Option.isSome(scratchFolder)) {
          workspaceStrategy = {
            type: "existing_worktree",
            worktreePath: scratchFolder.value,
          };
        } else {
          const [ctxRow] = yield* sql<{
            readonly context_worktree_path: string | null;
            readonly context_branch: string | null;
          }>`
              SELECT context_worktree_path, context_branch
              FROM suite_contexts WHERE suite_context_id = ${context.suiteContextId}
                AND write_lease_thread_id IS NULL
            `.pipe(Effect.orElseSucceed(() => []));
          workspaceStrategy =
            ctxRow?.context_worktree_path != null && ctxRow.context_branch != null
              ? {
                  type: "existing_worktree",
                  worktreePath: ctxRow.context_worktree_path,
                  branch: ctxRow.context_branch,
                }
              : { type: "root" };
        }
      } else if (Option.isNone(worktreeManager) || context.workspaceRoot === null) {
        const [reserved] = yield* select.pipe(Effect.orElseSucceed(() => []));
        if (reserved !== undefined) {
          yield* failReservation(reserved, "worktree_manager_unavailable", true).pipe(
            Effect.ignore,
          );
        }
        return yield* Effect.fail(blocked);
      } else {
        const mgr = worktreeManager.value;
        const ctxWt = yield* mgr
          .ensureContextWorktree({
            suiteContextId: context.suiteContextId,
            projectRoot: context.workspaceRoot,
          })
          .pipe(
            Effect.tapError(() =>
              select.pipe(
                Effect.flatMap(([reserved]) =>
                  reserved !== undefined
                    ? failReservation(reserved, "worktree_preparation_failed", true)
                    : Effect.void,
                ),
                Effect.ignore,
              ),
            ),
          );
        if (workspaceMode === "serial") {
          const lease = yield* mgr.acquireWriteLease({
            suiteContextId: context.suiteContextId,
            threadId: childThreadId,
          });
          if (!lease.acquired) {
            const [reserved] = yield* select.pipe(Effect.orElseSucceed(() => []));
            if (reserved !== undefined) {
              yield* failReservation(reserved, "write_lease_busy", true).pipe(Effect.ignore);
            }
            return yield* Effect.fail(
              failure(
                "revision_conflict",
                `Shared Suite worktree is currently leased to active task ${lease.holderThreadId}. Wait for it to finish or delegate with workspaceMode="parallel".`,
              ),
            );
          }
          const pre = yield* mgr
            .checkpointWorktree({
              worktreePath: ctxWt.worktreePath,
              message: `linx(suite): checkpoint before serial ${seat.memberKey}`,
            })
            .pipe(
              Effect.tapError(() =>
                releaseWriteLease(childThreadId).pipe(
                  Effect.andThen(
                    select.pipe(
                      Effect.flatMap(([reserved]) =>
                        reserved !== undefined
                          ? failReservation(reserved, "worktree_checkpoint_failed", true)
                          : Effect.void,
                      ),
                      Effect.ignore,
                    ),
                  ),
                ),
              ),
            );
          if (pre.committed) {
            yield* sql`
              UPDATE suite_contexts SET context_head_sha = ${pre.commitSha}
              WHERE suite_context_id = ${context.suiteContextId}
            `.pipe(Effect.mapError(() => storage));
          }
          workspaceStrategy = {
            type: "existing_worktree",
            worktreePath: ctxWt.worktreePath,
            branch: ctxWt.branch,
          };
        } else {
          // Pin an immutable base without staging another writer's in-progress changes.
          const snapshotLease = { suiteContextId: context.suiteContextId, threadId: childThreadId };
          const lease = yield* mgr.acquireWriteLease(snapshotLease);
          let baseRef = ctxWt.headSha;
          if (lease.acquired) {
            const pre = yield* mgr
              .checkpointWorktree({
                worktreePath: ctxWt.worktreePath,
                message: `linx(suite): checkpoint before parallel ${seat.memberKey}`,
              })
              .pipe(
                Effect.tap((checkpoint) =>
                  sql`
              UPDATE suite_contexts SET context_head_sha = ${checkpoint.commitSha}
              WHERE suite_context_id = ${context.suiteContextId}
            `.pipe(Effect.mapError(() => storage)),
                ),
                Effect.ensuring(mgr.releaseWriteLease(snapshotLease).pipe(Effect.ignore)),
                Effect.tapError(() =>
                  select.pipe(
                    Effect.flatMap(([reserved]) =>
                      reserved
                        ? failReservation(reserved, "worktree_checkpoint_failed", true)
                        : Effect.void,
                    ),
                    Effect.ignore,
                  ),
                ),
              );
            baseRef = pre.commitSha;
          }
          workspaceStrategy = suiteParallelWorktreeStrategy(childThreadId, baseRef);
        }
      }

      const baseCommitSha =
        workspaceMode === "parallel" && workspaceStrategy.type === "worktree"
          ? workspaceStrategy.baseRef
          : workspaceMode === "serial" && Option.isSome(worktreeManager) && context.workspaceRoot
            ? ((yield* sql<{ readonly context_head_sha: string | null }>`
                SELECT context_head_sha FROM suite_contexts WHERE suite_context_id = ${context.suiteContextId}
              `.pipe(Effect.orElseSucceed(() => [])))[0]?.context_head_sha ?? null)
            : null;
      const persistedWorktreePath =
        workspaceStrategy.type === "existing_worktree" ? workspaceStrategy.worktreePath : null;
      const persistedWorktreeBranch =
        workspaceStrategy.type !== "root" ? (workspaceStrategy.branch ?? null) : null;
      const mergeStatus = workspaceMode === "parallel" ? "pending" : "none";

      // Zero is durable proof that the request never crossed this boundary.
      const submitted = yield* sql`UPDATE suite_v2_delegations
        SET native_submission_started = 1,
            workspace_mode = ${workspaceMode},
            base_commit_sha = ${baseCommitSha},
            merge_status = ${mergeStatus},
            worktree_path = ${persistedWorktreePath},
            worktree_branch = ${persistedWorktreeBranch},
            updated_at = ${DateTime.formatIso(yield* DateTime.now)}
        WHERE command_id = ${commandId} AND state = 'pending' AND native_submission_started = 0
          AND recovery_diagnostic IS NULL AND driver_kind = ${driver}
          AND EXISTS (SELECT 1 FROM suite_frontstage_slots s JOIN suite_contexts c
            ON c.suite_context_id = s.suite_context_id AND c.environment_id = s.environment_id
            WHERE c.suite_context_id = ${context.suiteContextId} AND c.closed_at IS NULL
              AND s.thread_id = ${caller.thread.id} AND s.generation = ${generation}
              AND s.actor = ${actor.actor} AND s.driver_kind = 'pi' AND s.released_at IS NULL
              AND s.closing_command_id IS NULL AND s.restoring_command_id IS NULL)
        RETURNING command_id`.pipe(Effect.mapError(() => storage));
      if (submitted.length === 0) {
        const [current] = yield* select.pipe(Effect.mapError(() => storage));
        if (current !== undefined && maySubmit(current)) {
          yield* failReservation(current, "dispatch_authorization_lost", true);
          return yield* Effect.fail(blocked);
        }
        yield* releaseWriteLease(childThreadId);
        if (current !== undefined) return yield* replay(current);
        return yield* Effect.fail(storage);
      }
      let dispatchStarted = false;
      const submission = yield* orchestrator
        .delegateTaskWithCommand(
          scope,
          {
            task: [
              "Objective",
              input.objective,
              "Acceptance",
              input.acceptance,
              ...(references.length === 0
                ? []
                : ["Authorized references", canonicalExpertV2Json(references)]),
            ].join("\n"),
            title: seat.title,
            mode: "async",
            isolation: workspaceMode === "parallel" ? "worktree" : "shared",
            runtimeMode: childRuntimeMode,
            interactionMode: seat.interactionMode ?? "default",
            target: {
              providerInstanceId: model.instanceId,
              driverKind: ProviderDriverKind.make(driver),
              model: model.model,
              options: model.options ?? [],
            },
          },
          commandId,
          parentRunId,
        )
        .pipe(
          Effect.provideService(SuiteV2DelegationAuthority, {
            onDispatchStart: () => {
              dispatchStarted = true;
            },
            commandId,
            parentThreadId: caller.thread.id,
            parentRunId,
            parentWorktreePath: caller.thread.worktreePath,
            childThreadId,
            projectId: context.projectId,
            environmentId: scope.environmentId,
            modelSelection: model,
            runtimeMode: childRuntimeMode,
            workspaceStrategy,
          }),
          Effect.result,
        );
      // Local validation can fail before T3 ever creates a command receipt.
      // Once dispatch starts, only native reconciliation may release the lease.
      if (submission._tag === "Failure" && !dispatchStarted) {
        const [reserved] = yield* select.pipe(Effect.mapError(() => storage));
        if (reserved !== undefined) {
          yield* failReservation(reserved, "native_preflight_rejected", false);
        }
        return yield* Effect.fail(failure("launch_failed", submission.failure.message));
      }
      yield* reconcile(context.suiteContextId);
      const [recorded] = yield* select.pipe(Effect.mapError(() => storage));
      if (recorded !== undefined) return yield* replay(recorded);
      return yield* Effect.fail(storage);
    });

    return SuiteV2DelegationService.of({ delegate, reconcile });
  }),
);
