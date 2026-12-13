import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE linx_outbox ADD COLUMN launch_model_json TEXT`;
  yield* sql`
    CREATE TABLE expert_run_identities (
      environment_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES run_skill_assemblies(t3_run_id),
      model_selection_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, run_id)
    )
  `;
});
