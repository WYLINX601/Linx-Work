import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_contexts (
      suite_context_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      owner_actor TEXT NOT NULL,
      suite_snapshot_id TEXT NOT NULL REFERENCES suite_snapshots(suite_snapshot_id),
      scope_json TEXT NOT NULL,
      launch_model_json TEXT,
      context_revision INTEGER NOT NULL DEFAULT 1 CHECK (context_revision >= 1),
      closed_at TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE suite_context_open_receipts (
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      PRIMARY KEY (environment_id, actor, client_request_id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_context_references (
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      selector_key TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      version_policy TEXT NOT NULL CHECK (version_policy IN ('pinAtOpen', 'follow')),
      required_for_json TEXT NOT NULL,
      resource_path TEXT,
      sha256 TEXT,
      available INTEGER NOT NULL CHECK (available IN (0, 1)),
      PRIMARY KEY (suite_context_id, selector_key)
    )
  `;
});
