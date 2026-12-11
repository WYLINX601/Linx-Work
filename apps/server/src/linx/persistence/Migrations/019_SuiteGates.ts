import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_gate_receipts (
      receipt_id TEXT PRIMARY KEY,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      suite_snapshot_id TEXT NOT NULL,
      gate_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('publish', 'handoff')),
      producer_member_key TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      target_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision = 'pass'),
      previous_receipt_id TEXT REFERENCES suite_gate_receipts(receipt_id),
      issuer_actor TEXT NOT NULL,
      issuer_member_key TEXT NOT NULL,
      issuer_expert_id TEXT NOT NULL,
      issuer_thread_id TEXT NOT NULL,
      issuer_run_id TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      revoked_at TEXT,
      revoked_by_thread_id TEXT,
      revoked_by_run_id TEXT,
      UNIQUE (suite_context_id, issuer_actor, issuer_thread_id, client_request_id)
    )
  `;
});
