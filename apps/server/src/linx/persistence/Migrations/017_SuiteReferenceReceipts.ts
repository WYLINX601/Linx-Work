import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_v2_reference_reads (
      environment_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      suite_context_id TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      version TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      resource_path TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, run_id, ref_id),
      FOREIGN KEY (environment_id, run_id)
        REFERENCES suite_v2_run_receipts(environment_id, run_id),
      FOREIGN KEY (suite_context_id, ref_id)
        REFERENCES suite_context_references(suite_context_id, selector_key)
    )
  `;
});
