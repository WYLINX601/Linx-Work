import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE skill_assembly_locks (
      assembly_hash TEXT NOT NULL PRIMARY KEY,
      assembly_json TEXT NOT NULL
    )
  `;

  yield* sql`
    ALTER TABLE expert_revisions
    ADD COLUMN assembly_hash TEXT REFERENCES skill_assembly_locks(assembly_hash)
  `;
});
