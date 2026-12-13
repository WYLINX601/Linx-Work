import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [existing] = yield* sql<{ online: number }>`
    SELECT COUNT(*) AS online FROM sqlite_master
    WHERE type = 'table' AND name = 'suite_scratch_directory_reservations'
  `;
  if (existing?.online === 0) {
    yield* sql`
      CREATE TABLE suite_scratch_directory_reservations (
        environment_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
        actor TEXT NOT NULL,
        member_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('foreground', 'delegated')),
        parent_thread_id TEXT,
        parent_run_id TEXT,
        thread_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('reserved', 'ready', 'released', 'quarantined')),
        folder TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        prepared_at TEXT,
        released_at TEXT,
        quarantine_reason TEXT,
        PRIMARY KEY (environment_id, thread_id),
        UNIQUE (environment_id, command_id),
        CHECK (
          (kind = 'foreground' AND parent_thread_id IS NULL AND parent_run_id IS NULL) OR
          (kind = 'delegated' AND parent_thread_id IS NOT NULL AND parent_run_id IS NOT NULL)
        ),
        CHECK (
          (state = 'ready' AND folder IS NOT NULL AND prepared_at IS NOT NULL) OR
          (state <> 'ready' AND (folder IS NULL OR state IN ('released', 'quarantined')))
        )
      )
    `;
    yield* sql`
      CREATE INDEX suite_scratch_directory_reservations_context
      ON suite_scratch_directory_reservations (environment_id, suite_context_id, actor, state)
    `;
  }
  const columns = yield* sql<{ name: string }>`
    PRAGMA table_info(suite_scratch_directory_reservations)
  `;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("reclaim_state")) {
    yield* sql`
      ALTER TABLE suite_scratch_directory_reservations
      ADD COLUMN reclaim_state TEXT CHECK (reclaim_state IN ('reclaiming', 'reclaimed', 'unverified'))
    `;
  }
  if (!names.has("reclaim_started_at")) {
    yield* sql`
      ALTER TABLE suite_scratch_directory_reservations
      ADD COLUMN reclaim_started_at TEXT
    `;
  }
  if (!names.has("reclaimed_at")) {
    yield* sql`
      ALTER TABLE suite_scratch_directory_reservations
      ADD COLUMN reclaimed_at TEXT
    `;
  }
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS suite_scratch_directory_reclaim_active
    ON suite_scratch_directory_reservations (environment_id, thread_id)
    WHERE reclaim_state = 'reclaiming'
  `;
});
