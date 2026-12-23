import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE expert_definitions ADD COLUMN deleted_at TEXT`;
  yield* sql`ALTER TABLE suite_definitions ADD COLUMN deleted_at TEXT`;
});
