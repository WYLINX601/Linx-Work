import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE suite_contexts ADD COLUMN context_worktree_path TEXT`;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN context_branch TEXT`;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN context_head_sha TEXT`;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN write_lease_thread_id TEXT`;
  yield* sql`
    ALTER TABLE suite_contexts
    ADD COLUMN main_workspace_dirty INTEGER NOT NULL DEFAULT 0 CHECK (main_workspace_dirty IN (0, 1))
  `;

  yield* sql`
    ALTER TABLE suite_v2_delegations
    ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'read-only' CHECK (workspace_mode IN ('read-only', 'serial', 'parallel'))
  `;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN base_commit_sha TEXT`;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN result_commit_sha TEXT`;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN changed_files_json TEXT`;
  yield* sql`
    ALTER TABLE suite_v2_delegations
    ADD COLUMN merge_status TEXT NOT NULL DEFAULT 'none' CHECK (merge_status IN ('none', 'pending', 'merged', 'conflict', 'discarded'))
  `;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN worktree_path TEXT`;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN worktree_branch TEXT`;
});
