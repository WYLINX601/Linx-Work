import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const columnNames = (rows: ReadonlyArray<{ readonly name: string }>) =>
  new Set(rows.map((column) => column.name));

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS suite_v2_workflow_assemblies (
      suite_id TEXT NOT NULL REFERENCES suite_definitions(suite_id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      workflow_id TEXT NOT NULL,
      skill_ref_json TEXT NOT NULL,
      assembly_hash TEXT NOT NULL REFERENCES skill_assembly_locks(assembly_hash),
      created_at TEXT NOT NULL,
      PRIMARY KEY (suite_id, revision, workflow_id),
      FOREIGN KEY (suite_id, revision) REFERENCES suite_v2_revisions(suite_id, revision)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_suite_v2_workflow_assemblies_hash
    ON suite_v2_workflow_assemblies(assembly_hash)
  `;
  const bindingColumns = columnNames(
    yield* sql<{ readonly name: string }>`
    PRAGMA table_info(thread_expert_bindings)
  `,
  );
  if (!bindingColumns.has("workflow_id")) {
    yield* sql`ALTER TABLE thread_expert_bindings ADD COLUMN workflow_id TEXT`;
  }
  if (!bindingColumns.has("workflow_skill_ref_json")) {
    yield* sql`ALTER TABLE thread_expert_bindings ADD COLUMN workflow_skill_ref_json TEXT`;
  }
  if (!bindingColumns.has("workflow_assembly_hash")) {
    yield* sql`
      ALTER TABLE thread_expert_bindings ADD COLUMN workflow_assembly_hash TEXT
        REFERENCES skill_assembly_locks(assembly_hash)
    `;
  }
  const receiptColumns = columnNames(
    yield* sql<{ readonly name: string }>`
    PRAGMA table_info(suite_v2_run_receipts)
  `,
  );
  if (!receiptColumns.has("workflow_id")) {
    yield* sql`ALTER TABLE suite_v2_run_receipts ADD COLUMN workflow_id TEXT`;
  }
  if (!receiptColumns.has("workflow_assembly_hash")) {
    yield* sql`ALTER TABLE suite_v2_run_receipts ADD COLUMN workflow_assembly_hash TEXT`;
  }
  const slotColumns = columnNames(
    yield* sql<{ readonly name: string }>`
    PRAGMA table_info(suite_frontstage_slots)
  `,
  );
  if (!slotColumns.has("workflow_id")) {
    yield* sql`ALTER TABLE suite_frontstage_slots ADD COLUMN workflow_id TEXT`;
  }
});
