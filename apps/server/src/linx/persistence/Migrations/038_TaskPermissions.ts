import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN task_permission_json TEXT`;
  yield* sql`ALTER TABLE suite_frontstage_slots ADD COLUMN task_permission_json TEXT`;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN task_permission_json TEXT`;
  yield* sql`ALTER TABLE thread_expert_bindings ADD COLUMN task_permission_json TEXT`;
  yield* sql`ALTER TABLE suite_scratch_directory_reservations ADD COLUMN task_permission_json TEXT`;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN updated_at TEXT`;
  yield* sql`UPDATE suite_v2_delegations SET updated_at = created_at`;
});
