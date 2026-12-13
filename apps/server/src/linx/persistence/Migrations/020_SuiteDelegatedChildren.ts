import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_v2_delegations (
      environment_id TEXT NOT NULL,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      actor TEXT NOT NULL,
      member_key TEXT NOT NULL,
      parent_thread_id TEXT NOT NULL REFERENCES thread_expert_bindings(t3_thread_id),
      parent_run_id TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      command_id TEXT NOT NULL UNIQUE,
      child_thread_id TEXT NOT NULL UNIQUE REFERENCES thread_expert_bindings(t3_thread_id),
      task_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model_json TEXT NOT NULL,
      handoff_targets_json TEXT NOT NULL,
      handoff_receipts_json TEXT NOT NULL,
      can_read_project_files INTEGER NOT NULL CHECK (can_read_project_files IN (0,1)),
      state TEXT NOT NULL CHECK (state IN ('pending','accepted','released','failed')),
      handoff TEXT CHECK (handoff IN ('accepted','returned','needs-deliverable')),
      handoff_evidence_json TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, parent_thread_id, client_request_id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_v2_delegated_refs (
      child_thread_id TEXT NOT NULL REFERENCES suite_v2_delegations(child_thread_id),
      suite_context_id TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      version TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      resource_path TEXT NOT NULL,
      PRIMARY KEY (child_thread_id, ref_id),
      FOREIGN KEY (suite_context_id, ref_id) REFERENCES suite_context_references(suite_context_id, selector_key)
    )
  `;
  yield* sql`CREATE INDEX suite_v2_delegations_quota ON suite_v2_delegations (suite_context_id, state)`;
  yield* sql`CREATE TABLE suite_run_receipts_new (
    environment_id TEXT NOT NULL, run_id TEXT NOT NULL,
    thread_id TEXT NOT NULL REFERENCES thread_expert_bindings(t3_thread_id),
    model_selection_json TEXT NOT NULL, provider_version TEXT NOT NULL,
    PRIMARY KEY (environment_id, run_id)
  )`;
  yield* sql`INSERT INTO suite_run_receipts_new SELECT * FROM suite_v2_run_receipts`;
  yield* sql`CREATE TEMP TABLE suite_reference_reads_saved AS SELECT * FROM suite_v2_reference_reads`;
  yield* sql`DROP TABLE suite_v2_reference_reads`;
  yield* sql`DROP TABLE suite_v2_run_receipts`;
  yield* sql`ALTER TABLE suite_run_receipts_new RENAME TO suite_v2_run_receipts`;
  yield* sql`CREATE TABLE suite_v2_reference_reads (
    environment_id TEXT NOT NULL, run_id TEXT NOT NULL, suite_context_id TEXT NOT NULL,
    ref_id TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL,
    resource_path TEXT NOT NULL, read_at TEXT NOT NULL,
    PRIMARY KEY (environment_id, run_id, ref_id),
    FOREIGN KEY (environment_id, run_id) REFERENCES suite_v2_run_receipts(environment_id, run_id),
    FOREIGN KEY (suite_context_id, ref_id) REFERENCES suite_context_references(suite_context_id, selector_key)
  )`;
  yield* sql`INSERT INTO suite_v2_reference_reads SELECT * FROM suite_reference_reads_saved`;
  yield* sql`DROP TABLE suite_reference_reads_saved`;
});
