import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_provider_input_evidence ADD COLUMN single_branch_sha256 TEXT`;
  yield* sql`ALTER TABLE suite_provider_input_evidence ADD COLUMN single_user_text_sha256 TEXT`;
  yield* sql`
    CREATE TABLE suite_isolated_replays (
      thread_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL, source_thread_id TEXT NOT NULL, source_run_id TEXT NOT NULL,
      suite_context_id TEXT NOT NULL, member_key TEXT NOT NULL, actor TEXT NOT NULL,
      model_json TEXT NOT NULL, provider_version TEXT NOT NULL,
      source_session_path TEXT NOT NULL, execution_run_id TEXT, input_sha256 TEXT NOT NULL, user_text_sha256 TEXT NOT NULL,
      FOREIGN KEY (environment_id, source_run_id) REFERENCES suite_v2_run_receipts(environment_id, run_id)
    )
  `;
});
