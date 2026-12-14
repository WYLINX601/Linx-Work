import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const columnNames = (rows: ReadonlyArray<{ readonly name: string }>) =>
  new Set(rows.map((column) => column.name));

/**
 * Separates threads created under the native-command policy from pre-upgrade bindings that were
 * limited to the read-only Toolkit. A legacy binding is never unlocked by its stored runtime mode;
 * only a verified user command writes `native_execution_unlocked_at`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = columnNames(
    yield* sql<{ readonly name: string }>`
      PRAGMA table_info(thread_expert_bindings)
    `,
  );
  if (!columns.has("command_policy_version")) {
    yield* sql`
      ALTER TABLE thread_expert_bindings
      ADD COLUMN command_policy_version INTEGER NOT NULL DEFAULT 1
    `;
  }
  if (!columns.has("native_execution_unlocked_at")) {
    yield* sql`
      ALTER TABLE thread_expert_bindings
      ADD COLUMN native_execution_unlocked_at TEXT
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_thread_expert_bindings_native_unlock
    ON thread_expert_bindings(native_execution_unlocked_at)
  `;
});
