import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Icon metadata stays out of snapshots so every existing content hash keeps verifying.
  yield* sql`ALTER TABLE expert_definitions ADD COLUMN icon_json TEXT`;
  yield* sql`ALTER TABLE suite_definitions ADD COLUMN icon_json TEXT`;
});
