import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_frontstage_slots (
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      member_key TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      thread_id TEXT NOT NULL UNIQUE REFERENCES thread_expert_bindings(t3_thread_id),
      instance_id TEXT,
      can_read_project_files INTEGER NOT NULL CHECK (can_read_project_files IN (0, 1)),
      launch_model_json TEXT NOT NULL,
      initial_message_key TEXT,
      initial_message_text TEXT,
      released_at TEXT,
      PRIMARY KEY (environment_id, suite_context_id, actor, member_key, generation)
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX suite_frontstage_active_slot
    ON suite_frontstage_slots (environment_id, suite_context_id, actor, member_key)
    WHERE released_at IS NULL
  `;
  yield* sql`
    CREATE TABLE suite_v2_run_receipts (
      environment_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      thread_id TEXT NOT NULL REFERENCES suite_frontstage_slots(thread_id),
      model_selection_json TEXT NOT NULL,
      provider_version TEXT NOT NULL,
      PRIMARY KEY (environment_id, run_id)
    )
  `;
});
