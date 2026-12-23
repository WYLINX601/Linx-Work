import {
  LinxSkillRef,
  LinxSuiteV2Workflow,
  type LinxResolvedTaskPermission,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";

import { LinxIdempotencyConflictError, LinxStorageError } from "../persistence/Errors.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { decodeStoredTaskPermission } from "../suite/SuiteTaskPermission.ts";

const isWorkflowId = Schema.is(LinxSuiteV2Workflow.fields.workflowId);
const isAssemblyHash = Schema.is(LinxSkillRef.fields.contentHash);
const decodeRef = Schema.decodeUnknownOption(Schema.fromJsonString(LinxSkillRef), {
  onExcessProperty: "error",
});
export const workflowBindingRef = (json: string | null) =>
  json === null ? null : Option.getOrNull(decodeRef(json));

export interface LinxThreadBinding {
  readonly threadId: string;
  readonly snapshotId: string;
  readonly projectId: string;
  readonly runId: string | null;
  readonly parentThreadId: string | null;
  readonly suiteSnapshotId: string | null;
  readonly suiteContextId?: string;
  readonly memberKey: string | null;
  readonly workflowId: string | null;
  readonly workflowSkillRefJson: string | null;
  readonly workflowAssemblyHash: string | null;
  /** 1 for bindings created before native Expert commands existed; 2 once created under it. */
  readonly commandPolicyVersion: number;
  /** Set only by a verified `thread.runtime-mode.set`; pre-upgrade rows stay NULL. */
  readonly nativeExecutionUnlockedAt: string | null;
  readonly taskPermissionJson: string | null;
  readonly taskPermission: LinxResolvedTaskPermission | null;
  readonly createdAt: string;
}

export interface LinxOutboxRecord {
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly requestHash: string;
  readonly commandId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly state: "pending" | "sent" | "failed";
  readonly attempts: number;
  readonly lastError: string | null;
  readonly launchModelJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LinxBindAndEnqueueInput {
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly requestHash: string;
  readonly commandId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly snapshotId: string;
  readonly runId?: string | null;
  readonly launchModelJson?: string;
  readonly parentThreadId?: string | null;
  readonly suiteSnapshotId?: string | null;
  readonly suiteContextId?: string;
  readonly memberKey?: string | null;
  readonly workflowId?: string | null;
  readonly workflowSkillRefJson?: string | null;
  readonly workflowAssemblyHash?: string | null;
  /** New v2 launches record 2 so they may execute once W0 admits the host and driver. */
  readonly commandPolicyVersion?: number;
  readonly taskPermissionJson?: string | null;
}

export interface LinxRunSkillAssemblyInput {
  readonly snapshotId: string;
  readonly assemblyJson: string;
  readonly assemblyHash: string;
  readonly continuationOfRunId?: string | null;
  readonly environmentId?: string;
}

export interface LinxBindAndEnqueueResult {
  readonly binding: LinxThreadBinding;
  readonly outbox: LinxOutboxRecord;
  readonly resumed: boolean;
}

interface BindingRow {
  readonly t3_thread_id: string;
  readonly snapshot_id: string;
  readonly t3_project_id: string;
  readonly t3_run_id: string | null;
  readonly parent_thread_id: string | null;
  readonly suite_snapshot_id: string | null;
  readonly suite_context_id: string | null;
  readonly member_key: string | null;
  readonly workflow_id: string | null;
  readonly workflow_skill_ref_json: string | null;
  readonly workflow_assembly_hash: string | null;
  readonly command_policy_version: number;
  readonly native_execution_unlocked_at: string | null;
  readonly task_permission_json: string | null;
  readonly created_at: string;
}

interface OutboxRow {
  readonly idempotency_key: string;
  readonly kind: string;
  readonly request_hash: string;
  readonly command_id: string;
  readonly t3_thread_id: string;
  readonly t3_project_id: string;
  readonly state: "pending" | "sent" | "failed";
  readonly attempts: number;
  readonly last_error: string | null;
  readonly launch_model_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const toBinding = (row: BindingRow): LinxThreadBinding => ({
  threadId: row.t3_thread_id,
  snapshotId: row.snapshot_id,
  projectId: row.t3_project_id,
  runId: row.t3_run_id,
  parentThreadId: row.parent_thread_id,
  suiteSnapshotId: row.suite_snapshot_id,
  ...(row.suite_context_id === null ? {} : { suiteContextId: row.suite_context_id }),
  memberKey: row.member_key,
  workflowId: row.workflow_id,
  workflowSkillRefJson: row.workflow_skill_ref_json,
  workflowAssemblyHash: row.workflow_assembly_hash,
  commandPolicyVersion: row.command_policy_version,
  nativeExecutionUnlockedAt: row.native_execution_unlocked_at,
  taskPermissionJson: row.task_permission_json,
  taskPermission: decodeStoredTaskPermission(row.task_permission_json),
  createdAt: row.created_at,
});

const toOutbox = (row: OutboxRow): LinxOutboxRecord => ({
  idempotencyKey: row.idempotency_key,
  kind: row.kind,
  requestHash: row.request_hash,
  commandId: row.command_id,
  threadId: row.t3_thread_id,
  projectId: row.t3_project_id,
  state: row.state,
  attempts: row.attempts,
  lastError: row.last_error,
  launchModelJson: row.launch_model_json,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class ThreadBindingRepository extends Context.Service<
  ThreadBindingRepository,
  {
    readonly bindAndEnqueue: (
      input: LinxBindAndEnqueueInput,
    ) => Effect.Effect<
      LinxBindAndEnqueueResult,
      LinxIdempotencyConflictError | LinxStorageError | SqlError.SqlError
    >;
    readonly getBinding: (
      threadId: string,
    ) => Effect.Effect<LinxThreadBinding | null, LinxStorageError | SqlError.SqlError>;
    readonly getOutbox: (
      idempotencyKey: string,
    ) => Effect.Effect<LinxOutboxRecord | null, LinxStorageError | SqlError.SqlError>;
    readonly markSent: (
      idempotencyKey: string,
      runId?: string | null,
      assembly?: LinxRunSkillAssemblyInput,
    ) => Effect.Effect<void, LinxStorageError | SqlError.SqlError>;
    readonly markFailed: (
      idempotencyKey: string,
      lastError: string,
    ) => Effect.Effect<void, LinxStorageError | SqlError.SqlError>;
    readonly markPending: (
      idempotencyKey: string,
      lastError: string,
    ) => Effect.Effect<void, LinxStorageError | SqlError.SqlError>;
    /** Records a verified user mode selection. Never called for replay or inferred unlocks. */
    readonly unlockNativeExecution: (
      threadId: string,
      unlockedAt: string,
    ) => Effect.Effect<boolean, LinxStorageError | SqlError.SqlError>;
  }
>()("t3/linx/thread/ThreadBindingRepository") {}

export const layer = Layer.effect(
  ThreadBindingRepository,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;

    const selectBinding = (threadId: string) =>
      sql<BindingRow>`
        SELECT t3_thread_id, snapshot_id, t3_project_id, t3_run_id, parent_thread_id,
               suite_snapshot_id, suite_context_id, member_key, workflow_id,
               workflow_skill_ref_json, workflow_assembly_hash, command_policy_version,
               native_execution_unlocked_at, task_permission_json, created_at
        FROM thread_expert_bindings
        WHERE t3_thread_id = ${threadId}
      `;

    const selectOutbox = (idempotencyKey: string) =>
      sql<OutboxRow>`
        SELECT idempotency_key, kind, request_hash, command_id, t3_thread_id, t3_project_id,
               state, attempts, last_error, created_at, updated_at, launch_model_json
        FROM linx_outbox
        WHERE idempotency_key = ${idempotencyKey}
      `;

    const bindAndEnqueue = Effect.fn("ThreadBindingRepository.bindAndEnqueue")(function* (
      input: LinxBindAndEnqueueInput,
    ) {
      const result = yield* sql.withTransaction(
        Effect.gen(function* () {
          const ref = input.workflowSkillRefJson ?? null;
          if (input.workflowId != null || ref !== null || input.workflowAssemblyHash != null) {
            const skill = workflowBindingRef(ref);
            if (
              !input.suiteContextId ||
              !input.suiteSnapshotId ||
              !input.memberKey ||
              !isWorkflowId(input.workflowId) ||
              !isAssemblyHash(input.workflowAssemblyHash) ||
              skill === null ||
              !input.workflowId ||
              !input.workflowAssemblyHash
            ) {
              return yield* new LinxIdempotencyConflictError({
                idempotencyKey: input.idempotencyKey,
              });
            }
            const matches = yield* sql<{ matches_ref: number }>`
            SELECT (json_extract(w.value, '$.assemblyHash') = ${input.workflowAssemblyHash}
              AND json_extract(w.value, '$.packageId') = ${skill.packageId}
              AND json_extract(w.value, '$.revision') = ${skill.revision}
              AND json_extract(w.value, '$.contentHash') = ${skill.contentHash}
              AND json_extract(seat.value, '$.snapshotId') = ${input.snapshotId}) AS matches_ref
            FROM suite_contexts c JOIN suite_snapshots s ON s.suite_snapshot_id = c.suite_snapshot_id,
              json_each(s.content_json, '$.resolvedWorkflows') w,
              json_each(s.content_json, '$.resolvedSeats') seat
            WHERE c.suite_context_id = ${input.suiteContextId} AND c.project_id = ${input.projectId}
              AND c.suite_snapshot_id = ${input.suiteSnapshotId}
              AND json_extract(w.value, '$.workflowId') = ${input.workflowId}
              AND json_extract(seat.value, '$.memberKey') = ${input.memberKey}
          `;
            if (matches.length !== 1 || matches[0]?.matches_ref !== 1) {
              return yield* new LinxIdempotencyConflictError({
                idempotencyKey: input.idempotencyKey,
              });
            }
          }
          const existingOutbox = (yield* selectOutbox(input.idempotencyKey))[0];
          if (existingOutbox !== undefined) {
            if (existingOutbox.request_hash !== input.requestHash) {
              return yield* new LinxIdempotencyConflictError({
                idempotencyKey: input.idempotencyKey,
              });
            }
            const existingBinding = (yield* selectBinding(existingOutbox.t3_thread_id))[0];
            if (existingBinding === undefined) {
              return yield* new LinxStorageError({
                operation: "query",
                entity: "thread_expert_bindings",
                category: "missing-for-outbox",
              });
            }
            if (
              existingBinding.t3_thread_id !== input.threadId ||
              existingBinding.t3_project_id !== input.projectId ||
              existingBinding.snapshot_id !== input.snapshotId ||
              existingBinding.parent_thread_id !== (input.parentThreadId ?? null) ||
              existingBinding.suite_snapshot_id !== (input.suiteSnapshotId ?? null) ||
              existingBinding.suite_context_id !== (input.suiteContextId ?? null) ||
              existingBinding.member_key !== (input.memberKey ?? null) ||
              existingBinding.workflow_id !== (input.workflowId ?? null) ||
              existingBinding.workflow_skill_ref_json !== ref ||
              existingBinding.workflow_assembly_hash !== (input.workflowAssemblyHash ?? null) ||
              (input.taskPermissionJson !== undefined &&
                existingBinding.task_permission_json !== input.taskPermissionJson) ||
              (input.commandPolicyVersion !== undefined &&
                existingBinding.command_policy_version !== input.commandPolicyVersion)
            ) {
              return yield* new LinxIdempotencyConflictError({
                idempotencyKey: input.idempotencyKey,
              });
            }
            return {
              binding: toBinding(existingBinding),
              outbox: toOutbox(existingOutbox),
              resumed: true,
            };
          }

          const existingBinding = (yield* selectBinding(input.threadId))[0];
          if (existingBinding !== undefined) {
            return yield* new LinxIdempotencyConflictError({
              idempotencyKey: input.idempotencyKey,
            });
          }

          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const commandPolicyVersion = input.commandPolicyVersion ?? 1;
          yield* sql`
            INSERT INTO thread_expert_bindings
              (t3_thread_id, snapshot_id, t3_project_id, t3_run_id, parent_thread_id,
               suite_snapshot_id, suite_context_id, member_key, workflow_id,
               workflow_skill_ref_json, workflow_assembly_hash, command_policy_version,
               task_permission_json, created_at)
            VALUES
              (${input.threadId}, ${input.snapshotId}, ${input.projectId}, ${input.runId ?? null},
               ${input.parentThreadId ?? null}, ${input.suiteSnapshotId ?? null}, ${input.suiteContextId ?? null},
               ${input.memberKey ?? null}, ${input.workflowId ?? null},
               ${input.workflowSkillRefJson ?? null}, ${input.workflowAssemblyHash ?? null},
               ${commandPolicyVersion}, ${input.taskPermissionJson ?? null}, ${createdAt})
          `;
          yield* sql`
            INSERT INTO linx_outbox
              (idempotency_key, kind, request_hash, command_id, t3_thread_id, t3_project_id,
               state, attempts, last_error, created_at, updated_at, launch_model_json)
            VALUES
              (${input.idempotencyKey}, ${input.kind}, ${input.requestHash}, ${input.commandId},
               ${input.threadId}, ${input.projectId}, 'pending', 0, NULL, ${createdAt}, ${createdAt}, ${input.launchModelJson ?? null})
          `;
          const binding = (yield* selectBinding(input.threadId))[0];
          const outbox = (yield* selectOutbox(input.idempotencyKey))[0];
          if (binding === undefined || outbox === undefined) {
            return yield* new LinxStorageError({
              operation: "transaction",
              entity: "thread_binding_outbox",
              category: "missing-after-insert",
            });
          }
          return { binding: toBinding(binding), outbox: toOutbox(outbox), resumed: false };
        }),
      );
      return result;
    });

    const getBinding = Effect.fn("ThreadBindingRepository.getBinding")(function* (
      threadId: string,
    ) {
      const row = (yield* selectBinding(threadId))[0];
      return row === undefined ? null : toBinding(row);
    });

    const getOutbox = Effect.fn("ThreadBindingRepository.getOutbox")(function* (
      idempotencyKey: string,
    ) {
      const row = (yield* selectOutbox(idempotencyKey))[0];
      return row === undefined ? null : toOutbox(row);
    });

    const markSent = Effect.fn("ThreadBindingRepository.markSent")(function* (
      idempotencyKey: string,
      runId?: string | null,
      assembly?: LinxRunSkillAssemblyInput,
    ) {
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (runId !== undefined && runId !== null) {
            yield* sql`
              UPDATE thread_expert_bindings
              SET t3_run_id = ${runId}
              WHERE t3_thread_id = (
                SELECT t3_thread_id FROM linx_outbox WHERE idempotency_key = ${idempotencyKey}
              )
            `;
            if (assembly !== undefined) {
              yield* sql`
                INSERT INTO run_skill_assemblies
                  (t3_run_id, t3_thread_id, snapshot_id, assembly_json, assembly_hash,
                   continuation_of_run_id, created_at)
                SELECT ${runId}, outbox.t3_thread_id, ${assembly.snapshotId},
                       ${assembly.assemblyJson}, ${assembly.assemblyHash},
                       ${assembly.continuationOfRunId ?? null}, ${updatedAt}
                FROM linx_outbox AS outbox
                WHERE outbox.idempotency_key = ${idempotencyKey}
                ON CONFLICT(t3_run_id) DO NOTHING
              `;
              const [stored] = yield* sql<{ readonly t3_run_id: string }>`
                SELECT a.t3_run_id
                FROM run_skill_assemblies AS a
                JOIN linx_outbox AS o ON o.t3_thread_id = a.t3_thread_id
                WHERE o.idempotency_key = ${idempotencyKey} AND a.t3_run_id = ${runId}
                  AND a.snapshot_id = ${assembly.snapshotId}
                  AND a.assembly_json = ${assembly.assemblyJson}
                  AND a.assembly_hash = ${assembly.assemblyHash}
                  AND a.continuation_of_run_id IS ${assembly.continuationOfRunId ?? null}
              `;
              if (stored === undefined) {
                return yield* new LinxStorageError({
                  operation: "write",
                  entity: "run_skill_assemblies",
                  category: "run-assembly-conflict",
                });
              }
              if (assembly.environmentId !== undefined) {
                yield* sql`
                  INSERT INTO expert_run_identities (environment_id, run_id, model_selection_json)
                  SELECT ${assembly.environmentId}, ${runId}, launch_model_json
                  FROM linx_outbox WHERE idempotency_key = ${idempotencyKey}
                  ON CONFLICT(environment_id, run_id) DO NOTHING
                `;
                const [identity] = yield* sql<{ readonly run_id: string }>`
                  SELECT identity.run_id FROM expert_run_identities AS identity
                  JOIN linx_outbox AS outbox ON identity.model_selection_json = outbox.launch_model_json
                  WHERE outbox.idempotency_key = ${idempotencyKey}
                    AND identity.environment_id = ${assembly.environmentId} AND identity.run_id = ${runId}
                `;
                if (identity === undefined) {
                  return yield* new LinxStorageError({
                    operation: "write",
                    entity: "expert_run_identities",
                    category: "identity-conflict",
                  });
                }
              }
            }
          }
          yield* sql`
            UPDATE linx_outbox
            SET state = 'sent', last_error = NULL, updated_at = ${updatedAt}
            WHERE idempotency_key = ${idempotencyKey}
          `;
        }),
      );
    });

    const markFailed = Effect.fn("ThreadBindingRepository.markFailed")(function* (
      idempotencyKey: string,
      lastError: string,
    ) {
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE linx_outbox
        SET state = 'failed', last_error = ${lastError}, attempts = attempts + 1,
            updated_at = ${updatedAt}
        WHERE idempotency_key = ${idempotencyKey} AND state = 'pending'
      `;
    });

    const markPending = Effect.fn("ThreadBindingRepository.markPending")(function* (
      idempotencyKey: string,
      lastError: string,
    ) {
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE linx_outbox
        SET last_error = ${lastError}, attempts = attempts + 1, updated_at = ${updatedAt}
        WHERE idempotency_key = ${idempotencyKey} AND state = 'pending'
      `;
    });

    const unlockNativeExecution = Effect.fn("ThreadBindingRepository.unlockNativeExecution")(
      function* (threadId: string, unlockedAt: string) {
        // A single write turns the pre-upgrade restriction off. Repeating it keeps the first
        // verified selection so later replays cannot claim a fresh unlock.
        yield* sql`
          UPDATE thread_expert_bindings
          SET native_execution_unlocked_at = COALESCE(native_execution_unlocked_at, ${unlockedAt})
          WHERE t3_thread_id = ${threadId}
        `;
        const [row] = yield* sql<{ readonly unlocked_at: string | null }>`
          SELECT native_execution_unlocked_at AS unlocked_at
          FROM thread_expert_bindings WHERE t3_thread_id = ${threadId}
        `;
        return row?.unlocked_at != null;
      },
    );

    return ThreadBindingRepository.of({
      bindAndEnqueue,
      getBinding,
      getOutbox,
      markSent,
      markFailed,
      markPending,
      unlockNativeExecution,
    });
  }),
);
