import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_provider_input_evidence (
      environment_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      provider_turn_id TEXT NOT NULL,
      invocation_ordinal INTEGER NOT NULL CHECK (invocation_ordinal > 0),
      native_session_id TEXT NOT NULL,
      cutoff_entry_id TEXT,
      ancestor_entry_ids_json TEXT NOT NULL,
      input_sha256 TEXT NOT NULL CHECK (length(input_sha256) = 64),
      conflicted INTEGER NOT NULL DEFAULT 0 CHECK (conflicted IN (0, 1)),
      PRIMARY KEY (environment_id, run_id, provider_turn_id, invocation_ordinal),
      FOREIGN KEY (environment_id, run_id)
        REFERENCES suite_v2_run_receipts(environment_id, run_id)
    )
  `;
});
