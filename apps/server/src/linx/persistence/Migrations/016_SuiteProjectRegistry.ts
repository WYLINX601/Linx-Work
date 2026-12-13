import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_project_registry (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      configuration_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id)
    )
  `;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN scope_root TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN workspace_root TEXT`;
  yield* sql`ALTER TABLE thread_expert_bindings ADD COLUMN suite_context_id TEXT REFERENCES suite_contexts(suite_context_id)`;
  yield* sql`
    UPDATE thread_expert_bindings
    SET suite_context_id = (
      SELECT suite_context_id FROM suite_frontstage_slots
      WHERE thread_id = thread_expert_bindings.t3_thread_id
    )
    WHERE EXISTS (
      SELECT 1 FROM suite_frontstage_slots
      WHERE thread_id = thread_expert_bindings.t3_thread_id
    )
  `;
});
