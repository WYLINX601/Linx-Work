// oxlint-disable-next-line effecttsgo/node-builtin-import -- reservation identities use SHA-256.
import * as NodeCrypto from "node:crypto";
import { CommandId, ProjectId, ThreadId, type LinxFailure, type RunId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { isMalformedStoredTaskPermission } from "./SuiteTaskPermission.ts";

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const unavailable = failure(
  "launch_failed",
  "The Suite Scratch directory reservation could not be verified.",
);
const conflict = failure(
  "launch_failed",
  "The Suite Scratch directory reservation conflicts with an existing Thread.",
);

interface ReservationRow {
  readonly environment_id: string;
  readonly project_id: string;
  readonly suite_context_id: string;
  readonly actor: string;
  readonly member_key: string;
  readonly kind: "foreground" | "delegated";
  readonly parent_thread_id: string | null;
  readonly parent_run_id: string | null;
  readonly thread_id: string;
  readonly command_id: string;
  readonly request_hash: string;
  readonly state: "reserved" | "ready" | "released" | "quarantined";
  readonly folder: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly prepared_at: string | null;
  readonly released_at: string | null;
  readonly reclaim_state: "reclaiming" | "reclaimed" | "unverified" | null;
  readonly reclaim_started_at: string | null;
  readonly reclaimed_at: string | null;
  readonly quarantine_reason: string | null;
  readonly task_permission_json: string | null;
}

export interface SuiteScratchReservationInput {
  readonly environmentId: string;
  readonly projectId: ProjectId;
  readonly suiteContextId: string;
  readonly actor: string;
  readonly memberKey: string;
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly kind: "foreground" | "delegated";
  readonly parentThreadId?: ThreadId;
  readonly parentRunId?: RunId;
  readonly taskPermissionJson?: string | null;
}

export interface SuiteScratchReady {
  readonly folder: string;
  readonly commandId: CommandId;
}

const hash = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalExpertV2Json(value)).digest("hex");

export class SuiteScratchReservations extends Context.Service<
  SuiteScratchReservations,
  {
    /**
     * Persist the native reservation before the filesystem is touched, then return
     * the verified per-Thread directory. The operation is replay-safe after a
     * crash at any point between reservation, directory creation and receipt.
     */
    readonly prepare: (
      input: SuiteScratchReservationInput,
    ) => Effect.Effect<SuiteScratchReady, LinxFailure>;
    readonly assertReady: (input: {
      readonly threadId: ThreadId;
      readonly folder: string;
      readonly suiteContextId?: string;
      readonly projectId?: ProjectId;
      readonly commandId?: CommandId;
      readonly taskPermissionJson?: string | null;
    }) => Effect.Effect<SuiteScratchReady, LinxFailure>;
    /** Release the quota/ownership record. The directory remains for history cleanup. */
    readonly release: (threadId: ThreadId) => Effect.Effect<void, LinxFailure>;
    /** Quarantine unknown replacements without deleting or reallocating them. */
    readonly reconcile: () => Effect.Effect<void, LinxFailure>;
    /** Release reservations whose owning thread/slot is already terminal. */
    readonly releaseTerminal: () => Effect.Effect<void, LinxFailure>;
    /**
     * Reclaim released directories one at a time. A persisted `reclaiming` claim
     * blocks recovery before the filesystem is touched, so a crash resumes the
     * same reclaim instead of racing a new allocation.
     */
    readonly reclaimReleased: () => Effect.Effect<void, LinxFailure>;
  }
>()("t3/linx/suite/SuiteScratchReservations") {}

const matches = (row: ReservationRow, input: SuiteScratchReservationInput) =>
  row.environment_id === input.environmentId &&
  row.project_id === input.projectId &&
  row.suite_context_id === input.suiteContextId &&
  row.actor === input.actor &&
  row.member_key === input.memberKey &&
  row.thread_id === input.threadId &&
  row.command_id === input.commandId &&
  row.kind === input.kind &&
  row.parent_thread_id === (input.parentThreadId ?? null) &&
  row.parent_run_id === (input.parentRunId ?? null) &&
  row.task_permission_json === (input.taskPermissionJson ?? null) &&
  row.request_hash === hash(input);

export const layer = Layer.effect(
  SuiteScratchReservations,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const folders = yield* Effect.serviceOption(ManagedProjectFolders);

    const read = (threadId: ThreadId) =>
      sql<ReservationRow>`
        SELECT * FROM suite_scratch_directory_reservations
        WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]));

    const quarantine = Effect.fn("SuiteScratchReservations.quarantine")(function* (
      threadId: ThreadId,
      reason: string,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE suite_scratch_directory_reservations
        SET state = 'quarantined', quarantine_reason = ${reason}, updated_at = ${now}
        WHERE thread_id = ${threadId} AND state IN ('reserved', 'ready')
      `.pipe(Effect.ignore({ log: true }));
    });

    const reserve = Effect.fn("SuiteScratchReservations.reserve")(function* (
      input: SuiteScratchReservationInput,
    ) {
      const requestHash = hash(input);
      const now = DateTime.formatIso(yield* DateTime.now);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* read(input.threadId);
            if (existing !== undefined) {
              if (!matches(existing, input)) return yield* Effect.fail(conflict);
              if (existing.state === "released") {
                if (existing.reclaim_state !== null) return yield* Effect.fail(conflict);
                const claimed = yield* sql`
                  UPDATE suite_scratch_directory_reservations
                  SET state = 'reserved', reclaimed_at = NULL, reclaim_state = NULL,
                    reclaim_started_at = NULL, released_at = NULL, folder = NULL,
                    prepared_at = NULL, updated_at = ${now}
                  WHERE thread_id = ${input.threadId} AND state = 'released'
                    AND reclaim_state IS NULL
                  RETURNING thread_id
                `.pipe(Effect.mapError(() => unavailable));
                if (claimed.length !== 1) return yield* Effect.fail(conflict);
                return (yield* read(input.threadId))!;
              }
              return existing;
            }
            const [byCommand] = yield* sql<ReservationRow>`
              SELECT * FROM suite_scratch_directory_reservations
              WHERE environment_id = ${input.environmentId} AND command_id = ${input.commandId}
            `;
            if (byCommand !== undefined) return yield* Effect.fail(conflict);
            yield* sql`
              INSERT INTO suite_scratch_directory_reservations
                (environment_id, project_id, suite_context_id, actor, member_key, kind,
                 parent_thread_id, parent_run_id, thread_id, command_id, request_hash, task_permission_json,
                 state, created_at, updated_at)
              VALUES (${input.environmentId}, ${input.projectId}, ${input.suiteContextId},
                ${input.actor}, ${input.memberKey}, ${input.kind},
                ${input.parentThreadId ?? null}, ${input.parentRunId ?? null},
                ${input.threadId}, ${input.commandId}, ${requestHash}, ${input.taskPermissionJson ?? null},
                'reserved', ${now}, ${now})
            `;
            return (yield* read(input.threadId))!;
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : unavailable)));
    });

    const prepare = Effect.fn("SuiteScratchReservations.prepare")(function* (
      input: SuiteScratchReservationInput,
    ) {
      if (isMalformedStoredTaskPermission(input.taskPermissionJson)) {
        return yield* Effect.fail(unavailable);
      }
      if (Option.isNone(folders)) return yield* Effect.fail(unavailable);
      const reserved = yield* reserve(input);
      if (reserved.state === "quarantined") return yield* Effect.fail(unavailable);
      if (reserved.state === "ready") {
        if (
          reserved.folder === null ||
          !(yield* folders.value.isSuiteScratchThreadFolder(input.threadId, reserved.folder))
        ) {
          yield* quarantine(input.threadId, "ready_directory_missing_or_replaced");
          return yield* Effect.fail(unavailable);
        }
        return { folder: reserved.folder, commandId: input.commandId } as const;
      }
      const created = yield* folders.value
        .suiteScratchFolderForThread({
          projectId: input.projectId,
          suiteContextId: input.suiteContextId,
          threadId: input.threadId,
          commandId: input.commandId,
        })
        .pipe(
          Effect.mapError(() => unavailable),
          Effect.onError(() => quarantine(input.threadId, "folder_prepare_failed")),
        );
      if (Option.isNone(created)) {
        yield* quarantine(input.threadId, "folder_not_created");
        return yield* Effect.fail(unavailable);
      }
      if (!(yield* folders.value.isSuiteScratchThreadFolder(input.threadId, created.value))) {
        yield* quarantine(input.threadId, "folder_identity_unverified");
        return yield* Effect.fail(unavailable);
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      const updated = yield* sql`
        UPDATE suite_scratch_directory_reservations
        SET state = 'ready', folder = ${created.value}, prepared_at = ${now},
          updated_at = ${now}, quarantine_reason = NULL
        WHERE thread_id = ${input.threadId} AND command_id = ${input.commandId}
          AND state = 'reserved'
        RETURNING thread_id
      `.pipe(Effect.mapError(() => unavailable));
      if (updated.length !== 1) {
        // Another recovery worker may have completed the same reservation.
        const current = yield* read(input.threadId).pipe(Effect.mapError(() => unavailable));
        if (
          current?.state !== "ready" ||
          current.folder !== created.value ||
          !(yield* folders.value.isSuiteScratchThreadFolder(input.threadId, created.value))
        ) {
          return yield* Effect.fail(unavailable);
        }
      }
      return { folder: created.value, commandId: input.commandId } as const;
    });

    const assertReady = Effect.fn("SuiteScratchReservations.assertReady")(function* (input: {
      readonly threadId: ThreadId;
      readonly folder: string;
      readonly suiteContextId?: string;
      readonly projectId?: ProjectId;
      readonly commandId?: CommandId;
      readonly taskPermissionJson?: string | null;
    }) {
      if (isMalformedStoredTaskPermission(input.taskPermissionJson)) {
        return yield* Effect.fail(unavailable);
      }
      if (Option.isNone(folders)) return yield* Effect.fail(unavailable);
      const row = yield* read(input.threadId).pipe(Effect.mapError(() => unavailable));
      if (
        row?.state !== "ready" ||
        row.reclaim_state !== null ||
        row.folder !== input.folder ||
        (input.suiteContextId !== undefined && row.suite_context_id !== input.suiteContextId) ||
        (input.projectId !== undefined && row.project_id !== input.projectId) ||
        (input.commandId !== undefined && row.command_id !== input.commandId) ||
        (input.taskPermissionJson !== undefined &&
          row.task_permission_json !== input.taskPermissionJson) ||
        !(yield* folders.value.isSuiteScratchThreadFolder(input.threadId, input.folder))
      ) {
        return yield* Effect.fail(unavailable);
      }
      return { folder: row.folder, commandId: CommandId.make(row.command_id) } as const;
    });

    const release = Effect.fn("SuiteScratchReservations.release")(function* (threadId: ThreadId) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE suite_scratch_directory_reservations
        SET state = 'released', released_at = COALESCE(released_at, ${now}), updated_at = ${now}
        WHERE thread_id = ${threadId} AND state IN ('reserved', 'ready')
      `.pipe(Effect.mapError(() => unavailable));
    });

    const reconcile = Effect.fn("SuiteScratchReservations.reconcile")(function* () {
      if (Option.isNone(folders)) return;
      const rows = yield* sql<Pick<ReservationRow, "thread_id" | "folder">>`
        SELECT thread_id, folder FROM suite_scratch_directory_reservations WHERE state = 'ready'
      `.pipe(Effect.mapError(() => unavailable));
      yield* Effect.forEach(
        rows,
        ({ thread_id, folder }) =>
          Effect.gen(function* () {
            if (
              folder === null ||
              !(yield* folders.value.isSuiteScratchThreadFolder(ThreadId.make(thread_id), folder))
            ) {
              yield* quarantine(
                ThreadId.make(thread_id),
                "reconcile_directory_missing_or_replaced",
              );
            }
          }).pipe(Effect.ignore({ log: true })),
        { discard: true },
      );
    });

    const releaseTerminal = Effect.fn("SuiteScratchReservations.releaseTerminal")(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE suite_scratch_directory_reservations AS reservation
        SET state = 'released', released_at = COALESCE(released_at, ${now}), updated_at = ${now}
        WHERE reservation.state IN ('reserved', 'ready')
          AND (
            EXISTS (
              SELECT 1 FROM linx_outbox AS outbox
              WHERE outbox.t3_thread_id = reservation.thread_id
                AND outbox.kind = 'suite-member' AND outbox.state = 'failed'
            )
            OR EXISTS (
              SELECT 1 FROM suite_v2_delegations AS delegation
              WHERE delegation.child_thread_id = reservation.thread_id
                AND delegation.state IN ('failed', 'released')
            )
            OR (
              reservation.kind = 'foreground'
              AND EXISTS (
                SELECT 1 FROM suite_frontstage_slots AS released
                WHERE released.thread_id = reservation.thread_id
                  AND released.released_at IS NOT NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM suite_frontstage_slots AS slot
                WHERE slot.thread_id = reservation.thread_id
                  AND slot.released_at IS NULL
              )
            )
          )
      `.pipe(Effect.mapError(() => unavailable));
    });

    const reclaimReleased = Effect.fn("SuiteScratchReservations.reclaimReleased")(function* () {
      if (Option.isNone(folders)) return;
      const rows = yield* sql<
        Pick<
          ReservationRow,
          | "environment_id"
          | "project_id"
          | "suite_context_id"
          | "thread_id"
          | "command_id"
          | "folder"
        >
      >`
        SELECT environment_id, project_id, suite_context_id, thread_id, command_id, folder
        FROM suite_scratch_directory_reservations AS reservation
        WHERE reservation.state = 'released' AND reservation.folder IS NOT NULL
          AND (reservation.reclaim_state IS NULL OR reservation.reclaim_state = 'reclaiming')
          AND NOT EXISTS (
            SELECT 1 FROM suite_frontstage_slots AS slot
            WHERE slot.thread_id = reservation.thread_id AND slot.released_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM suite_v2_delegations AS delegation
            WHERE delegation.child_thread_id = reservation.thread_id
              AND delegation.state IN ('pending', 'accepted')
          )
        ORDER BY reservation.released_at ASC
        LIMIT 8
      `.pipe(Effect.mapError(() => unavailable));
      yield* Effect.forEach(
        rows,
        (row) =>
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            const claimed = yield* sql`
              UPDATE suite_scratch_directory_reservations
              SET reclaim_state = 'reclaiming',
                reclaim_started_at = COALESCE(reclaim_started_at, ${now}),
                updated_at = ${now}
              WHERE thread_id = ${row.thread_id} AND state = 'released'
                AND (reclaim_state IS NULL OR reclaim_state = 'reclaiming')
              RETURNING thread_id
            `.pipe(Effect.mapError(() => unavailable));
            if (claimed.length !== 1 || row.folder === null) return;
            const outcome = yield* folders.value.reclaimSuiteScratchFolder({
              folder: row.folder,
              projectId: ProjectId.make(row.project_id),
              suiteContextId: row.suite_context_id,
              threadId: ThreadId.make(row.thread_id),
              commandId: CommandId.make(row.command_id),
            });
            const finishedAt = DateTime.formatIso(yield* DateTime.now);
            if (outcome === "reclaimed" || outcome === "missing") {
              yield* sql`
                UPDATE suite_scratch_directory_reservations
                SET reclaim_state = 'reclaimed', reclaimed_at = ${finishedAt},
                  updated_at = ${finishedAt}
                WHERE thread_id = ${row.thread_id} AND reclaim_state = 'reclaiming'
              `.pipe(Effect.ignore({ log: true }));
              return;
            }
            yield* sql`
              UPDATE suite_scratch_directory_reservations
              SET state = 'quarantined', reclaim_state = 'unverified',
                quarantine_reason = 'reclaim_directory_unverified',
                updated_at = ${finishedAt}
              WHERE thread_id = ${row.thread_id} AND reclaim_state = 'reclaiming'
            `.pipe(Effect.ignore({ log: true }));
          }).pipe(Effect.ignore({ log: true })),
        { concurrency: 1, discard: true },
      );
    });

    return SuiteScratchReservations.of({
      prepare,
      assertReady,
      release,
      reconcile,
      releaseTerminal,
      reclaimReleased,
    });
  }),
);
