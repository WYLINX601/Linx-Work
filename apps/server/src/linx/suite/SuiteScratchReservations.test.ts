// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fixture reproduces the persisted request hash.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import * as LinxSqlite from "../persistence/LinxSqlite.ts";
import { encodeTaskPermission, NO_WRITE_TASK_PERMISSION } from "./SuiteTaskPermission.ts";
import {
  layer as reservationsLayer,
  SuiteScratchReservations,
  type SuiteScratchReservationInput,
} from "./SuiteScratchReservations.ts";

const environmentId = "reservation-environment";
const projectId = ProjectId.make("reservation-project");
const suiteContextId = "reservation-context";
const actor = "reservation-owner";
const memberKey = "producer";
const threadId = ThreadId.make("linx:suite:v2:member:reservation");
const commandId = CommandId.make("suite-reservation-command");
const stamp = "2026-12-13T00:00:00.000Z";
const folder = `/managed/suite-scratch/${threadId}`;

const request = (overrides: Partial<SuiteScratchReservationInput> = {}) =>
  ({
    environmentId,
    projectId,
    suiteContextId,
    actor,
    memberKey,
    threadId,
    commandId,
    kind: "foreground",
    ...overrides,
  }) as const;

const services = (state: {
  replaced: boolean;
  allocations: number;
  reclaimed?: number;
  reclaimOutcome?: "reclaimed" | "missing" | "unverified";
}) =>
  reservationsLayer.pipe(
    Layer.provide(
      Layer.mock(ManagedProjectFolders)({
        suiteScratchFolderForThread: () =>
          Effect.sync(() => {
            state.allocations += 1;
            return Option.some(folder);
          }),
        isSuiteScratchThreadFolder: (id: ThreadId, candidate: string) =>
          Effect.succeed(!state.replaced && id === threadId && candidate === folder),
        reclaimSuiteScratchFolder: () =>
          Effect.sync(() => {
            state.reclaimed = (state.reclaimed ?? 0) + 1;
            return state.reclaimOutcome ?? "reclaimed";
          }),
      } as never),
    ),
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          yield* runLinxMigrations;
          const sql = yield* LinxSqlite.LinxSqlClient;
          yield* sql`
            INSERT INTO suite_snapshots
              (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
            VALUES ('reservation-snapshot', 'reservation-suite', 1, '{}', ${"a".repeat(64)}, ${stamp})
          `;
          yield* sql`
            INSERT INTO suite_contexts
              (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id,
               scope_json, scope_root, workspace_root, created_at)
            VALUES (${suiteContextId}, ${environmentId}, ${projectId}, ${actor},
              'reservation-snapshot', '{"kind":"scratch"}', '', NULL, ${stamp})
          `;
        }),
      ).pipe(Layer.provideMerge(LinxSqlite.layer(":memory:"))),
    ),
    Layer.provide(NodeServices.layer),
  );

it.effect("persists before allocation and replays the same Thread reservation", () => {
  const state = { replaced: false, allocations: 0 };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    const first = yield* reservations.prepare(request());
    assert.equal(first.folder, folder);
    assert.equal(state.allocations, 1);
    const replayed = yield* reservations.prepare(request());
    assert.deepEqual(replayed, first);
    assert.equal(state.allocations, 1);
    const [row] = yield* sql<{
      state: string;
      folder: string;
      command_id: string;
      prepared_at: string | null;
    }>`SELECT state, folder, command_id, prepared_at
      FROM suite_scratch_directory_reservations WHERE thread_id = ${threadId}`;
    assert.equal(row?.state, "ready");
    assert.equal(row?.folder, folder);
    assert.equal(row?.command_id, commandId);
    assert.isString(row?.prepared_at);
    yield* reservations.release(threadId);
    const [released] = yield* sql<{ state: string; released_at: string | null }>`
      SELECT state, released_at FROM suite_scratch_directory_reservations
      WHERE thread_id = ${threadId}
    `;
    assert.equal(released?.state, "released");
    assert.isString(released?.released_at);
  }).pipe(Effect.provide(services(state)));
});

it.effect("fails closed on command conflicts and replacement without reallocating", () => {
  const state = { replaced: false, allocations: 0 };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    yield* reservations.prepare(request());
    const differentCommand = yield* Effect.flip(
      reservations.prepare(
        request({
          commandId: CommandId.make("different-reservation-command"),
        }),
      ),
    );
    assert.equal(differentCommand.code, "launch_failed");

    state.replaced = true;
    const replaced = yield* Effect.flip(reservations.prepare(request()));
    assert.equal(replaced.code, "launch_failed");
    assert.equal(state.allocations, 1);
    const [row] = yield* sql<{ state: string; quarantine_reason: string | null }>`
      SELECT state, quarantine_reason FROM suite_scratch_directory_reservations
      WHERE thread_id = ${threadId}
    `;
    assert.equal(row?.state, "quarantined");
    assert.equal(row?.quarantine_reason, "ready_directory_missing_or_replaced");
  }).pipe(Effect.provide(services(state)));
});

it.effect("resumes a persisted reservation after directory preparation is interrupted", () => {
  const state = { replaced: false, allocations: 0 };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    const input = request();
    const requestHash = NodeCrypto.createHash("sha256")
      .update(canonicalExpertV2Json(input))
      .digest("hex");
    yield* sql`
      INSERT INTO suite_scratch_directory_reservations
        (environment_id, project_id, suite_context_id, actor, member_key, kind,
         thread_id, command_id, request_hash, state, created_at, updated_at)
      VALUES (${environmentId}, ${projectId}, ${suiteContextId}, ${actor}, ${memberKey},
        'foreground', ${threadId}, ${commandId}, ${requestHash}, 'reserved', ${stamp}, ${stamp})
    `;

    const resumed = yield* reservations.prepare(input);
    assert.equal(resumed.folder, folder);
    assert.equal(state.allocations, 1);
    const [row] = yield* sql<{ state: string; folder: string; prepared_at: string | null }>`
      SELECT state, folder, prepared_at FROM suite_scratch_directory_reservations
      WHERE thread_id = ${threadId}
    `;
    assert.equal(row?.state, "ready");
    assert.equal(row?.folder, folder);
    assert.isString(row?.prepared_at);
  }).pipe(Effect.provide(services(state)));
});

it.effect("releases reservations whose owning thread already reached a terminal state", () => {
  const state = { replaced: false, allocations: 0 };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    yield* reservations.prepare(request());
    const releasedId = ThreadId.make("linx:suite:v2:member:reservation-released");
    const keptId = ThreadId.make("linx:suite:v2:member:reservation-kept");
    yield* sql`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES ('reservation-expert', 'reservation-expert', 1, '{}', ${"c".repeat(64)}, ${stamp}),
        ('reservation-expert-released', 'reservation-expert', 2, '{}', ${"d".repeat(64)}, ${stamp}),
        ('reservation-expert-kept', 'reservation-expert', 3, '{}', ${"e".repeat(64)}, ${stamp})
    `;
    for (const [id, snapshotId] of [
      [threadId, "reservation-expert"],
      [releasedId, "reservation-expert-released"],
      [keptId, "reservation-expert-kept"],
    ] as const) {
      yield* sql`
        INSERT INTO thread_expert_bindings
          (t3_thread_id, snapshot_id, t3_project_id, suite_snapshot_id, member_key, created_at)
        VALUES (${id}, ${snapshotId}, ${projectId}, 'reservation-snapshot',
          ${memberKey}, ${stamp})
      `;
    }
    for (const [id, generation] of [
      [releasedId, 2],
      [keptId, 3],
    ] as const) {
      yield* sql`
        INSERT INTO suite_scratch_directory_reservations
          (environment_id, project_id, suite_context_id, actor, member_key, kind,
           thread_id, command_id, request_hash, state, folder, created_at, updated_at, prepared_at)
        VALUES (${environmentId}, ${projectId}, ${suiteContextId}, ${actor}, ${memberKey},
          'foreground', ${id}, ${CommandId.make(`command-${generation}`)}, ${"b".repeat(64)},
          'ready', ${`/managed/suite-scratch/${id}`}, ${stamp}, ${stamp}, ${stamp})
      `;
      yield* sql`
        INSERT INTO suite_frontstage_slots
          (suite_context_id, environment_id, actor, member_key, generation, thread_id,
           can_read_project_files, launch_model_json, released_at)
        VALUES (${suiteContextId}, ${environmentId}, ${actor}, ${memberKey}, ${generation},
          ${id}, 0, '{}', ${generation === 2 ? stamp : null})
      `;
    }

    yield* reservations.releaseTerminal();

    const rows = yield* sql<{ thread_id: string; state: string }>`
      SELECT thread_id, state FROM suite_scratch_directory_reservations
      ORDER BY thread_id
    `;
    assert.deepEqual(
      rows.map(({ state }) => state),
      ["ready", "ready", "released"],
    );
  }).pipe(Effect.provide(services(state)));
});

it.effect("reclaims a released directory only when no slot or delegation is active", () => {
  const state = { replaced: false, allocations: 0, reclaimed: 0 };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    yield* reservations.prepare(request());
    yield* reservations.release(threadId);
    yield* sql`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES ('reclaim-expert', 'reclaim-expert', 1, '{}', ${"f".repeat(64)}, ${stamp})
    `;
    yield* sql`
      INSERT INTO thread_expert_bindings
        (t3_thread_id, snapshot_id, t3_project_id, suite_snapshot_id, member_key, created_at)
      VALUES (${threadId}, 'reclaim-expert', ${projectId}, 'reservation-snapshot',
        ${memberKey}, ${stamp})
    `;
    yield* sql`
      INSERT INTO suite_frontstage_slots
        (suite_context_id, environment_id, actor, member_key, generation, thread_id,
         can_read_project_files, launch_model_json, released_at)
      VALUES (${suiteContextId}, ${environmentId}, ${actor}, ${memberKey}, 1, ${threadId},
        0, '{}', NULL)
    `;
    yield* reservations.reclaimReleased();
    assert.equal(state.reclaimed, 0);
    yield* sql`
      UPDATE suite_frontstage_slots SET released_at = ${stamp} WHERE thread_id = ${threadId}
    `;
    yield* reservations.reclaimReleased();
    assert.equal(state.reclaimed, 1);
    const [row] = yield* sql<{
      state: string;
      reclaim_state: string;
      reclaimed_at: string | null;
    }>`SELECT state, reclaim_state, reclaimed_at
      FROM suite_scratch_directory_reservations WHERE thread_id = ${threadId}`;
    assert.equal(row?.state, "released");
    assert.equal(row?.reclaim_state, "reclaimed");
    assert.isString(row?.reclaimed_at);
    const resumed = yield* Effect.flip(reservations.prepare(request()));
    assert.equal(resumed.code, "launch_failed");
  }).pipe(Effect.provide(services(state)));
});

it.effect("resumes an interrupted reclaim and quarantines an unverifiable directory", () => {
  const state = {
    replaced: false,
    allocations: 0,
    reclaimed: 0,
    reclaimOutcome: "unverified" as const,
  };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    yield* reservations.prepare(request());
    yield* sql`
      UPDATE suite_scratch_directory_reservations
      SET state = 'released', released_at = ${stamp}, reclaim_state = 'reclaiming',
        reclaim_started_at = ${stamp}
      WHERE thread_id = ${threadId}
    `;
    yield* reservations.reclaimReleased();
    assert.equal(state.reclaimed, 1);
    const [row] = yield* sql<{
      state: string;
      reclaim_state: string;
      quarantine_reason: string | null;
    }>`SELECT state, reclaim_state, quarantine_reason
      FROM suite_scratch_directory_reservations WHERE thread_id = ${threadId}`;
    assert.equal(row?.state, "quarantined");
    assert.equal(row?.reclaim_state, "unverified");
    assert.equal(row?.quarantine_reason, "reclaim_directory_unverified");
  }).pipe(Effect.provide(services(state)));
});

it.effect("persists task permission in the request hash and verifies it on replay", () => {
  const state = { replaced: false, allocations: 0 };
  const permissionJson = encodeTaskPermission({
    ...NO_WRITE_TASK_PERMISSION,
    read: true,
    scratchWrite: true,
  });
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    yield* reservations.prepare(request({ taskPermissionJson: permissionJson }));
    const [row] = yield* sql<{
      task_permission_json: string | null;
      request_hash: string;
    }>`SELECT task_permission_json, request_hash FROM suite_scratch_directory_reservations
       WHERE thread_id = ${threadId}`;
    assert.equal(row?.task_permission_json, permissionJson);
    assert.equal(
      row?.request_hash,
      NodeCrypto.createHash("sha256")
        .update(canonicalExpertV2Json(request({ taskPermissionJson: permissionJson })))
        .digest("hex"),
    );
    const replayed = yield* reservations.assertReady({
      threadId,
      folder,
      taskPermissionJson: permissionJson,
    });
    assert.equal(replayed.folder, folder);
    const mismatched = yield* Effect.flip(
      reservations.assertReady({
        threadId,
        folder,
        taskPermissionJson: encodeTaskPermission(NO_WRITE_TASK_PERMISSION),
      }),
    );
    assert.equal(mismatched.code, "launch_failed");
    const conflict = yield* Effect.flip(
      reservations.prepare(
        request({
          taskPermissionJson: encodeTaskPermission(NO_WRITE_TASK_PERMISSION),
        }),
      ),
    );
    assert.equal(conflict.code, "launch_failed");
    assert.equal(state.allocations, 1);
  }).pipe(Effect.provide(services(state)));
});

it.effect("fails closed on malformed task permission JSON", () => {
  const state = { replaced: false, allocations: 0 };
  return Effect.gen(function* () {
    const reservations = yield* SuiteScratchReservations;
    const sql = yield* LinxSqlite.LinxSqlClient;
    const invalid = yield* Effect.flip(
      reservations.prepare(request({ taskPermissionJson: "{not-json" })),
    );
    assert.equal(invalid.code, "launch_failed");
    const rows = yield* sql`SELECT * FROM suite_scratch_directory_reservations`;
    assert.deepEqual(rows, []);
    assert.equal(state.allocations, 0);
  }).pipe(Effect.provide(services(state)));
});
