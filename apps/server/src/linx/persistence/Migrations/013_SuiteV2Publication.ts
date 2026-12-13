import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_v2_revisions (
      suite_id TEXT NOT NULL REFERENCES suite_definitions(suite_id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      configuration_json TEXT NOT NULL,
      configuration_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (suite_id, revision)
    )
  `;
  yield* sql`
    CREATE TABLE suite_v2_seat_identities (
      suite_id TEXT NOT NULL REFERENCES suite_definitions(suite_id),
      member_key TEXT NOT NULL,
      expert_id TEXT NOT NULL,
      role_type TEXT NOT NULL CHECK (role_type IN ('coordinator', 'specialist')),
      PRIMARY KEY (suite_id, member_key)
    )
  `;
  yield* sql`
    CREATE TABLE suite_publish_receipts (
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      suite_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      PRIMARY KEY (environment_id, actor, client_request_id),
      FOREIGN KEY (suite_id, revision) REFERENCES suite_v2_revisions(suite_id, revision)
    )
  `;
});
