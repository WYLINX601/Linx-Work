// oxlint-disable-next-line effecttsgo/node-builtin-import -- hash a stored legacy snapshot vector.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ExpertSnapshotService,
  layer as expertSnapshots,
} from "../expert/ExpertSnapshotService.ts";
import Migration001 from "./Migrations/001_Initial.ts";
import Migration002 from "./Migrations/002_ExpertDefinitionsSkills.ts";
import Migration003 from "./Migrations/003_McpConnections.ts";
import Migration004 from "./Migrations/004_McpConnectionAuth.ts";
import Migration005 from "./Migrations/005_Suites.ts";
import Migration006 from "./Migrations/006_SuiteDelegationRecovery.ts";
import Migration007 from "./Migrations/007_IdentityIcons.ts";
import Migration008 from "./Migrations/008_SkillV2Sources.ts";
import Migration009 from "./Migrations/009_ExpertSkillAssemblies.ts";
import Migration016 from "./Migrations/016_SuiteProjectRegistry.ts";
import Migration023 from "./Migrations/023_SuiteProjectIndexRefresh.ts";
import { LinxSqlClient, layer as linxSqliteLayer } from "./LinxSqlite.ts";
import { runLinxMigrations } from "./Migrations.ts";
import { migrationsThrough } from "./Migrations.ts";
import Migration031 from "./Migrations/031_ExpertMetadataRevision.ts";
import Migration032 from "./Migrations/032_SuiteWorkflows.ts";
import {
  ExpertDefinitionService,
  layer as expertDefinitions,
} from "../expert/ExpertDefinitionService.ts";
import { LinxResourceStore } from "./LinxResourceStore.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";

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
    assert.include(names, "expert_publish_receipts");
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
    assert.include(names, "suite_project_index_refreshes");
    assert.include(names, "suite_member_open_receipts");
    assert.include(names, "suite_scratch_directory_reservations");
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
    assert.equal(rows[0]?.count, 38);
  }).pipe(Effect.provide(layer));
});

it.effect("queues an Index refresh for existing published versions", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    yield* sql`CREATE TABLE suite_contexts (suite_context_id TEXT, environment_id TEXT, project_id TEXT)`;
    yield* sql`CREATE TABLE suite_artifact_versions (suite_context_id TEXT, ref_id TEXT, version INTEGER)`;
    yield* sql`
      INSERT INTO suite_contexts VALUES ('context-1', 'environment', 'project'),
        ('context-2', 'environment', 'project'), ('empty', 'environment', 'empty')
    `;
    yield* sql`
      INSERT INTO suite_artifact_versions VALUES ('context-1', 'ref-1', 1),
        ('context-1', 'ref-1', 2), ('context-2', 'ref-2', 1)
    `;
    yield* Effect.provideService(Migration023, SqlClient.SqlClient, sql);
    const rows = yield* sql`SELECT * FROM suite_project_index_refreshes`;
    assert.deepEqual(rows, [
      {
        environment_id: "environment",
        project_id: "project",
        desired_revision: 3,
        applied_revision: 0,
        applied_root: null,
        applied_path: null,
      },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("preserves project Context rows and backfills their native binding identity", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    yield* sql`CREATE TABLE suite_contexts (suite_context_id TEXT PRIMARY KEY)`;
    yield* sql`CREATE TABLE suite_frontstage_slots (thread_id TEXT PRIMARY KEY, suite_context_id TEXT NOT NULL)`;
    yield* sql`CREATE TABLE thread_expert_bindings (t3_thread_id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO suite_contexts VALUES ('old-project-context')`;
    yield* sql`INSERT INTO suite_frontstage_slots VALUES ('old-suite-thread', 'old-project-context')`;
    yield* sql`INSERT INTO thread_expert_bindings VALUES ('old-suite-thread'), ('old-v1-thread')`;
    yield* Effect.provideService(Migration016, SqlClient.SqlClient, sql);
    const contexts =
      yield* sql`SELECT suite_context_id, scope_root, workspace_root FROM suite_contexts`;
    assert.deepEqual(contexts, [
      {
        suite_context_id: "old-project-context",
        scope_root: "",
        workspace_root: null,
      },
    ]);
    const bindings =
      yield* sql`SELECT t3_thread_id, suite_context_id FROM thread_expert_bindings ORDER BY t3_thread_id`;
    assert.deepEqual(bindings, [
      { t3_thread_id: "old-suite-thread", suite_context_id: "old-project-context" },
      { t3_thread_id: "old-v1-thread", suite_context_id: null },
    ]);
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
    const content =
      '{"persona":"Legacy.","references":[],"skillSelection":[],"mcpGrants":[],"connectionRevisions":{}}';
    const contentHash = NodeCrypto.createHash("sha256").update(content).digest("hex");
    yield* client`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES
        ('snap-legacy', 'expert-legacy', 3, ${content},
         ${contentHash}, '2026-11-01T00:00:00.000Z')
    `;

    yield* runLinxMigrations;

    assert.deepEqual(
      yield* client`SELECT snapshot_id, schema_version, content_hash FROM expert_snapshots`,
      [{ snapshot_id: "snap-legacy", schema_version: 1, content_hash: contentHash }],
    );
    assert.deepEqual(yield* client`SELECT client_request_id FROM expert_publish_receipts`, []);

    const stored = yield* Effect.gen(function* () {
      const snapshots = yield* ExpertSnapshotService;
      return yield* snapshots.getById("snap-legacy");
    }).pipe(Effect.provide(expertSnapshots));
    assert.equal(stored?.persona, "Legacy.");
    assert.equal(stored?.contentHash, contentHash);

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

it.effect("keeps the interim Skill assembly and snapshot readable after migration 010", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    yield* Effect.provideService(
      Migrator.make({})({
        loader: Migrator.fromRecord({
          "001_Initial": Migration001,
          "002_ExpertDefinitionsSkills": Migration002,
          "003_McpConnections": Migration003,
          "004_McpConnectionAuth": Migration004,
          "005_Suites": Migration005,
          "006_SuiteDelegationRecovery": Migration006,
          "007_IdentityIcons": Migration007,
          "008_SkillV2Sources": Migration008,
          "009_ExpertSkillAssemblies": Migration009,
        }),
        table: "linx_migrations",
      }),
      SqlClient.SqlClient,
      sql,
    );
    const assemblyHash = "2a8cda2d583841aae2bb54a580932a5610f2413ddbbff4e6c2605d3e46ffe2b4";
    const json = `{"persona":"Interim.","references":[],"skillSelection":[],"mcpGrants":[],"assemblyHash":"${assemblyHash}","skillRoots":[],"connectionRevisions":{}}`;
    const hash = NodeCrypto.createHash("sha256").update(json).digest("hex");
    yield* sql`
      INSERT INTO skill_assembly_locks (assembly_hash, assembly_json) VALUES (${assemblyHash}, '[2,[],[],[]]')
    `;
    yield* sql`
      INSERT INTO expert_definitions (expert_id, current_revision, title, created_at, updated_at)
      VALUES ('interim', 1, 'Interim', '2026-12-09', '2026-12-09')
    `;
    yield* sql`
      INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_hash, content_json, created_at)
      VALUES ('interim-snapshot', 'interim', 1, ${hash}, ${json}, '2026-12-09')
    `;
    yield* sql`
      INSERT INTO expert_revisions (expert_id, revision, snapshot_id, created_at, assembly_hash)
      VALUES ('interim', 1, 'interim-snapshot', '2026-12-09', ${assemblyHash})
    `;
    yield* runLinxMigrations;
    assert.deepEqual(
      yield* sql`SELECT content_json, content_hash, schema_version FROM expert_snapshots`,
      [{ content_json: json, content_hash: hash, schema_version: 1 }],
    );
    const definition = yield* Effect.gen(function* () {
      const definitions = yield* ExpertDefinitionService;
      return yield* definitions.get("interim");
    }).pipe(
      Effect.provide(
        expertDefinitions.pipe(
          Layer.provide(
            Layer.mergeAll(
              expertSnapshots,
              Layer.mock(SkillPackageService)({}),
              Layer.mock(LinxResourceStore)({}),
            ),
          ),
        ),
      ),
    );
    assert.equal(definition?.snapshotId, "interim-snapshot");
    assert.equal(definition?.assemblyHash, assemblyHash);
  }).pipe(Effect.provide(layer));
});

it.effect("backfills 11-field Expert preferences without rewriting the snapshot", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    yield* runLinxMigrations;
    yield* sql`DROP TABLE expert_metadata_receipts`;
    yield* sql`ALTER TABLE expert_definitions DROP COLUMN metadata_revision`;
    yield* sql`ALTER TABLE expert_definitions DROP COLUMN preferred_model_json`;
    yield* sql`ALTER TABLE expert_publish_receipts DROP COLUMN metadata_revision`;
    yield* sql`ALTER TABLE expert_publish_receipts DROP COLUMN preferred_model_json`;
    yield* sql`DELETE FROM linx_migrations WHERE name LIKE '031%'`;
    const content = [
      {
        title: "Requirements analyst",
        description: "",
        roleType: "specialist",
        persona: "Analyze requirements.",
        instructions: "",
        roleSource: null,
        skillRoots: [],
        references: [],
        nativeTools: [],
        mcpGrants: [],
        preferredModel: { instanceId: "codex", model: "gpt-5.4" },
      },
      "2a8cda2d583841aae2bb54a580932a5610f2413ddbbff4e6c2605d3e46ffe2b4",
    ];
    const contentJson = JSON.stringify(content);
    const contentHash = NodeCrypto.createHash("sha256")
      .update(`linx-expert/2\0${contentJson}`)
      .digest("hex");
    const snapshotId = `snap_${NodeCrypto.createHash("sha256")
      .update(["analyst", "1", contentHash].join("\u0000"))
      .digest("hex")
      .slice(0, 32)}`;
    yield* sql`
      INSERT INTO expert_definitions
        (expert_id, current_revision, title, created_at, updated_at, icon_json)
      VALUES ('analyst', 1, 'Requirements analyst', '2026-12-01', '2026-12-01', NULL)
    `;
    yield* sql`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at)
      VALUES (${snapshotId}, 'analyst', 1, 2, ${contentJson}, ${contentHash}, '2026-12-01')
    `;
    yield* sql`
      INSERT INTO expert_revisions (expert_id, revision, snapshot_id, created_at)
      VALUES ('analyst', 1, ${snapshotId}, '2026-12-01')
    `;
    yield* Effect.provideService(Migration031, SqlClient.SqlClient, sql);
    const [definition] = yield* sql<{
      readonly metadata_revision: number;
      readonly preferred_model_json: string | null;
    }>`SELECT metadata_revision, preferred_model_json FROM expert_definitions`;
    assert.deepEqual(definition, {
      metadata_revision: 1,
      preferred_model_json: '{"instanceId":"codex","model":"gpt-5.4"}',
    });
    assert.deepEqual(
      yield* sql`SELECT content_json, content_hash FROM expert_snapshots WHERE snapshot_id = ${snapshotId}`,
      [{ content_json: contentJson, content_hash: contentHash }],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("upgrades a 001–030 database through 031–032 without touching historical rows", () => {
  const layer = linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer));
  return Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const runHistorical = Migrator.make({});
    yield* Effect.provideService(
      runHistorical({
        loader: migrationsThrough("030_SuiteScratchReclaim"),
        table: "linx_migrations",
      }),
      SqlClient.SqlClient,
      sql,
    );

    const historicalSuiteContent = '{"gates":[{"gateId":"review"}]}';
    yield* sql`
      INSERT INTO suite_definitions (suite_id, name, current_revision, created_at, updated_at)
      VALUES ('suite-legacy', 'Legacy suite', 1, '2026-12-01', '2026-12-01')
    `;
    yield* sql`
      INSERT INTO suite_snapshots
        (suite_snapshot_id, suite_id, revision, content_hash, content_json, created_at)
      VALUES ('snapshot-legacy', 'suite-legacy', 1, 'hash-legacy', ${historicalSuiteContent}, '2026-12-01')
    `;
    yield* Effect.provideService(Migration031, SqlClient.SqlClient, sql);
    yield* Effect.provideService(Migration032, SqlClient.SqlClient, sql);
    // Re-running both migrations must be idempotent for already-upgraded databases.
    yield* Effect.provideService(Migration031, SqlClient.SqlClient, sql);
    yield* Effect.provideService(Migration032, SqlClient.SqlClient, sql);

    assert.deepEqual(
      yield* sql`SELECT content_json, content_hash FROM suite_snapshots WHERE suite_snapshot_id = 'snapshot-legacy'`,
      [{ content_json: historicalSuiteContent, content_hash: "hash-legacy" }],
    );
    const columns = (
      table: "suite_v2_run_receipts" | "thread_expert_bindings" | "suite_frontstage_slots",
    ) =>
      sql<{ readonly name: string }>`PRAGMA table_info(${sql.literal(table)})`.pipe(
        Effect.map((rows) => new Set(rows.map(({ name }) => name))),
      );
    const receiptColumns = yield* columns("suite_v2_run_receipts");
    assert.isTrue(receiptColumns.has("workflow_id"));
    assert.isTrue(receiptColumns.has("workflow_assembly_hash"));
    const bindingColumns = yield* columns("thread_expert_bindings");
    assert.isTrue(bindingColumns.has("workflow_id"));
    assert.isTrue(bindingColumns.has("workflow_skill_ref_json"));
    assert.isTrue(bindingColumns.has("workflow_assembly_hash"));
    assert.isTrue((yield* columns("suite_frontstage_slots")).has("workflow_id"));
    assert.deepEqual(yield* sql`SELECT * FROM suite_v2_workflow_assemblies`, []);
    const [expertDefinition] = yield* sql<{
      readonly metadata_revision: number;
      readonly preferred_model_json: string | null;
    }>`SELECT metadata_revision, preferred_model_json FROM expert_definitions LIMIT 1`;
    assert.isUndefined(expertDefinition);
  }).pipe(Effect.provide(layer));
});

it.effect("upgrades authenticated HTTP and enforces sync foreign keys after the 035 rename", () =>
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    yield* Effect.provideService(
      Migrator.make({})({
        loader: migrationsThrough("033_ExpertNativeCommandPolicy"),
        table: "linx_migrations",
      }),
      SqlClient.SqlClient,
      sql,
    );
    yield* sql`INSERT INTO mcp_connections VALUES ('old','service','streamable-http',1,NULL,0,'a','b')`;
    yield* sql`INSERT INTO mcp_connection_revisions VALUES ('old',1,'https://example.org','hash','[]','a','bearer','keychain:fixture')`;
    yield* runLinxMigrations;
    assert.equal((yield* sql`PRAGMA foreign_keys`)[0]?.foreign_keys, 1);
    assert.deepEqual(
      yield* sql`SELECT endpoint,secret_ref,transport_kind,discovery_status FROM mcp_connection_revisions`,
      [
        {
          endpoint: "https://example.org",
          secret_ref: "keychain:fixture",
          transport_kind: "streamable_http",
          discovery_status: "verified",
        },
      ],
    );
    const insert = (id: string) =>
      sql`INSERT INTO mcp_sync_states(connection_id,agent_id,server_key,enabled,target_config_path) VALUES (${id},'codex',${id},1,'fixture')`;
    yield* insert("old");
    assert.isTrue(yield* Effect.isFailure(insert("orphan")));
    assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
    yield* sql`DELETE FROM mcp_connection_revisions WHERE connection_id='old'`;
    yield* sql`DELETE FROM mcp_connections WHERE connection_id='old'`;
    assert.deepEqual(yield* sql`SELECT * FROM mcp_sync_states`, []);
  }).pipe(Effect.provide(linxSqliteLayer(":memory:").pipe(Layer.provide(NodeServices.layer)))),
);
