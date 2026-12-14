import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodePreferredModel = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ instanceId: Schema.String, model: Schema.String })),
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(expert_definitions)
  `;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("metadata_revision")) {
    yield* sql`
      ALTER TABLE expert_definitions
      ADD COLUMN metadata_revision INTEGER NOT NULL DEFAULT 1 CHECK (metadata_revision >= 1)
    `;
  }
  if (!names.has("preferred_model_json")) {
    yield* sql`ALTER TABLE expert_definitions ADD COLUMN preferred_model_json TEXT`;
  }
  const receiptColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(expert_publish_receipts)
  `;
  const receiptNames = new Set(receiptColumns.map((column) => column.name));
  if (!receiptNames.has("metadata_revision")) {
    yield* sql`ALTER TABLE expert_publish_receipts ADD COLUMN metadata_revision INTEGER`;
  }
  if (!receiptNames.has("preferred_model_json")) {
    yield* sql`ALTER TABLE expert_publish_receipts ADD COLUMN preferred_model_json TEXT`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS expert_metadata_receipts (
      environment_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      expert_id TEXT NOT NULL REFERENCES expert_definitions(expert_id),
      request_hash TEXT NOT NULL,
      resulting_metadata_revision INTEGER NOT NULL CHECK (resulting_metadata_revision >= 1),
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, actor, client_request_id)
    )
  `;

  // Early v2 snapshots held preferredModel inside the 11-field configuration.
  // Keep the original snapshot bytes untouched and copy the last preference to Definition metadata.
  const rows = yield* sql<{ readonly expert_id: string; readonly content_json: string }>`
    SELECT definition.expert_id, snapshot.content_json
    FROM expert_definitions AS definition
    INNER JOIN expert_revisions AS revision
      ON revision.expert_id = definition.expert_id
      AND revision.revision = definition.current_revision
    INNER JOIN expert_snapshots AS snapshot ON snapshot.snapshot_id = revision.snapshot_id
    WHERE definition.preferred_model_json IS NULL
      AND snapshot.schema_version = 2
      AND json_valid(snapshot.content_json)
      AND json_type(snapshot.content_json, '$[0].preferredModel') IN ('object', 'null')
    ORDER BY definition.expert_id
  `;
  for (const row of rows) {
    const content = decodeSnapshot(row.content_json);
    if (!Array.isArray(content) || typeof content[0] !== "object" || content[0] === null) continue;
    const preferred = (content[0] as { readonly preferredModel?: unknown }).preferredModel;
    if (preferred === null) {
      yield* sql`
        UPDATE expert_definitions SET preferred_model_json = 'null'
        WHERE expert_id = ${row.expert_id} AND preferred_model_json IS NULL
      `;
      continue;
    }
    if (
      typeof preferred !== "object" ||
      !("instanceId" in preferred) ||
      !("model" in preferred) ||
      typeof preferred.instanceId !== "string" ||
      typeof preferred.model !== "string"
    ) {
      continue;
    }
    yield* sql`
      UPDATE expert_definitions
      SET preferred_model_json = ${encodePreferredModel({
        instanceId: preferred.instanceId,
        model: preferred.model,
      })}
      WHERE expert_id = ${row.expert_id} AND preferred_model_json IS NULL
    `;
  }
});
