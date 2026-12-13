import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_frontstage_slots ADD COLUMN closing_command_id TEXT`;
  yield* sql`ALTER TABLE suite_frontstage_slots ADD COLUMN restoring_command_id TEXT`;
  yield* sql`
    ALTER TABLE suite_v2_delegations ADD COLUMN native_submission_started INTEGER
      CHECK (native_submission_started IN (0, 1))
  `;
  yield* sql`ALTER TABLE suite_v2_delegations ADD COLUMN recovery_diagnostic TEXT`;
  yield* sql`ALTER TABLE suite_v2_run_receipts ADD COLUMN continuation_of_run_id TEXT`;
});
