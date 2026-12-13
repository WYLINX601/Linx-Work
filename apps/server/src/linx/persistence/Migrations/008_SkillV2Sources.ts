import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE skill_package_revisions
    ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version IN (1, 2))
  `;

  yield* sql`
    CREATE TABLE skill_package_sources (
      source_id INTEGER PRIMARY KEY,
      package_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      locator_hash TEXT NOT NULL,
      source_version TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      FOREIGN KEY (package_id, revision) REFERENCES skill_package_revisions(package_id, revision)
    )
  `;

  yield* sql`
    CREATE INDEX idx_skill_package_sources_revision
    ON skill_package_sources(package_id, revision)
  `;
});
