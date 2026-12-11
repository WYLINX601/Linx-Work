import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_contexts ADD COLUMN drained_at TEXT`;
  yield* sql`
    CREATE TABLE suite_resource_gc_marks (
      resource_path TEXT PRIMARY KEY,
      seen_at TEXT NOT NULL
    )
  `;
});
