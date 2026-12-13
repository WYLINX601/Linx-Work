import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_decision_confirmations (
      confirmation_id TEXT PRIMARY KEY,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      draft_id TEXT NOT NULL REFERENCES suite_drafts(draft_id),
      sha256 TEXT NOT NULL,
      document_path TEXT NOT NULL,
      fact_scope TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (suite_context_id, actor, client_request_id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_artifact_versions (
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      ref_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      context_revision INTEGER NOT NULL,
      draft_id TEXT NOT NULL REFERENCES suite_drafts(draft_id),
      sha256 TEXT NOT NULL,
      resource_path TEXT NOT NULL,
      producer_member_key TEXT NOT NULL,
      producer_expert_id TEXT NOT NULL,
      producer_thread_id TEXT NOT NULL,
      publisher_actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      gate_receipt_ids_json TEXT NOT NULL,
      readers_json TEXT NOT NULL,
      confirmation_id TEXT REFERENCES suite_decision_confirmations(confirmation_id),
      created_at TEXT NOT NULL,
      PRIMARY KEY (suite_context_id, ref_id, version),
      UNIQUE (suite_context_id, publisher_actor, client_request_id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_authoritative_decisions (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      document_key TEXT NOT NULL,
      fact_scope TEXT NOT NULL,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      ref_id TEXT NOT NULL,
      PRIMARY KEY (environment_id, project_id, document_key, fact_scope)
    )
  `;
});
