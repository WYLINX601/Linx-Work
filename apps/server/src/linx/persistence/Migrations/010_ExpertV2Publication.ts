import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE expert_snapshots
    ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version IN (1, 2))
  `;

  yield* sql`
    CREATE TABLE expert_publish_receipts (
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      expert_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      icon_json TEXT,
      PRIMARY KEY (environment_id, actor, client_request_id),
      FOREIGN KEY (expert_id, revision) REFERENCES expert_revisions(expert_id, revision)
    )
  `;
});
