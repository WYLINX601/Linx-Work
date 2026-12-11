import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_drafts (
      draft_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      suite_context_id TEXT NOT NULL REFERENCES suite_contexts(suite_context_id),
      suite_snapshot_id TEXT NOT NULL REFERENCES suite_snapshots(suite_snapshot_id),
      project_id TEXT NOT NULL,
      producer_actor TEXT NOT NULL,
      producer_member_key TEXT NOT NULL,
      producer_expert_id TEXT NOT NULL,
      producer_thread_id TEXT NOT NULL REFERENCES thread_expert_bindings(t3_thread_id),
      producer_run_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      title TEXT NOT NULL,
      resource_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 262144),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('inline', 'worktree')),
      source_relative_path TEXT,
      created_at TEXT NOT NULL,
      CHECK ((source_kind = 'worktree') = (source_relative_path IS NOT NULL)),
      UNIQUE (environment_id, suite_context_id, producer_actor, producer_thread_id, request_id)
    )
  `;
});
