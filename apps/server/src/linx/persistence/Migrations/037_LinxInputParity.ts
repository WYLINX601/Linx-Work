import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_frontstage_slots ADD COLUMN initial_message_input_json TEXT`;
  yield* sql`ALTER TABLE suite_isolated_replays ADD COLUMN message_input_sha256 TEXT`;
  yield* sql`ALTER TABLE suite_provider_input_evidence ADD COLUMN message_attachments_sha256 TEXT`;
});
