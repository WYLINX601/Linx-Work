// @effect-diagnostics nodeBuiltinImport:off - isolated fixtures verify canonical filesystem identity.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ResourceStore from "../persistence/LinxResourceStore.ts";
import * as LinxSqlite from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import * as Retention from "./SuiteResourceRetention.ts";

const withFixture = <A, E>(
  run: (
    root: string,
  ) => Effect.Effect<
    A,
    E,
    Retention.SuiteResourceRetention | ResourceStore.LinxResourceStore | LinxSqlite.LinxSqlClient
  >,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-suite-retention-"))),
    (root) =>
      Effect.andThen(runLinxMigrations, run(root)).pipe(
        Effect.provide(
          Retention.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(LinxSqlite.layer(":memory:"), ResourceStore.layer(root)),
            ),
          ),
        ),
      ),
    (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect(
  "delays collection and rechecks open and closed Context pins without requiring a thread",
  () =>
    withFixture((root) =>
      Effect.gen(function* () {
        const sql = yield* LinxSqlite.LinxSqlClient;
        const resources = yield* ResourceStore.LinxResourceStore;
        const retention = yield* Retention.SuiteResourceRetention;
        const write = (kind: string, label: string) =>
          sql.withTransaction(resources.put({ kind, bytes: new TextEncoder().encode(label) }));
        const orphan = yield* write("suite-drafts", "orphan");
        const openedPin = yield* write("suite-context-references", "open");
        const closedPin = yield* write("suite-context-references", "closed");
        const latePin = yield* write("suite-context-references", "late");
        const avatar = yield* write("avatars", "unrelated");
        const exists = (relativePath: string) =>
          NodeFS.existsSync(NodePath.join(root, relativePath));
        const resourceStat = NodeFS.statSync(NodePath.join(root, latePin.relativePath));
        yield* TestClock.setTime(Math.ceil(resourceStat.ctimeMs + 1000));

        const stamp = "2026-01-01T00:00:00.000Z";
        yield* sql`
        INSERT INTO suite_snapshots
          (suite_snapshot_id, suite_id, revision, content_hash, content_json, created_at)
        VALUES ('snapshot', 'suite', 1, 'hash', '{}', ${stamp})
      `;
        yield* sql`
        INSERT INTO suite_contexts
          (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, closed_at, created_at)
        VALUES
          ('open', 'env', 'project', 'actor', 'snapshot', '{}', NULL, ${stamp}),
          ('closed', 'env', 'project', 'actor', 'snapshot', '{}', ${stamp}, ${stamp})
      `;
        const pin = (context: string, key: string, resource: typeof openedPin) => sql`
        INSERT INTO suite_context_references
          (suite_context_id, selector_key, relative_path, version_policy, required_for_json, resource_path, sha256, available)
        VALUES (${context}, ${key}, 'doc.md', 'pinAtOpen', '[]', ${resource.relativePath}, ${resource.sha256}, 1)
      `;
        yield* pin("open", "initial", openedPin);
        yield* pin("closed", "initial", closedPin);

        yield* retention.sweep();
        assert.deepEqual(
          (yield* sql<{
            resource_path: string;
          }>`SELECT resource_path FROM suite_resource_gc_marks ORDER BY resource_path`).map(
            ({ resource_path }) => resource_path,
          ),
          [latePin.relativePath, orphan.relativePath].sort(),
        );
        yield* TestClock.adjust("30 minutes");
        yield* retention.sweep();
        assert.isTrue(exists(orphan.relativePath));

        yield* sql.withTransaction(pin("open", "late", latePin));
        yield* TestClock.adjust("31 minutes");
        yield* retention.sweep();
        assert.isFalse(exists(orphan.relativePath));
        for (const resource of [openedPin, closedPin, latePin, avatar]) {
          assert.isTrue(exists(resource.relativePath), resource.relativePath);
        }
        assert.deepEqual(yield* sql`SELECT * FROM suite_resource_gc_marks`, []);
      }),
    ),
);

it.effect("ignores file and directory symlinks, foreign namespaces and noncanonical paths", () =>
  withFixture((root) =>
    Effect.gen(function* () {
      const resources = yield* ResourceStore.LinxResourceStore;
      const { relativePath } = yield* resources.put({
        kind: "suite-drafts",
        bytes: new TextEncoder().encode("draft"),
      });
      const absolute = NodePath.join(root, relativePath);
      const outside = NodePath.join(root, "outside");
      const target = NodePath.join(outside, NodePath.basename(absolute));
      const shard = NodePath.dirname(absolute);
      NodeFS.mkdirSync(outside);
      NodeFS.renameSync(absolute, target);
      NodeFS.symlinkSync(target, absolute);
      const afterChange = Math.ceil(NodeFS.statSync(target).ctimeMs + 1000);
      assert.deepEqual(yield* resources.listSuiteResources(), []);
      yield* resources.removeSuiteResource(relativePath, afterChange);
      assert.isTrue(NodeFS.lstatSync(absolute).isSymbolicLink());
      NodeFS.unlinkSync(absolute);
      NodeFS.rmdirSync(shard);
      NodeFS.symlinkSync(outside, shard, "dir");
      assert.deepEqual(yield* resources.listSuiteResources(), []);
      yield* resources.removeSuiteResource(relativePath, afterChange);
      yield* resources.removeSuiteResource("outside/" + NodePath.basename(absolute), afterChange);
      yield* resources.removeSuiteResource("../" + relativePath, afterChange);
      assert.isTrue(NodeFS.existsSync(target));
      assert.isTrue(NodeFS.lstatSync(shard).isSymbolicLink());
    }),
  ),
);

it.effect("reports Workflow, run and historical-expert assemblies as retention roots", () =>
  withFixture(() =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlite.LinxSqlClient;
      const retention = yield* Retention.SuiteResourceRetention;
      const stamp = "2026-01-01T00:00:00.000Z";
      const suiteHash = "a".repeat(64);
      const expertHash = "b".repeat(64);
      const runHash = "c".repeat(64);
      for (const hash of [suiteHash, expertHash, runHash]) {
        yield* sql`
          INSERT INTO skill_assembly_locks (assembly_hash, assembly_json)
          VALUES (${hash}, '[2,[],[],[]]')
        `;
      }
      yield* sql`
        INSERT INTO suite_definitions (suite_id, name, current_revision, created_at, updated_at)
        VALUES ('suite-1', 'Suite', 1, ${stamp}, ${stamp})
      `;
      yield* sql`
        INSERT INTO suite_v2_revisions (suite_id, revision, configuration_json, configuration_hash, created_at)
        VALUES ('suite-1', 1, '{}', 'hash', ${stamp})
      `;
      yield* sql`
        INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
        VALUES ('snapshot-1', 'legacy-expert', 1, '{}', 'legacy-hash', ${stamp})
      `;
      yield* sql`
        INSERT INTO suite_v2_workflow_assemblies
          (suite_id, revision, workflow_id, skill_ref_json, assembly_hash, created_at)
        VALUES ('suite-1', 1, 'review', '{}', ${suiteHash}, ${stamp})
      `;
      yield* sql`
        INSERT INTO run_skill_assemblies
          (t3_run_id, t3_thread_id, snapshot_id, assembly_json, assembly_hash, created_at)
        VALUES ('legacy-run', 'legacy-thread', 'snapshot-1', '[]', ${runHash}, ${stamp})
      `;
      const roots = yield* retention.retentionRoots();
      assert.isTrue(roots.has(suiteHash));
      assert.isTrue(roots.has(runHash));
      assert.isFalse(roots.has(expertHash));
    }),
  ),
);

it.effect(
  "keeps independent snapshot, binding and receipt roots and both historical attachment kinds through sweeping",
  () =>
    withFixture((root) =>
      Effect.gen(function* () {
        const sql = yield* LinxSqlite.LinxSqlClient;
        const resources = yield* ResourceStore.LinxResourceStore;
        const retention = yield* Retention.SuiteResourceRetention;
        const snapshot = "a".repeat(64),
          binding = "b".repeat(64),
          receipt = "c".repeat(64);
        const content = JSON.stringify({ resolvedWorkflows: [{ assemblyHash: snapshot }] });
        yield* sql`INSERT INTO suite_snapshots (suite_snapshot_id,suite_id,revision,content_hash,content_json,created_at) VALUES ('s','suite',1,'hash',${content},CURRENT_TIMESTAMP)`;
        yield* sql`INSERT INTO suite_contexts (suite_context_id,environment_id,project_id,owner_actor,suite_snapshot_id,scope_json,created_at) VALUES ('ctx','env','project','actor','s','{}',CURRENT_TIMESTAMP)`;
        yield* sql`INSERT INTO expert_snapshots (snapshot_id,expert_id,revision,content_json,content_hash,created_at) VALUES ('e','expert',1,'{}','hash',CURRENT_TIMESTAMP)`;
        yield* sql`INSERT INTO skill_assembly_locks (assembly_hash,assembly_json) VALUES (${binding},'[2,[],[],[]]')`;
        yield* sql`INSERT INTO thread_expert_bindings (t3_thread_id,snapshot_id,t3_project_id,workflow_assembly_hash,created_at) VALUES ('thread','e','project',${binding},CURRENT_TIMESTAMP)`;
        yield* sql`INSERT INTO suite_frontstage_slots (suite_context_id,environment_id,actor,member_key,generation,thread_id,can_read_project_files,launch_model_json) VALUES ('ctx','env','actor','lead',1,'thread',1,'{}')`;
        yield* sql`INSERT INTO suite_v2_run_receipts (environment_id,run_id,thread_id,model_selection_json,provider_version,workflow_assembly_hash) VALUES ('env','run','thread','{}','version',${receipt})`;
        const write = (label: string) =>
          sql.withTransaction(
            resources.put({ kind: "suite-drafts", bytes: new TextEncoder().encode(label) }),
          );
        const draft = yield* write("draft"),
          artifact = yield* write("artifact"),
          orphan = yield* write("orphan");
        yield* sql`INSERT INTO suite_drafts (draft_id,environment_id,suite_context_id,suite_snapshot_id,project_id,producer_actor,producer_member_key,producer_expert_id,producer_thread_id,producer_run_id,request_id,request_hash,title,resource_path,sha256,byte_length,source_kind,created_at) VALUES ('d','env','ctx','s','project','actor','lead','expert','thread','run','req','hash','title',${draft.relativePath},${draft.sha256},5,'inline',CURRENT_TIMESTAMP)`;
        yield* sql`INSERT INTO suite_artifact_versions (suite_context_id,ref_id,version,context_revision,draft_id,sha256,resource_path,producer_member_key,producer_expert_id,producer_thread_id,publisher_actor,client_request_id,request_hash,gate_receipt_ids_json,readers_json,created_at) VALUES ('ctx','ref',1,1,'d',${artifact.sha256},${artifact.relativePath},'lead','expert','thread','actor','req','hash','[]','[]',CURRENT_TIMESTAMP)`;
        yield* TestClock.setTime(
          Math.ceil(NodeFS.statSync(NodePath.join(root, orphan.relativePath)).ctimeMs + 1000),
        );
        yield* retention.sweep();
        yield* TestClock.adjust("61 minutes");
        yield* retention.sweep();
        assert.deepEqual(yield* retention.retentionRoots(), new Set([snapshot, binding, receipt]));
        for (const resource of [draft, artifact, orphan])
          assert.equal(
            NodeFS.existsSync(NodePath.join(root, resource.relativePath)),
            resource !== orphan,
          );
      }),
    ),
);

it.effect("rechecks staged manual bytes against all registered revisions before collection", () =>
  withFixture((root) =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlite.LinxSqlClient;
      const resources = yield* ResourceStore.LinxResourceStore;
      const retention = yield* Retention.SuiteResourceRetention;
      const stage = (text: string) =>
        resources.put({ kind: "suite-manual", bytes: new TextEncoder().encode(text) });
      const saved = yield* stage("shared");
      const orphan = yield* stage("rolled back");
      const file = (path: string) => NodePath.join(root, path);
      yield* TestClock.setTime(
        Math.ceil(NodeFS.statSync(file(orphan.relativePath)).ctimeMs + 1000),
      );
      yield* retention.sweep();
      const manifest = JSON.stringify({ files: [{ resourcePath: saved.relativePath }] });
      yield* sql`INSERT INTO skill_packages(package_id,name,current_revision,created_at,updated_at)
        VALUES ('manual','review',1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
      yield* sql`INSERT INTO skill_package_revisions(package_id,revision,content_hash,manifest_json,schema_version,dependencies_json,file_count,total_bytes,source,created_at)
        VALUES ('manual',1,${saved.sha256},${manifest},2,'[]',1,6,'directory',CURRENT_TIMESTAMP)`;
      yield* TestClock.adjust("61 minutes");
      yield* retention.sweep();
      assert.isTrue(NodeFS.existsSync(file(saved.relativePath)));
      assert.isFalse(NodeFS.existsSync(file(orphan.relativePath)));
    }),
  ),
);
