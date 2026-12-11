// @effect-diagnostics nodeBuiltinImport:off - persisted native reservation IDs are deterministic.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  ModelSelection,
  NodeId,
  RunId,
  ThreadId,
  type LinxFailure,
  type LinxSuiteDelegateInput,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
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
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { ThreadBindingRepository } from "../thread/ThreadBindingRepository.ts";
import { SuiteArtifactService, draftGateTarget } from "./SuiteArtifactService.ts";
import { SuiteContextService } from "./SuiteContextService.ts";
import { SuiteDraftStore, type SuiteDraftReceipt } from "./SuiteDraftStore.ts";
import { SuiteGateStore } from "./SuiteGateStore.ts";
import { SuiteV2DelegationAuthority } from "./SuiteV2DelegationAuthority.ts";
import { SuiteV2ExecutionPolicy, type SuiteActiveCaller } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { suiteWorktreeStrategy } from "./SuiteWorktree.ts";

interface Reservation {
  readonly environment_id: string;
  readonly suite_context_id: string;
  readonly member_key: string;
  readonly command_id: string;
  readonly request_hash: string;
  readonly parent_thread_id: string;
  readonly parent_run_id: string;
  readonly child_thread_id: string;
  readonly task_id: string;
  readonly state: "pending" | "accepted" | "released" | "failed";
  readonly handoff_evidence_json: string | null;
  readonly handoff: "accepted" | "returned" | "needs-deliverable" | null;
}
type HandoffDecision = "accepted" | "returned";
const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const missing = failure("not_found", "The Suite delegation is unavailable.");
const storage = failure("launch_failed", "The Suite delegation could not be saved or verified.");
const blocked = failure("dependency_missing", "A required Suite dependency is unavailable.");
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const decodePreferred = Schema.decodeUnknownOption(ModelSelection);
const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalExpertV2Json(value)).digest("hex");

export class SuiteV2DelegationService extends Context.Service<
  SuiteV2DelegationService,
  {
    readonly delegate: (
      scope: McpInvocationScope,
      input: LinxSuiteDelegateInput,
    ) => Effect.Effect<
      { readonly memberKey: string; readonly taskId: string },
      LinxFailure,
      OrchestratorMcpService
    >;
    readonly reconcile: (suiteContextId?: string) => Effect.Effect<void, LinxFailure>;
    readonly listHandoffDrafts: (
      caller: SuiteActiveCaller,
      taskId: string,
    ) => Effect.Effect<ReadonlyArray<SuiteDraftReceipt>, LinxFailure>;
    readonly recordHandoff: (
      caller: SuiteActiveCaller,
      input: {
        readonly taskId: string;
        readonly decision: HandoffDecision;
        readonly draftIds: ReadonlyArray<string>;
        readonly gateReceiptIds: ReadonlyArray<string>;
      },
    ) => Effect.Effect<
      {
        readonly status: HandoffDecision | "needs-deliverable";
        readonly taskId: string;
        readonly childThreadId: string;
      },
      LinxFailure
    >;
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
    const drafts = yield* SuiteDraftStore;
    const gates = yield* SuiteGateStore;
    const artifacts = yield* SuiteArtifactService;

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
      )
        return yield* Effect.fail(storage);
      return task;
    });

    const reconcile = Effect.fn("SuiteV2Delegation.reconcile")(function* (suiteContextId?: string) {
      const pending = yield* sql<Reservation>`
      SELECT * FROM suite_v2_delegations WHERE state IN ('pending', 'accepted')
        AND (${suiteContextId ?? null} IS NULL OR suite_context_id = ${suiteContextId ?? null})
    `.pipe(Effect.mapError(() => storage));
      for (const row of pending) {
        const task = yield* nativeTask(row);
        if (task === undefined) {
          const receipt = yield* receipts
            .getByCommandId(CommandId.make(row.command_id))
            .pipe(Effect.mapError(() => storage));
          const parentDone =
            Option.isNone(receipt) && row.state === "pending"
              ? yield* projections
                  .getRun(ThreadId.make(row.parent_thread_id), RunId.make(row.parent_run_id))
                  .pipe(
                    Effect.map((run) => run !== undefined && terminal.has(run.status)),
                    Effect.orElseSucceed(() => false),
                  )
              : false;
          const rejected = Option.isSome(receipt) && receipt.value.status === "rejected";
          const stillAbsent =
            parentDone &&
            (yield* nativeTask(row)) === undefined &&
            Option.isNone(
              yield* receipts
                .getByCommandId(CommandId.make(row.command_id))
                .pipe(Effect.mapError(() => storage)),
            );
          if (rejected || stillAbsent) {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`UPDATE suite_v2_delegations SET state = 'failed'
                WHERE command_id = ${row.command_id} AND state = 'pending'`;
                  yield* bindings.markFailed(row.command_id, "native_delegation_not_accepted");
                }),
              )
              .pipe(Effect.mapError(() => storage));
          }
          continue;
        }
        const cancelled = task.status === "cancelled" || task.status === "interrupted";
        const released =
          terminal.has(task.status) &&
          (!cancelled || task.completionDelivery?.state === "disposed");
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const updated =
                yield* sql`UPDATE suite_v2_delegations SET state = ${released ? "released" : "accepted"}
            WHERE command_id = ${row.command_id} AND state IN ('pending', 'accepted') RETURNING command_id`;
              if (updated.length > 0 && row.state === "pending") {
                yield* bindings.markSent(row.command_id);
              }
            }),
          )
          .pipe(Effect.mapError(() => storage));
      }
    });

    const delegate = Effect.fn("SuiteV2Delegation.delegate")(function* (
      scope: McpInvocationScope,
      input: LinxSuiteDelegateInput,
    ) {
      const orchestrator = yield* OrchestratorMcpService;
      if (scope.thread === undefined || scope.client !== undefined)
        return yield* Effect.fail(missing);
      const caller = yield* policy
        .activeCaller(scope.thread.threadId, scope.thread.providerInstanceId)
        .pipe(Effect.mapError(() => missing));
      if (caller.role !== "coordinator-root") return yield* Effect.fail(missing);
      const { context, actor } = caller;
      const { configuration } = context.snapshot;
      const dedicatedWorktree =
        configuration.policy.sandbox === "workspace-write" &&
        configuration.policy.workspaceIsolation === "worktree";
      if (
        dedicatedWorktree
          ? caller.verifiedWorktree === undefined
          : configuration.policy.sandbox !== "read-only" ||
            configuration.policy.workspaceIsolation !== "shared"
      ) {
        return yield* Effect.fail(
          failure("incompatible", "The Suite workspace cannot delegate safely."),
        );
      }
      const seat = configuration.specialists.find(
        (member) => member.memberKey === input.memberKey && member.enabled,
      );
      const frozen = context.snapshot.resolvedSeats.find(
        (member) => member.memberKey === input.memberKey,
      );
      if (seat === undefined || frozen === undefined) return yield* Effect.fail(missing);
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
        for (let attempt = 0; current.state === "pending" && attempt < 20; attempt++) {
          yield* Effect.sleep("100 millis");
          const refreshed = (yield* select.pipe(Effect.mapError(() => storage)))[0];
          if (refreshed === undefined) return yield* Effect.fail(storage);
          current = refreshed;
        }
        if (current.state !== "accepted" && current.state !== "released") {
          return yield* Effect.fail(
            failure("launch_failed", "The Suite delegation has no accepted native task."),
          );
        }
        return { memberKey: existing.member_key, taskId: existing.task_id };
      });
      yield* reconcile(context.suiteContextId);
      const [prior] = yield* select.pipe(Effect.mapError(() => storage));
      if (prior !== undefined) return yield* replay(prior);
      const parentRunId = yield* orchestrator
        .resolveSuiteV2ParentRun(scope)
        .pipe(Effect.mapError(() => missing));
      if (parentRunId !== caller.runId) return yield* Effect.fail(missing);
      const expert = yield* experts.getById(frozen.snapshotId).pipe(Effect.mapError(() => blocked));
      if (expert?.schemaVersion !== 2) return yield* Effect.fail(blocked);
      const preferred = decodePreferred(expert.configuration.preferredModel);
      const model =
        seat.modelSelection ??
        context.modelSelection ??
        Option.getOrElse(preferred, () => caller.thread.modelSelection);
      yield* policy.validateModel(context.projectId, model).pipe(Effect.mapError(() => blocked));
      const references = input.references ?? [];
      const claimed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [existing] = yield* select;
            if (existing !== undefined) return { existing };
            const live = yield* contexts.authorizeOpenMember(context.suiteContextId, actor);
            yield* suites.assertActive(context.snapshot.suiteId).pipe(
              Effect.andThen(suites.resolveSeats(configuration, true)),
              Effect.mapError(() => blocked),
            );
            yield* contexts.assertRequiredReferencesAvailable(live, seat.memberKey, actor);
            const allowed = yield* contexts.listSeatReferences(live, seat.memberKey, actor);
            const targetAllowed = new Set(allowed.map(({ name }) => name));
            const sourceAllowed = new Set(
              (yield* contexts.listSeatReferences(live, caller.memberKey, actor)).map(
                ({ name }) => name,
              ),
            );
            const targets = [];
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
              targets.push({
                refId: artifact.draft_id,
                version: artifact.draft_id,
                sha256: artifact.sha256,
                producerMemberKey: artifact.producer_member_key,
                producerExpertId: artifact.producer_expert_id,
                producerThreadId: artifact.producer_thread_id,
              });
            }
            if (targets.length > 0 || (input.gateReceiptIds?.length ?? 0) > 0) {
              yield* gates.assertApproved({
                context: live,
                action: "handoff",
                targets,
                receiptIds: input.gateReceiptIds ?? [],
                canReview: (reviewer) => artifacts.canReview(live, reviewer),
              });
            }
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
              })
              .pipe(Effect.mapError(() => storage));
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`INSERT INTO suite_v2_delegations
        (environment_id, suite_context_id, actor, member_key, parent_thread_id, parent_run_id, client_request_id,
         request_hash, command_id, child_thread_id, task_id, instance_id, model_json, handoff_targets_json, handoff_receipts_json, can_read_project_files, state, created_at)
        VALUES (${context.environmentId}, ${context.suiteContextId}, ${actor.actor}, ${seat.memberKey}, ${caller.thread.id},
          ${parentRunId}, ${input.clientRequestId}, ${requestHash}, ${commandId}, ${childThreadId}, ${taskId},
          ${model.instanceId}, ${canonicalExpertV2Json(model)}, ${canonicalExpertV2Json(targets)},
          ${canonicalExpertV2Json(input.gateReceiptIds ?? [])}, ${actor.canReadProjectFiles ? 1 : 0}, 'pending', ${now})`;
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

      const result = yield* orchestrator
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
            isolation: dedicatedWorktree ? "worktree" : "shared",
            runtimeMode: "approval-required",
            interactionMode: seat.interactionMode ?? "default",
            target: {
              providerInstanceId: model.instanceId,
              model: model.model,
              options: model.options ?? [],
            },
          },
          commandId,
          parentRunId,
        )
        .pipe(
          Effect.provideService(SuiteV2DelegationAuthority, {
            commandId,
            parentThreadId: caller.thread.id,
            parentRunId,
            parentWorktreePath: caller.thread.worktreePath,
            childThreadId,
            projectId: context.projectId,
            environmentId: scope.environmentId,
            modelSelection: model,
            workspaceStrategy: dedicatedWorktree
              ? suiteWorktreeStrategy(childThreadId)
              : { type: "root" },
          }),
          Effect.result,
        );
      yield* reconcile(context.suiteContextId);
      const [recorded] = yield* select.pipe(Effect.mapError(() => storage));
      if (recorded?.state === "accepted" || recorded?.state === "released") {
        return yield* replay(recorded);
      }
      if (result._tag === "Failure") {
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const changed = yield* sql`UPDATE suite_v2_delegations SET state = 'failed'
            WHERE command_id = ${commandId} AND state = 'pending' RETURNING command_id`;
              if (changed.length > 0)
                yield* bindings.markFailed(commandId, "native_delegation_not_accepted");
            }),
          )
          .pipe(Effect.mapError(() => storage));
      }
      return yield* Effect.fail(storage);
    });

    const delivered = Effect.fn("SuiteV2Delegation.delivered")(function* (
      caller: SuiteActiveCaller,
      taskId: string,
    ) {
      if (caller.role !== "coordinator-root") return yield* Effect.fail(missing);
      const { context, actor } = caller;
      yield* contexts.authorizeOpenMember(context.suiteContextId, actor);
      const [row] = yield* sql<Reservation>`
        SELECT * FROM suite_v2_delegations
        WHERE suite_context_id = ${context.suiteContextId} AND parent_thread_id = ${caller.thread.id}
          AND task_id = ${taskId}`.pipe(Effect.mapError(() => storage));
      if (row === undefined) return yield* Effect.fail(missing);
      const task = yield* nativeTask(row);
      if (task?.status !== "completed" || task.completionDelivery?.state !== "delivered") {
        return yield* Effect.fail(missing);
      }
      const childThreadId = ThreadId.make(row.child_thread_id);
      const result = yield* projections
        .getThreadRecords(childThreadId, ["runs", "contextTransfers"])
        .pipe(Effect.mapError(() => storage));
      const originalMessage = IdAllocator.derive.delegatedTaskMessage({
        commandId: CommandId.make(row.command_id),
      });
      const run = result.runs.find(
        (item) => item.userMessageId === originalMessage && item.status === "completed",
      );
      if (
        run === undefined ||
        !result.contextTransfers.some(
          (item) =>
            item.type === "subagent_result" &&
            item.status === "consumed" &&
            item.sourceThreadId === childThreadId &&
            item.targetThreadId === caller.thread.id &&
            item.sourcePoint.runId === run.id,
        )
      )
        return yield* Effect.fail(missing);
      return { row, childThreadId, childRunId: run.id };
    });

    const authorizeHandoffDrafts = Effect.fn("SuiteV2Delegation.authorizeHandoffDrafts")(function* (
      caller: SuiteActiveCaller,
      child: Effect.Success<ReturnType<typeof delivered>>,
    ) {
      if (!caller.actor.canReadProjectFiles) return yield* Effect.fail(missing);
      const readRun = { threadId: child.childThreadId, runId: child.childRunId };
      yield* contexts.assertRunReferencesAuthorized(
        caller.context,
        child.row.member_key,
        caller.actor,
        readRun,
      );
      yield* contexts.assertRunReferencesAuthorized(
        caller.context,
        caller.memberKey,
        caller.actor,
        readRun,
      );
    });

    const listHandoffDrafts = Effect.fn("SuiteV2Delegation.listHandoffDrafts")(function* (
      caller: SuiteActiveCaller,
      taskId: string,
    ) {
      const child = yield* delivered(caller, taskId);
      if (!(yield* authorizeHandoffDrafts(caller, child).pipe(Effect.isSuccess))) return [];
      const { childThreadId, childRunId } = child;
      const rows = yield* sql<{
        draft_id: string;
        title: string;
        sha256: string;
        byte_length: number;
      }>`
        SELECT draft_id, title, sha256, byte_length FROM suite_drafts
        WHERE suite_context_id = ${caller.context.suiteContextId}
          AND producer_thread_id = ${childThreadId} AND producer_run_id = ${childRunId}
          AND producer_actor = ${caller.actor.actor}
        ORDER BY created_at, draft_id
      `.pipe(Effect.mapError(() => storage));
      return rows.map((row) => ({
        draftId: row.draft_id,
        title: row.title,
        sha256: row.sha256,
        byteLength: row.byte_length,
      }));
    });

    const recordHandoff = Effect.fn("SuiteV2Delegation.recordHandoff")(function* (
      caller: SuiteActiveCaller,
      input: {
        readonly taskId: string;
        readonly decision: HandoffDecision;
        readonly draftIds: ReadonlyArray<string>;
        readonly gateReceiptIds: ReadonlyArray<string>;
      },
    ) {
      if (caller.role !== "coordinator-root") return yield* Effect.fail(missing);
      const { context, actor } = caller;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const child = yield* delivered(caller, input.taskId);
            const { row, childThreadId, childRunId } = child;
            const targets = [];
            if (input.draftIds.length > 0) {
              yield* authorizeHandoffDrafts(caller, child);
              for (const draftId of input.draftIds) {
                const draft = yield* drafts.read(draftId, {
                  context,
                  actor,
                  access: { kind: "handoff", childThreadId, childRunId },
                });
                if (draft.producerThreadId !== row.child_thread_id)
                  return yield* Effect.fail(missing);
                targets.push(draftGateTarget(draft));
              }
              yield* gates.assertApproved({
                context,
                action: "handoff",
                targets,
                receiptIds: input.gateReceiptIds,
                canReview: (reviewer) => artifacts.canReview(context, reviewer),
              });
            }
            const status: HandoffDecision | "needs-deliverable" =
              targets.length === 0 && input.decision === "accepted"
                ? "needs-deliverable"
                : input.decision;
            const evidence = canonicalExpertV2Json({
              status,
              childThreadId: row.child_thread_id,
              targets,
              gateReceiptIds: input.gateReceiptIds,
              actor: actor.actor,
              memberKey: caller.memberKey,
            });
            if (row.handoff !== null && row.handoff !== "needs-deliverable") {
              if (row.handoff !== status || row.handoff_evidence_json !== evidence) {
                return yield* Effect.fail(
                  failure("revision_conflict", "The Suite handoff already has a decision."),
                );
              }
              return { status, taskId: row.task_id, childThreadId: row.child_thread_id };
            }
            yield* sql`UPDATE suite_v2_delegations SET state = 'released', handoff = ${status},
              handoff_evidence_json = ${evidence} WHERE command_id = ${row.command_id}`;
            return { status, taskId: row.task_id, childThreadId: row.child_thread_id };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
    });

    return SuiteV2DelegationService.of({ delegate, reconcile, listHandoffDrafts, recordHandoff });
  }),
);
