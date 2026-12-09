import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration001 from "./Migrations/001_Initial.ts";
import Migration002 from "./Migrations/002_ExpertDefinitionsSkills.ts";
import { LinxSqlClient, layer as linxSqliteLayer } from "./LinxSqlite.ts";
import { runLinxMigrations } from "./Migrations.ts";

it.effect("creates only Linx tables under the Linx migration ledger", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const sql = yield* LinxSqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `;
    const names = tables.map((row) => row.name);
    assert.include(names, "linx_migrations");
    assert.include(names, "expert_snapshots");
    assert.include(names, "expert_definitions");
    assert.include(names, "expert_revisions");
    assert.include(names, "skill_packages");
    assert.include(names, "skill_package_revisions");
    assert.include(names, "skill_package_sources");
    assert.include(names, "skill_assembly_locks");
    assert.include(names, "run_skill_assemblies");
    assert.include(names, "mcp_connections");
    assert.include(names, "mcp_connection_revisions");
    assert.include(names, "suite_definitions");
    assert.include(names, "suite_revisions");
    assert.include(names, "suite_snapshots");
    assert.include(names, "suite_delegations");
    assert.include(names, "thread_expert_bindings");
    assert.include(names, "linx_outbox");
    assert.notInclude(names, "orchestration_events");
    assert.notInclude(names, "effect_sql_migrations");
    assert.notInclude(names, "orchestration_v2_threads");
    // Icon metadata is definition-level on both entities.
    yield* sql`SELECT icon_json FROM expert_definitions`;
    yield* sql`SELECT icon_json FROM suite_definitions`;
  }).pipe(Effect.provide(layer));
});

it.effect("records the Linx schema version once", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    yield* runLinxMigrations;
    const sql = yield* LinxSqlClient;
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM linx_migrations
    `;
    assert.equal(rows[0]?.count, 9);
  }).pipe(Effect.provide(layer));
});

it.effect("preserves a legacy skill revision during the sources migration", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const client = yield* LinxSqlClient;
    yield* Effect.provideService(
      Migrator.make({})({
        loader: Migrator.fromRecord({
          "001_Initial": Migration001,
          "002_ExpertDefinitionsSkills": Migration002,
        }),
        table: "linx_migrations",
      }),
      SqlClient.SqlClient,
      client,
    );
    const legacyManifest =
      '{"name":"Legacy","version":"1","entry":"entry.md","license":"","files":[]}';
    const legacyHash = "a".repeat(64);
    yield* client`
      INSERT INTO skill_packages (package_id, name, current_revision, created_at, updated_at)
      VALUES ('skill_legacy', 'Legacy', 1, '2026-11-01', '2026-11-01')
    `;
    yield* client`
      INSERT INTO skill_package_revisions
        (package_id, revision, content_hash, manifest_json, dependencies_json, file_count, total_bytes, source, created_at)
      VALUES ('skill_legacy', 1, ${legacyHash}, ${legacyManifest}, '[]', 0, 0, 'directory', '2026-11-01')
    `;
    yield* runLinxMigrations;
    assert.deepEqual(
      yield* client`SELECT content_hash, manifest_json, schema_version FROM skill_package_revisions`,
      [{ content_hash: legacyHash, manifest_json: legacyManifest, schema_version: 1 }],
    );
    assert.deepEqual(yield* client`SELECT source_id FROM skill_package_sources`, []);
  }).pipe(Effect.provide(layer));
});

it.effect("backfills every existing P1 snapshot as a readable definition revision", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const client = yield* LinxSqlClient;
    const runFirstOnly = Migrator.make({});
    yield* Effect.provideService(
      runFirstOnly({
        loader: Migrator.fromRecord({ "001_Initial": Migration001 }),
        table: "linx_migrations",
      }),
      SqlClient.SqlClient,
      client,
    );
    const contentHash = "a".repeat(64);
    yield* client`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES
        ('snap-legacy', 'expert-legacy', 3, '{"persona":"Legacy."}',
         ${contentHash}, '2026-11-01T00:00:00.000Z')
    `;

    yield* runLinxMigrations;

    const definitions = yield* client<{
      readonly expert_id: string;
      readonly current_revision: number;
      readonly title: string;
    }>`SELECT expert_id, current_revision, title FROM expert_definitions`;
    assert.deepEqual(definitions, [
      { expert_id: "expert-legacy", current_revision: 3, title: "expert-legacy" },
    ]);
    const revisions = yield* client<{
      readonly revision: number;
      readonly snapshot_id: string;
      readonly assembly_hash: string | null;
    }>`SELECT revision, snapshot_id, assembly_hash FROM expert_revisions`;
    assert.deepEqual(revisions, [{ revision: 3, snapshot_id: "snap-legacy", assembly_hash: null }]);
  }).pipe(Effect.provide(layer));
});
