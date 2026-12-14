import { encodeKey } from "./SyncValues.ts";
// @effect-diagnostics nodeBuiltinImport:off - Native filesystem and digest operations for Studio sync.
import { withSyncLocks } from "./SyncLocks.ts";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import { ServerConfig } from "../../config.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { digestDirectory } from "../skill/UnifiedSkillDirectoryService.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { McpConnectionService } from "../mcp/McpConnectionService.ts";
import { pathsFor, configDigest, parseServers } from "./ExternalAgentAdapters.ts";
import { listTargets } from "./StudioSyncService.ts";
import {
  io,
  stat,
  backup,
  prune,
  checkTarget,
  readConfig,
  writeConfig,
  project,
  type Asset,
} from "./SafetyBackupService.ts";

type Row = Record<string, any>;
export const matrix = Effect.fn("StudioSync.matrix")(function* (skill: boolean) {
  const sql = yield* LinxSqlClient;
  const settings = yield* listTargets;
  const base: { rows: readonly Row[]; groups?: readonly Row[] } = skill
    ? yield* (yield* SkillPackageService).command("syncMatrix", {})
    : { rows: yield* (yield* McpConnectionService).list() };
  const states = skill
    ? yield* sql<Row>`SELECT * FROM skill_sync_states WHERE enabled=1`
    : yield* sql<Row>`SELECT * FROM mcp_sync_states WHERE enabled=1`;
  const heads = skill
    ? []
    : yield* sql<Row>`SELECT c.connection_id,c.logical_server_key,r.discovery_status,r.transport_kind FROM mcp_connections c JOIN mcp_connection_revisions r ON r.connection_id=c.connection_id AND r.revision=c.current_revision`;
  const experts = skill
    ? []
    : yield* sql<Row>`SELECT d.expert_id,d.title,s.content_json FROM expert_definitions d JOIN expert_revisions r ON r.expert_id=d.expert_id AND r.revision=d.current_revision JOIN expert_snapshots s ON s.snapshot_id=r.snapshot_id WHERE d.archived_at IS NULL`;
  const configs = new Map<string, Row | null>();
  for (const target of settings.targets) {
    if (skill || !target.mcpConfigPath) continue;
    const file = target.mcpConfigPath;
    configs.set(
      file,
      yield* io(async () => {
        try {
          const text = await readConfig(file);
          return text === null ? {} : parseServers(target.agentId, text);
        } catch {
          return null;
        }
      }),
    );
  }
  const rows = yield* Effect.forEach(
    base.rows,
    (row) =>
      io(async () => {
        const head = heads.find((h) => h.connection_id === row.connectionId);
        const boundExperts = skill
          ? row.boundExperts
          : experts
              .filter((e) =>
                JSON.parse(e.content_json).mcpGrants?.some(
                  (g: Row) => g.connectionId === row.connectionId,
                ),
              )
              .map((e) => ({ expertId: e.expert_id, title: e.title }));
        const activeOk =
          !skill ||
          (await digestDirectory(row.materializedPath).catch(() => null)) === row.dirDigest;
        const cells = await Promise.all(
          settings.targets.map(async (t) => {
            const agentId = t.agentId;
            const state = states.find(
              (s) =>
                s.agent_id === agentId &&
                (skill
                  ? s.logical_name_key === row.logicalNameKey
                  : s.connection_id === row.connectionId),
            );
            const targetPath = skill
              ? t.skillDir && NodePath.join(t.skillDir, row.slug)
              : t.mcpConfigPath;
            const serverKey = state?.server_key ?? head?.logical_server_key ?? row.name;
            const compatible =
              skill ||
              head?.transport_kind !== "sse" ||
              ["claude_code", "oh_my_pi"].includes(agentId);
            let status = "disabled";
            try {
              if (skill && targetPath) {
                const entry = await stat(targetPath);
                if (!state)
                  status =
                    entry && (await digestDirectory(targetPath).catch(() => null)) !== row.dirDigest
                      ? "conflict"
                      : "disabled";
                else if (state.target_path !== targetPath || !activeOk) status = "drifted";
                else if (!entry) status = "broken_missing";
                else if (state.projection_mode === "symlink") {
                  status = !entry.isSymbolicLink()
                    ? "drifted"
                    : (await NodeFSP.realpath(targetPath)) ===
                        (await NodeFSP.realpath(row.materializedPath))
                      ? "synced"
                      : "drifted";
                } else
                  status =
                    !entry.isSymbolicLink() && (await digestDirectory(targetPath)) === row.dirDigest
                      ? "synced"
                      : "drifted";
              } else if (!skill && targetPath) {
                const config = configs.get(targetPath);
                if (!config) status = "conflict";
                else if (!Object.hasOwn(config, serverKey))
                  status = state ? "broken_missing" : "disabled";
                else if (!state) status = "conflict";
                else
                  status =
                    state.target_config_path === targetPath &&
                    state.config_digest === configDigest(config[serverKey]) &&
                    state.last_synced_revision === row.currentRevision
                      ? "synced"
                      : "drifted";
              } else if (state) status = "broken_missing";
            } catch {
              status = "broken_missing";
            }
            return {
              agentId,
              status,
              enabled: !!state,
              compatible,
              ...(!compatible ? { incompatibilityReason: "SSE unsupported" } : {}),
              ...(targetPath ? { targetPath } : {}),
              ...(skill ? (state ? { projectionMode: state.projection_mode } : {}) : { serverKey }),
            };
          }),
        );
        return {
          ...row,
          ...(head
            ? { transportKind: head.transport_kind, discoveryStatus: head.discovery_status }
            : {}),
          cells,
          boundExperts: boundExperts.map((e: Row) => ({ ...e, name: e.title })),
        };
      }),
    { concurrency: 5 },
  );
  return {
    ...settings,
    ...base,
    rows: rows as Array<Row & { cells: (typeof rows)[number]["cells"] }>,
  };
});

const handleBackup = Effect.fn("StudioSync.handleBackup")(function* (action: string, input: Row) {
  const sql = yield* LinxSqlClient;
  const { stateDir } = yield* ServerConfig;
  const rows =
    yield* sql<Row>`SELECT * FROM studio_sync_backups ORDER BY created_at DESC,rowid DESC`;
  const summary = (r: Row) => ({
    backupId: r.backup_id,
    agentId: r.agent_id,
    assetKey: r.asset_key,
    assetType: r.asset_type,
    summary: r.summary_redacted,
    isBaseline: !!r.is_baseline,
    createdAt: r.created_at,
    actionKind: r.action_kind,
  });
  if (action === "backups.list")
    return {
      backups: rows
        .map(summary)
        .filter(
          (r) =>
            (!input.agentId || input.agentId === r.agentId) &&
            (!input.assetType || input.assetType === r.assetType) &&
            (!input.assetKey || input.assetKey === r.assetKey),
        ),
    };
  const row = rows.find((r) => r.backup_id === input.backupId);
  if (
    !row ||
    NodePath.dirname(row.backup_dir) !==
      NodePath.join(stateDir, "linx", "backups", "studio-sync", row.agent_id, row.asset_type) ||
    !NodePath.basename(row.backup_dir).endsWith("-" + row.backup_id)
  )
    return yield* Effect.fail(Error("Unknown backup"));
  if (action === "backups.preview") return summary(row);
  if (action === "backups.deleteBaseline") {
    if (!row.is_baseline) return yield* Effect.fail(Error("Not baseline"));
    yield* io(() => NodeFSP.rm(row.backup_dir, { recursive: true, force: true }));
    yield* sql`DELETE FROM studio_sync_backups WHERE backup_id=${row.backup_id}`;
    return { status: "deleted" };
  }
  if (action !== "backups.restore") return yield* Effect.fail(Error("Invalid action"));
  const asset: Asset = {
    agent: row.agent_id,
    key: row.asset_key,
    type: row.asset_type,
    file: row.original_path,
  };
  const { agent, key, type, file } = asset;
  const paths = pathsFor(agent);
  if (
    type === "skill"
      ? !paths.skillDirs.includes(NodePath.dirname(file))
      : !paths.mcpConfigPaths.includes(file)
  )
    return yield* Effect.fail(Error("Invalid target"));
  yield* io(() => checkTarget(file, stateDir));
  const data = row.summary_redacted === "absent" ? null : NodePath.join(row.backup_dir, "data");
  if (type === "skill") {
    if (
      (yield* sql`SELECT 1 FROM skill_sync_states WHERE enabled=1 AND target_path=${file} AND (logical_name_key!=${key} OR agent_id!=${agent})`)
        .length
    )
      return yield* Effect.fail(Error("SyncContentConflict"));
    if (data)
      yield* io(async () => {
        if (!(await stat(data))?.isDirectory()) throw Error("Missing backup");
        await digestDirectory(data);
      });
    yield* backup(asset, "restore");
    yield* io(() => project(file, data, false));
    yield* sql`UPDATE skill_sync_states SET enabled=0 WHERE agent_id=${agent} AND logical_name_key=${key} AND target_path=${file}`;
  } else {
    const before = yield* io(() => readConfig(file));
    const next = data ? yield* io(() => readConfig(data)) : null;
    if (data && next === null) return yield* Effect.fail(Error("Missing backup"));
    const servers = yield* io(async () => {
      if (next === null) return {};
      if (agent !== "codex") JSON.parse(next);
      return parseServers(agent, next);
    });
    yield* backup(asset, "restore");
    yield* io(() => writeConfig(file, before, next));
    for (const state of yield* sql<Row>`SELECT * FROM mcp_sync_states WHERE target_config_path=${file} AND enabled=1`) {
      const present = Object.hasOwn(servers, state.server_key);
      yield* sql`UPDATE mcp_sync_states SET enabled=${present ? 1 : 0},last_error=${present && configDigest(servers[state.server_key]) !== state.config_digest ? "drifted" : null} WHERE agent_id=${state.agent_id} AND connection_id=${state.connection_id}`;
    }
  }
  yield* prune(asset);
  return { status: "restored" };
});

export const backups = Effect.fn("StudioSync.backups")(function* (action: string, input: Row) {
  if (action === "backups.list" || action === "backups.preview")
    return yield* handleBackup(action, input);
  const sql = yield* LinxSqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [asset] =
        yield* sql<Row>`SELECT * FROM studio_sync_backups WHERE backup_id=${input.backupId}`;
      if (!asset) return yield* Effect.fail(Error("Unknown backup"));
      const { agent_id: agent, asset_type: type, asset_key: key, original_path: file } = asset;
      const entities =
        type === "skill"
          ? ["skill:" + key]
          : (yield* sql<Row>`SELECT connection_id FROM mcp_sync_states WHERE target_config_path=${file}`).map(
              (r) => "mcp:" + r.connection_id,
            );
      return yield* withSyncLocks(
        [...entities, "agent:" + agent],
        [type === "skill" ? NodePath.dirname(file) : file],
        [encodeKey([agent, type, key])],
        handleBackup(action, input),
      );
    }),
  );
});
