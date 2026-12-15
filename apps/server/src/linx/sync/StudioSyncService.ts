import { SyncError, timestamp, encodeKey, decodeMode, encodeMode } from "./SyncValues.ts";
// @effect-diagnostics nodeBuiltinImport:off - Native filesystem and digest operations for Studio sync.
import { withSyncLocks, withReceipt, repairRequest } from "./SyncLocks.ts";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../config.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { digestDirectory } from "../skill/UnifiedSkillDirectoryService.ts";
import { McpConnectionService } from "../mcp/McpConnectionService.ts";
import {
  agentIds,
  pathsFor,
  configDigest,
  parseServers,
  patchServer,
} from "./ExternalAgentAdapters.ts";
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
const fail = (message: string) => new SyncError({ message });

const conflict = (agentId: string, current: string, desired: string) => ({
  agentId,
  status: "conflict",
  diff: { current, desired },
});
const compatible = (agent: string, transport: string) =>
  transport !== "sse" || agent === "claude_code" || agent === "oh_my_pi";
async function candidates(paths: string[], skill: boolean) {
  return Promise.all(
    paths.map(async (file, i) => {
      const info = await stat(file);
      let itemCount = 0;
      if (info)
        try {
          itemCount = skill
            ? (await NodeFSP.readdir(file)).length
            : Object.keys(
                parseServers(
                  file.endsWith(".toml") ? "codex" : "claude_code",
                  (await readConfig(file))!,
                ),
              ).length;
        } catch {
          /* damaged inputs stay selectable for diagnostics */
        }
      return { path: file, exists: !!info, itemCount, isRecommended: i === 0 };
    }),
  );
}
export const listTargets = Effect.gen(function* () {
  const sql = yield* LinxSqlClient;
  const settings = yield* sql<Row>`SELECT * FROM agent_sync_targets`;
  const [mode] =
    yield* sql<Row>`SELECT setting_value_json FROM studio_sync_settings WHERE setting_key='default_projection_mode'`;
  const targets = yield* Effect.forEach(agentIds, (agentId) =>
    io(async () => {
      const row = settings.find((r) => r.agent_id === agentId);
      const { skillDirs, mcpConfigPaths } = pathsFor(agentId);
      const skillCandidates = await candidates(skillDirs, true),
        mcpCandidates = await candidates(mcpConfigPaths, false);
      const skillDir =
        skillDirs.length === 1 ? skillDirs[0] : skillDirs.find((p) => p === row?.skill_dir);
      const mcpConfigPath =
        mcpConfigPaths.length === 1
          ? mcpConfigPaths[0]
          : mcpConfigPaths.find((p) => p === row?.mcp_config_path);
      return {
        agentId,
        skillCandidates,
        mcpCandidates,
        ...(skillDir ? { skillDir } : {}),
        ...(mcpConfigPath ? { mcpConfigPath } : {}),
        ...(row?.preferred_projection_mode
          ? { preferredProjectionMode: row.preferred_projection_mode }
          : {}),
        exists: skillCandidates.some((c) => c.exists),
      };
    }),
  );
  return { targets, defaultProjectionMode: yield* decodeMode(mode!.setting_value_json) };
});

const changeTarget = Effect.fn("StudioSync.changeTarget")(function* (input: Row) {
  const sql = yield* LinxSqlClient;
  const { stateDir } = yield* ServerConfig;
  const { agentId, skillDir, mcpConfigPath, preferredProjectionMode, defaultProjectionMode } =
    input;
  for (const value of [preferredProjectionMode, defaultProjectionMode])
    if (value !== undefined && !["symlink", "copy"].includes(value))
      return yield* fail("Invalid projection mode");
  if (agentId) {
    if (!agentIds.some((id) => id === agentId)) return yield* fail("Invalid target");
    const { skillDirs, mcpConfigPaths } = pathsFor(agentId);
    if (
      (skillDir !== undefined && !skillDirs.includes(skillDir)) ||
      (mcpConfigPath !== undefined && !mcpConfigPaths.includes(mcpConfigPath))
    )
      return yield* fail("Invalid target");
    if (skillDir) yield* io(() => checkTarget(NodePath.join(skillDir, ".check"), stateDir));
    if (mcpConfigPath) yield* io(() => checkTarget(mcpConfigPath, stateDir));
    if (
      skillDir &&
      (yield* sql<Row>`SELECT target_path FROM skill_sync_states WHERE agent_id=${agentId} AND enabled=1`).some(
        (r) => NodePath.dirname(r.target_path) !== skillDir,
      )
    )
      return yield* fail("Active target");
    if (
      mcpConfigPath &&
      (yield* sql`SELECT 1 FROM mcp_sync_states WHERE agent_id=${agentId} AND enabled=1 AND target_config_path!=${mcpConfigPath}`)
        .length
    )
      return yield* fail("Active target");
    yield* sql`INSERT INTO agent_sync_targets VALUES(${agentId},${skillDir ?? null},${mcpConfigPath ?? null},${skillDir ? 1 : 0},${mcpConfigPath ? 1 : 0},${preferredProjectionMode ?? null},${yield* timestamp})
 ON CONFLICT(agent_id) DO UPDATE SET skill_dir=coalesce(excluded.skill_dir,skill_dir),mcp_config_path=coalesce(excluded.mcp_config_path,mcp_config_path),skill_dir_confirmed=max(skill_dir_confirmed,excluded.skill_dir_confirmed),mcp_config_confirmed=max(mcp_config_confirmed,excluded.mcp_config_confirmed),preferred_projection_mode=coalesce(excluded.preferred_projection_mode,preferred_projection_mode),updated_at=excluded.updated_at`;
  }
  if (defaultProjectionMode)
    yield* sql`UPDATE studio_sync_settings SET setting_value_json=${encodeMode(defaultProjectionMode)},updated_at=${yield* timestamp} WHERE setting_key='default_projection_mode'`;
  return { status: "confirmed" };
});
const targetFor = Effect.fn("StudioSync.targetFor")(function* (agent: string, skill: boolean) {
  const sql = yield* LinxSqlClient;
  const paths = pathsFor(agent);
  const options = skill ? paths.skillDirs : paths.mcpConfigPaths;
  const [row] = yield* sql<Row>`SELECT * FROM agent_sync_targets WHERE agent_id=${agent}`;
  const file =
    options.length === 1
      ? options[0]
      : options.find((p) => p === (skill ? row?.skill_dir : row?.mcp_config_path));
  const [setting] =
    yield* sql<Row>`SELECT setting_value_json FROM studio_sync_settings WHERE setting_key='default_projection_mode'`;
  return {
    file,
    mode: row?.preferred_projection_mode ?? (yield* decodeMode(setting!.setting_value_json)),
    options,
  };
});

const changeSkill = Effect.fn("StudioSync.changeSkill")(function* (input: Row) {
  const sql = yield* LinxSqlClient;
  const { stateDir } = yield* ServerConfig;
  const { agentId: agent, logicalNameKey: key, enabled } = input;
  const [row] =
    yield* sql<Row>`SELECT * FROM skill_active_projections WHERE logical_name_key=${key}`;
  if (
    !row ||
    typeof enabled !== "boolean" ||
    !row.slug ||
    [".", ".."].includes(row.slug) ||
    NodePath.basename(row.slug) !== row.slug
  )
    return yield* fail("Invalid skill");
  const [prior] =
    yield* sql<Row>`SELECT * FROM skill_sync_states WHERE agent_id=${agent} AND logical_name_key=${key} AND enabled=1`;
  if (!enabled && !prior) return { status: "disabled", agentId: agent };
  const target = yield* targetFor(agent, true);
  if (!target.file)
    return {
      status: "path_confirmation_required",
      agentId: agent,
      candidates: yield* io(() => candidates(target.options, true)),
    };
  const file = NodePath.join(target.file, row.slug);
  if (prior && prior.target_path !== file) return yield* fail("Invalid target");
  if (
    (yield* sql`SELECT 1 FROM skill_sync_states WHERE enabled=1 AND target_path=${file} AND (agent_id!=${agent} OR logical_name_key!=${key})`)
      .length
  )
    return yield* fail("SyncContentConflict");
  yield* io(() => checkTarget(file, stateDir));
  const asset: Asset = { type: "skill", agent, key, file };
  const info = yield* io(() => stat(file));
  if (input.reviewedPath !== undefined && (file !== input.reviewedPath || !info?.isDirectory()))
    return yield* fail("SyncContentConflict");
  const managedLink =
    info?.isSymbolicLink() &&
    prior?.projection_mode === "symlink" &&
    (yield* io(
      async () =>
        NodePath.resolve(NodePath.dirname(file), await NodeFSP.readlink(file)) ===
        row.materialized_path,
    ));
  const actual = info && !managedLink ? yield* io(() => digestDirectory(file)) : null;
  if (input.reviewedPath !== undefined && actual !== input.reviewedDigest)
    return yield* fail("SyncContentConflict");
  const markedCopy =
    prior?.projection_mode === "copy" &&
    info?.isDirectory() &&
    (yield* io(async () => {
      try {
        const marker = JSON.parse(
          (await readConfig(NodePath.join(file, ".linx-managed.json"))) ?? "null",
        );
        return marker?.logicalNameKey === key && marker?.dirDigest === prior.projected_digest;
      } catch {
        return false;
      }
    }));
  const owned = managedLink || (markedCopy && actual === prior.projected_digest);
  if (
    info &&
    !owned &&
    (!enabled ||
      (actual !== row.dir_digest && input.conflictResolution !== "overwrite_with_backup"))
  )
    return conflict(agent, actual ?? "changed", row.dir_digest);
  const preferred = input.projectionMode ?? prior?.projection_mode ?? target.mode;
  if (!["symlink", "copy"].includes(preferred)) return yield* fail("Invalid projection mode");
  if (enabled && (yield* io(() => digestDirectory(row.materialized_path))) !== row.dir_digest)
    return yield* fail("Invalid active digest");
  if (
    enabled &&
    owned &&
    prior?.projection_mode === preferred &&
    (managedLink || actual === row.dir_digest) &&
    prior?.projected_digest === row.dir_digest
  )
    return { status: "synced", agentId: agent, projectionMode: preferred };
  if ((info && !managedLink) || (!info && enabled && !prior))
    yield* backup(
      asset,
      enabled ? (prior ? "overwrite_skill" : "takeover_skill") : "uninstall_skill",
    );
  const mode = yield* io(async () => {
    if (info && !managedLink && (await digestDirectory(file)) !== actual)
      throw Error("SyncContentConflict");
    const check = await stat(file);
    if (check?.ino !== info?.ino || check?.dev !== info?.dev) throw Error("SyncContentConflict");
    return project(file, enabled ? row.materialized_path : null, preferred === "symlink");
  });
  yield* sql`INSERT INTO skill_sync_states(logical_name_key,agent_id,enabled,projection_mode,target_path,projected_digest,last_synced_at)
 VALUES(${key},${agent},${enabled ? 1 : 0},${mode},${file},${row.dir_digest},${yield* timestamp})
 ON CONFLICT(logical_name_key,agent_id) DO UPDATE SET enabled=excluded.enabled,projection_mode=excluded.projection_mode,target_path=excluded.target_path,projected_digest=excluded.projected_digest,last_synced_at=excluded.last_synced_at,last_error=NULL`;
  yield* prune(asset);
  return { status: enabled ? "synced" : "disabled", agentId: agent, projectionMode: mode };
});

const visitSkill = Effect.fn("StudioSync.visitSkill")(
  function* (key: string, enabled: boolean) {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const rows =
        yield* sql<Row>`SELECT * FROM skill_sync_states WHERE logical_name_key=${key} AND enabled=1 ORDER BY agent_id`;
      for (const row of rows) {
        const result = yield* toggleSkill({
          logicalNameKey: key,
          agentId: row.agent_id,
          enabled,
          projectionMode: row.projection_mode,
        });
        if (!enabled && result.status !== "disabled") return yield* fail("SyncContentConflict");
      }
    }).pipe(Effect.provideService(LinxSqlClient, sql));
  },
  Effect.mapError((e) => new Error(e.message)),
);
export const refreshSkill = (key: string) => visitSkill(key, true);
export const uninstallSkill = (key: string) => visitSkill(key, false);

const changeMcp = Effect.fn("StudioSync.changeMcp")(function* (input: Row, preview = false) {
  const sql = yield* LinxSqlClient;
  const { stateDir } = yield* ServerConfig;
  const connections = yield* McpConnectionService;
  const { agentId: agent, connectionId: id } = input;
  const enabled = input.enabled ?? true;
  if (typeof enabled !== "boolean") return yield* fail("Invalid enabled flag");
  const [head] =
    yield* sql<Row>`SELECT c.*,r.transport_kind FROM mcp_connections c JOIN mcp_connection_revisions r ON r.connection_id=c.connection_id AND r.revision=c.current_revision WHERE c.connection_id=${id}`;
  if (!head) return yield* fail("Unknown connection");
  const [prior] =
    yield* sql<Row>`SELECT * FROM mcp_sync_states WHERE agent_id=${agent} AND connection_id=${id} AND enabled=1`;
  if (enabled && (head.disabled_at || !compatible(agent, head.transport_kind)))
    return { agentId: agent, status: "incompatible" };
  if (!enabled && !prior) return { agentId: agent, status: "disabled" };
  const target = yield* targetFor(agent, false);
  if (!target.file)
    return {
      status: "path_confirmation_required",
      agentId: agent,
      candidates: yield* io(() => candidates(target.options, false)),
    };
  const file = target.file;
  yield* io(() => checkTarget(file, stateDir));
  const key =
    input.serverKey ??
    input.serverKeys?.[id] ??
    prior?.server_key ??
    head.logical_server_key ??
    head.name;
  if (
    typeof key !== "string" ||
    !key.trim() ||
    (prior && (prior.server_key !== key || prior.target_config_path !== file))
  )
    return yield* fail("Invalid target");
  if (
    (yield* sql`SELECT 1 FROM mcp_sync_states WHERE enabled=1 AND (agent_id=${agent} OR target_config_path=${file}) AND server_key=${key} AND (connection_id!=${id} OR agent_id!=${agent})`)
      .length
  )
    return yield* fail("McpServerKeyCollision");
  const before = yield* io(() => readConfig(file));
  const current = yield* io(async () => (before === null ? {} : parseServers(agent, before)));
  const actual = Object.hasOwn(current, key) ? configDigest(current[key]) : null;
  const config = enabled ? yield* connections.nativeConfig(id) : null;
  const digest = config ? configDigest(config) : null;
  if (
    actual &&
    actual !== prior?.config_digest &&
    (!enabled || (actual !== digest && input.conflictResolution !== "overwrite_with_backup"))
  )
    return conflict(agent, actual, digest ?? "remove");
  const next = yield* io(async () => {
    if (!enabled && !actual) return before;
    const output = patchServer(agent, before ?? "", key, config);
    const parsed = parseServers(agent, output);
    if (
      config
        ? !Object.hasOwn(parsed, key) || configDigest(parsed[key]) !== digest
        : Object.hasOwn(parsed, key)
    )
      throw Error("Config verification failed");
    return output;
  });
  if (preview)
    return {
      agentId: agent,
      serverKey: key,
      action: enabled ? (actual ? "update" : "add") : "remove",
      transportKind: head.transport_kind,
      fields: Object.keys(config ?? {}),
      targetPath: file,
    };
  const asset: Asset = { type: "mcp", agent, key: "__config__", file };
  if (before !== next || (!prior && actual)) {
    yield* backup(asset, enabled ? "write_mcp" : "uninstall_mcp");
    if (before !== next) yield* io(() => writeConfig(file, before, next));
  }
  yield* sql`INSERT INTO mcp_sync_states(connection_id,agent_id,server_key,enabled,last_synced_revision,config_digest,target_config_path,last_synced_at)
 VALUES(${id},${agent},${key},${enabled ? 1 : 0},${head.current_revision},${digest},${file},${yield* timestamp})
 ON CONFLICT(connection_id,agent_id) DO UPDATE SET enabled=excluded.enabled,server_key=excluded.server_key,last_synced_revision=excluded.last_synced_revision,config_digest=excluded.config_digest,target_config_path=excluded.target_config_path,last_synced_at=excluded.last_synced_at,last_error=NULL`;
  yield* prune(asset);
  return { agentId: agent, status: enabled ? "synced" : "disabled", serverKey: key };
});

// SkillPackageService invokes refresh inside its write transaction. Always enter the
// SQLite writer before taking projection locks, including during restore.
const change = Effect.fn("StudioSync.change")(function* <A, E, R>(
  input: Row,
  skill: boolean,
  operation: Effect.Effect<A, E, R>,
) {
  const sql = yield* LinxSqlClient;
  const agent = input.agentId;
  if (!(skill && agent === "common") && !agentIds.some((id) => id === agent))
    return yield* fail("Invalid agent");
  const paths = pathsFor(agent);
  const key = skill ? input.logicalNameKey : input.connectionId;
  return yield* sql.withTransaction(
    withSyncLocks(
      [skill ? "skill:" + key : "mcp:" + key, "agent:" + agent],
      skill ? paths.skillDirs : paths.mcpConfigPaths,
      [encodeKey([agent, skill ? "skill" : "mcp", skill ? key : "__config__"])],
      operation,
    ),
  );
});
const toggle = Effect.fn("StudioSync.toggle")(function* <A, E, R>(
  input: Row,
  skill: boolean,
  operation: (cell: Row) => Effect.Effect<A, E, R>,
) {
  const repair = yield* repairRequest;
  if (!repair) return yield* change(input, skill, operation(input));
  const sql = yield* LinxSqlClient;
  const enabled = skill
    ? yield* sql<Row>`SELECT agent_id,logical_name_key AS id,projection_mode FROM skill_sync_states WHERE enabled=1`
    : yield* sql<Row>`SELECT agent_id,connection_id AS id,server_key FROM mcp_sync_states WHERE enabled=1`;
  const field = skill ? "logicalNameKey" : "connectionId";
  const targets: Row[] =
    input.targets ??
    (input.agentId ? [input] : enabled.map((r) => ({ agentId: r.agent_id, [field]: r.id })));
  if (!Array.isArray(targets)) return yield* fail("Invalid request");
  const results = yield* Effect.forEach(targets, (target) =>
    Effect.gen(function* () {
      const agentId = target?.agentId,
        id = target?.[field];
      const state = enabled.find((r) => r.agent_id === agentId && r.id === id);
      if (!state) return { status: "skipped", agentId: agentId ?? null, [field]: id ?? null };
      const cell = {
        agentId,
        [field]: id,
        enabled: true,
        projectionMode: state.projection_mode,
        serverKey: state.server_key,
        conflictResolution: "overwrite_with_backup",
      };
      const job = withReceipt(
        repair.method,
        repair.input,
        repair.actor,
        encodeKey([id, agentId]),
        change(cell, skill, operation(cell)),
      );
      const result = yield* Effect.result(job);
      if (result._tag === "Failure")
        return {
          agentId,
          [field]: id,
          status: "failed",
          error:
            result.failure instanceof Error && result.failure.message === "IdempotencyConflict"
              ? "IdempotencyConflict"
              : "Sync failed",
        };
      return { ...result.success, [field]: id };
    }),
  );
  return { status: "completed", results };
});
export const toggleSkill = (input: Row) => toggle(input, true, changeSkill);
export const toggleMcp = (input: Row, preview = false) =>
  toggle(input, false, (cell) => changeMcp(cell, preview));
export const confirmTarget = Effect.fn("StudioSync.confirmTarget")(function* (input: Row) {
  const sql = yield* LinxSqlClient;
  return yield* sql.withTransaction(
    withSyncLocks(["agent:" + input.agentId], [], [], changeTarget(input)),
  );
});
