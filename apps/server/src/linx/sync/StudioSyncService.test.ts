import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics nodeBuiltinImport:off - Native filesystem and digest operations for Studio sync.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { it } from "@effect/vitest";
import { expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { ServerConfig } from "../../config.ts";
import { layerWithSecrets } from "../LinxMcpServices.ts";
import { layerMemory } from "../secret/SecretStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { McpConnectionService } from "../mcp/McpConnectionService.ts";
import { digestDirectory } from "../skill/UnifiedSkillDirectoryService.ts";
import { withReceipt, withSyncLocks } from "./SyncLocks.ts";
import { toggleMcp, toggleSkill, confirmTarget } from "./StudioSyncService.ts";
import { backups, matrix } from "./SyncHealthDiagnosticsService.ts";

let home: string;
beforeEach(async () => {
  home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "studio-sync-")),
  );
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  vi.stubEnv("CODEX_HOME", NodePath.join(home, ".codex"));
  vi.stubEnv("PI_CODING_AGENT_DIR", NodePath.join(home, ".pi/agent"));
  vi.stubEnv("PI_CONFIG_DIR", NodePath.join(home, ".omp/agent"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await NodeFSP.rm(home, { recursive: true, force: true });
});
const services = () =>
  layerWithSecrets(layerMemory).pipe(
    Layer.provideMerge(ServerConfig.layerTest(home, NodePath.join(home, "server"))),
    Layer.provide(NodeServices.layer),
  );
const actor = { environmentId: "fixture", actor: "manager" };
it.effect(
  "serializes duplicate requests, rejects changed payloads and records only committed items",
  () => {
    return Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      let count = 0;
      const input = { clientRequestId: "batch", rawText: "FAKE_CREDENTIAL" };
      const op = withReceipt(
        "linx.skills.batchToggleSync",
        input,
        actor,
        "first",
        Effect.sync(() => ({ status: "synced", count: ++count })),
      );
      const results = yield* Effect.all([op, op, op], { concurrency: 3 });
      expect(results.map((r) => r.count)).toEqual([1, 1, 1]);
      expect(
        yield* Effect.isFailure(
          withReceipt(
            "linx.skills.batchToggleSync",
            { ...input, enabled: true },
            actor,
            "first",
            Effect.void,
          ),
        ),
      ).toBe(true);
      for (const status of ["conflict", "path_confirmation_required", "failed", "incompatible"]) {
        yield* withReceipt(
          "linx.skills.batchToggleSync",
          input,
          actor,
          status,
          Effect.succeed({ status }),
        );
      }
      yield* withReceipt("linx.skills.archiveActive", input, actor, "archive", Effect.succeed({}));
      yield* withReceipt(
        "linx.skills.update",
        { ...input, dryRunPreview: true },
        actor,
        "dry",
        Effect.succeed({}),
      );
      const rows = yield* sql`SELECT * FROM studio_sync_receipts`;
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("FAKE_CREDENTIAL");
      yield* TestClock.adjust("6 days");
      yield* op;
      expect(count).toBe(1);
      yield* TestClock.adjust("2 days");
      yield* op;
      expect(count).toBe(2);
      yield* Effect.forEach(
        [
          ["a", "b"],
          ["b", "a", "b"],
        ],
        (keys) => withSyncLocks(keys, keys, keys, Effect.yieldNow),
        { concurrency: 2 },
      );
    }).pipe(Effect.provide(services()));
  },
);
it.effect(
  "preserves per-skill baselines and restores a dereferenced original under concurrent writes",
  () => {
    return Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const skillDir = NodePath.join(home, "skills");
      const file = NodePath.join(skillDir, "s0");
      const original = NodePath.join(home, "original");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(skillDir);
        await NodeFSP.mkdir(original);
        await NodeFSP.writeFile(NodePath.join(original, "SKILL.md"), "original");
      });
      for (let i = 0; i < 14; i++) {
        const key = "s" + i;
        const active = NodePath.join(home, "active", key);
        const digest = yield* Effect.promise(async () => {
          await NodeFSP.mkdir(active, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(active, "SKILL.md"), "active");
          await NodeFSP.symlink(original, NodePath.join(skillDir, key), "dir");
          const digest = await digestDirectory(active);
          await NodeFSP.writeFile(
            NodePath.join(active, ".linx-managed.json"),
            JSON.stringify({ logicalNameKey: key, dirDigest: digest }),
          );
          return digest;
        });
        yield* sql`INSERT INTO skill_packages(package_id,name,current_revision,created_at,updated_at) VALUES(${key},${key},1,'a','b')`;
        yield* sql`INSERT INTO skill_package_revisions(package_id,revision,content_hash,manifest_json,dependencies_json,file_count,total_bytes,source,created_at) VALUES(${key},1,'hash','{}','[]',1,6,'directory','a')`;
        yield* sql`INSERT INTO skill_active_projections(logical_name_key,slug,active_package_id,active_revision,active_content_hash,dir_digest,materialized_path,source_kind,updated_at) VALUES(${key},${key},${key},1,'hash',${digest},${active},'local_import','a')`;
        const input = { logicalNameKey: key, agentId: "claude_code", enabled: true };
        expect((yield* toggleSkill(input)).status).toBe("conflict");
        yield* toggleSkill({ ...input, conflictResolution: "overwrite_with_backup" });
      }
      const rows = yield* sql<{
        backup_id: string;
      }>`SELECT backup_id FROM studio_sync_backups WHERE asset_type='skill' AND is_baseline=1 ORDER BY asset_key`;
      expect(rows).toHaveLength(14);
      yield* Effect.promise(() => NodeFSP.rm(original, { recursive: true }));
      const restore = backups("backups.restore", { backupId: rows[0]!.backup_id });
      const input = {
        logicalNameKey: "s0",
        agentId: "claude_code",
        enabled: true,
        projectionMode: "copy",
      };
      yield* toggleSkill(input);
      const entry = NodePath.join(file, "SKILL.md");
      yield* Effect.promise(() => NodeFSP.writeFile(entry, "user edit"));
      expect((yield* toggleSkill({ ...input, enabled: false })).status).toBe("conflict");
      expect(yield* Effect.promise(() => NodeFSP.readFile(entry, "utf8"))).toBe("user edit");
      yield* Effect.all([restore, toggleSkill(input)], { concurrency: 2 });
      yield* restore;
      expect(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(file, "SKILL.md"), "utf8")),
      ).toBe("original");
      expect(
        (yield* sql`SELECT enabled FROM skill_sync_states WHERE logical_name_key='s0'`)[0]?.enabled,
      ).toBe(0);
      expect(
        (yield* sql`SELECT * FROM studio_sync_backups WHERE action_kind='restore'`).length,
      ).toBeGreaterThan(0);
    }).pipe(Effect.provide(services()));
  },
);
it.effect(
  "round trips pending MCP entries, prevents collisions, rotates 1+3 and reconciles restored keys",
  () => {
    const file = NodePath.join(home, ".claude.json");
    const initial = '{"other":true}';

    return Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      yield* Effect.promise(() => NodeFSP.writeFile(file, initial));
      const service = yield* McpConnectionService;
      const create = (name: string) =>
        service.command("save", {
          name,
          transportKind: "stdio",
          stdioConfig: { command: "fixture-only", args: [] },
          skipDiscovery: true,
        });
      const { connectionId } = yield* create("one");
      const second = yield* create("two");
      const input = { connectionId, agentId: "claude_code", enabled: true };
      expect((yield* toggleMcp({ ...input, agentId: "antigravity" })).status).toBe(
        "path_confirmation_required",
      );
      expect(
        yield* Effect.isFailure(confirmTarget({ agentId: "antigravity", mcpConfigPath: file })),
      ).toBe(true);
      const shared = NodePath.join(home, ".pi/agent/mcp.json");
      yield* confirmTarget({ agentId: "oh_my_pi", mcpConfigPath: shared });
      yield* toggleMcp({ ...input, agentId: "pi" });
      expect(yield* Effect.isFailure(toggleMcp({ ...input, agentId: "oh_my_pi" }))).toBe(true);
      yield* toggleMcp(input, true);
      expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe(initial);
      for (let i = 0; i < 7; i++) yield* toggleMcp({ ...input, enabled: i % 2 === 0 });
      expect(
        yield* Effect.isFailure(
          toggleMcp({ ...input, connectionId: second.connectionId, serverKey: "one" }),
        ),
      ).toBe(true);
      const rows = yield* sql<{
        backup_id: string;
        backup_dir: string;
      }>`SELECT * FROM studio_sync_backups WHERE agent_id='claude_code' ORDER BY is_baseline DESC`;
      expect(rows).toHaveLength(4);
      expect(
        (yield* Effect.promise(() => NodeFSP.stat(NodePath.join(rows[0]!.backup_dir, "data"))))
          .mode & 0o777,
      ).toBe(0o600);
      const status = () =>
        Effect.map(
          matrix(false),
          (m) =>
            m.rows
              .find((r) => r.connectionId === connectionId)
              ?.cells.find((c) => c.agentId === "claude_code")?.status,
        );
      expect(yield* status()).toBe("synced");
      yield* Effect.promise(() => NodeFSP.writeFile(file, initial));
      expect(yield* status()).toBe("broken_missing");
      const repair = { targets: [input], clientRequestId: "repair" };
      yield* withReceipt("linx.mcp.resync", repair, actor, "__single__", toggleMcp(repair));
      expect(yield* status()).toBe("synced");
      yield* Effect.promise(() =>
        NodeFSP.writeFile(file, JSON.stringify({ mcpServers: { one: { command: "changed" } } })),
      );
      expect(yield* status()).toBe("drifted");
      yield* withReceipt("linx.mcp.resync", repair, actor, "__single__", toggleMcp(repair));
      expect(yield* status()).toBe("drifted");
      yield* Effect.promise(() => NodeFSP.writeFile(file, "{"));
      expect(yield* Effect.isFailure(toggleMcp(input))).toBe(true);
      expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe("{");
      expect(yield* status()).toBe("conflict");
      yield* backups("backups.restore", { backupId: rows[0]!.backup_id });
      expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe(initial);
      expect(yield* status()).toBe("disabled");
      expect(
        (yield* sql`SELECT * FROM studio_sync_backups WHERE action_kind='restore'`).length,
      ).toBe(1);
    }).pipe(Effect.provide(services()));
  },
);
