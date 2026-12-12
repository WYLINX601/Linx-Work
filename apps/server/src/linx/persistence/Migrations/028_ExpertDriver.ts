import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE standalone_expert_engines (
    thread_id TEXT PRIMARY KEY REFERENCES thread_expert_bindings(t3_thread_id),
    instance_id TEXT NOT NULL, driver_kind TEXT NOT NULL
  )`;
  // A current registry entry cannot attest the historical driver of an existing run.
  yield* sql`ALTER TABLE suite_frontstage_slots ADD COLUMN driver_kind TEXT`;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN driver_kind TEXT`;
  yield* sql`ALTER TABLE suite_v2_run_receipts ADD COLUMN driver_kind TEXT`;
});
