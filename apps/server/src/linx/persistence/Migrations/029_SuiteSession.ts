import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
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
  yield* sql`
    CREATE TABLE suite_member_open_receipts (
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      member_key TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      thread_id TEXT NOT NULL REFERENCES suite_frontstage_slots(thread_id),
      PRIMARY KEY (environment_id, actor, client_request_id)
    )
  `;
  yield* sql`
    CREATE INDEX suite_member_open_receipts_slot
    ON suite_member_open_receipts (environment_id, suite_context_id, actor, member_key, generation)
  `;
});
