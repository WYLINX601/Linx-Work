// @effect-diagnostics nodeBuiltinImport:off - Canonical paths must follow the host filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { ExpertMutationActor } from "../expert/ExpertDefinitionService.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { McpConnectionService } from "../mcp/McpConnectionService.ts";
import { remoteCommand } from "../skill/RemoteSkillCatalogService.ts";
import { discoveryCommand } from "../mcp/McpConfigDiscoveryService.ts";
import { agentIds, pathsFor } from "./ExternalAgentAdapters.ts";
import { matrix, backups } from "./SyncHealthDiagnosticsService.ts";
import { confirmTarget, listTargets, toggleSkill, toggleMcp } from "./StudioSyncService.ts";
import { withReceipt } from "./SyncLocks.ts";

class StudioError extends Schema.TaggedError<StudioError>()("StudioError", {
  message: Schema.String,
}) {}
type Input = Record<string, any>;
const messages = new Set([
  "IdempotencyConflict",
  "SyncContentConflict",
  "McpServerKeyCollision",
  "SkillLogicalNameConflict",
  "RemoteSourceUnavailable",
  "Invalid target",
  "Project access denied",
  "Invalid request",
  "Connection changed",
  "Upstream changed, review again",
]);
export function studioError(error: unknown) {
  return error instanceof Error && messages.has(error.message)
    ? error.message
    : "Studio operation failed";
}
const denied = () => Effect.fail(new StudioError({ message: "Project access denied" }));
const projects = Effect.fn("Studio.projects")(function* (
  actor: ExpertMutationActor,
  dirs: string[],
) {
  if (!dirs.length) return [];
  if (!actor.canReadProjectFiles) return yield* denied();
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    workspace_root: string;
  }>`SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL`;
  const roots = yield* Effect.promise(() =>
    Promise.all(rows.map((r) => NodeFSP.realpath(r.workspace_root).catch(() => null))),
  );
  return yield* Effect.forEach(dirs, (dir) =>
    Effect.tryPromise({
      try: async () => {
        const canonical = await NodeFSP.realpath(dir);
        if (
          !NodePath.isAbsolute(dir) ||
          !roots.some((root) => {
            if (!root) return false;
            const rel = NodePath.relative(root, canonical);
            return (
              !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + NodePath.sep)
            );
          })
        )
          throw new StudioError({ message: "Project access denied" });
        return canonical;
      },
      catch: () => new StudioError({ message: "Project access denied" }),
    }),
  );
});
const isolated = <A, E, R>(job: Effect.Effect<A, E, R>) =>
  Effect.catch(job, (e) => Effect.succeed({ status: "failed", error: studioError(e) }));
const dispatch = Effect.fn("Studio.dispatch")(function* (
  method: string,
  input: Input,
  actor: ExpertMutationActor,
) {
  const [, domain, ...parts] = method.split(".");
  const action = parts.join(".");
  const skill = domain === "skills";
  const sql = yield* LinxSqlClient;
  const skills = yield* SkillPackageService;
  const connections = yield* McpConnectionService;
  const dirs = yield* projects(actor, input.includeProjectDirs ?? []);
  if (action === "syncMatrix") return yield* matrix(skill);
  if (action === "targets.list") return yield* listTargets;
  if (action === "targets.confirm") return yield* confirmTarget(input);
  if (action.startsWith("backups.")) return yield* backups(action, input);
  if (action === "getConflictDiff") {
    const data = yield* matrix(!!input.logicalNameKey);
    const row = data.rows.find((r: Input) =>
      input.logicalNameKey
        ? r.logicalNameKey === input.logicalNameKey
        : r.connectionId === input.connectionId,
    );
    return {
      current: row?.cells.find((c: Input) => c.agentId === input.agentId) ?? null,
      desired: row?.dirDigest ?? row?.transportKind ?? null,
    };
  }
  if (
    action === "toggleSync" ||
    action === "resync" ||
    action === "previewWriteback" ||
    action === "batchToggleSync"
  ) {
    const toggle = Effect.fn("Studio.toggle")(function* (item: Input) {
      if (skill) return yield* toggleSkill(item);
      return yield* toggleMcp(item, action === "previewWriteback");
    });
    if (action !== "batchToggleSync")
      return yield* toggle(action === "resync" ? { ...input, enabled: true } : input);
    const keys = skill ? input.logicalNameKeys : input.connectionIds;
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string"))
      return yield* new StudioError({ message: "Invalid request" });
    return {
      results: yield* Effect.forEach(keys, (key) =>
        isolated(
          withReceipt(
            method,
            input,
            actor,
            "toggle:" + key,
            toggle({ ...input, [skill ? "logicalNameKey" : "connectionId"]: key }),
          ),
        ),
      ),
    };
  }
  if (domain === "connections") {
    if (action === "disable" && input.uninstallExternal !== false) {
      const [head] = yield* sql<{
        current_revision: number;
      }>`SELECT current_revision FROM mcp_connections WHERE connection_id=${input.connectionId}`;
      if (!head || head.current_revision !== input.expectedRevision)
        return yield* new StudioError({ message: "Connection changed" });
      const states = yield* sql<{
        agent_id: string;
      }>`SELECT agent_id FROM mcp_sync_states WHERE enabled=1 AND connection_id=${input.connectionId}`;
      for (const state of states) {
        const result = yield* toggleMcp({
          connectionId: input.connectionId,
          agentId: state.agent_id,
          enabled: false,
        });
        if (result.status !== "disabled")
          return yield* new StudioError({ message: "SyncContentConflict" });
      }
    }
    return yield* connections.command(action, input);
  }
  if (domain === "mcp")
    return yield* discoveryCommand(action, { ...input, includeProjectDirs: dirs });
  const distribute = Effect.fn("Studio.distribute")(function* (result: Input, targets: string[]) {
    if (!result.ref) return result;
    const logicalNameKey = result.logicalNameKey;

    const syncResults = yield* Effect.forEach([...new Set(targets)], (agentId) =>
      isolated(toggleSkill({ agentId, logicalNameKey, enabled: true })),
    );
    return { ...result, syncResults };
  });
  if (action.startsWith("remote") || action === "checkUpdates" || action === "applyUpdate") {
    const result = yield* remoteCommand(action, input);
    return action === "remoteInstall" || action === "applyUpdate"
      ? yield* distribute(result, input.syncToAgents ?? [])
      : result;
  }
  if (action === "discoverLocal" || action === "importBatch") {
    const skillDirs = agentIds.flatMap((agentId) =>
      pathsFor(agentId).skillDirs.map((path) => ({ path, agentId })),
    );
    const scan = yield* skills.command("discoverLocal", {
      skillDirs,
      includeProjectDirs: dirs.flatMap((d) => [
        d,
        NodePath.join(d, ".agents", "skills"),
        NodePath.join(d, ".claude", "skills"),
      ]),
    });
    if (action === "discoverLocal") return scan;
    if (!Array.isArray(input.items)) return yield* new StudioError({ message: "Invalid request" });
    const results = [];
    for (const [index, item] of input.items.entries()) {
      const job = Effect.gen(function* () {
        const candidate = scan.groups.find(
          (g: Input) =>
            g.sources.some((s: Input) => s.path === item.path) &&
            (!item.dirDigest || item.dirDigest === g.dirDigest),
        );
        if (!candidate) return { error: "invalid_source" };
        const source = candidate.sources.find((s: Input) => s.path === item.path);
        const batch = yield* skills.command("importBatch", {
          items: [
            {
              path: item.path,
              name: item.name,
              version: item.version,
              newName: item.newName,
              conflictResolution: item.conflictResolution,
              sourceAgent: source.agentId,
              sourceLocator: item.path,
              sourceKind: source.scope === "global" ? "external_agent" : "local_import",
            },
          ],
        });
        return yield* distribute(
          batch.results[0],
          input.takeoverMatchingAgents
            ? candidate.sources
                .filter((s: Input) => s.scope === "global")
                .map((s: Input) => s.agentId)
            : (item.syncToAgents ?? input.syncToAgents ?? []),
        );
      });
      results.push(yield* isolated(withReceipt(method, input, actor, "import:" + index, job)));
    }
    return { results };
  }
  const result = yield* skills.command(action, input);
  return action === "update" && !input.dryRunPreview ? yield* distribute(result, []) : result;
});
export function studioCommand(
  method: string,
  input: Input,
  actor: ExpertMutationActor,
  write: boolean,
) {
  if (actor.environmentId !== input.environmentId || (write && !actor.canManageExperts))
    return denied();
  const job = dispatch(method, input, actor);
  return write && !method.endsWith(".batchToggleSync") && method !== "linx.skills.importBatch"
    ? withReceipt(method, input, actor, "__single__", job)
    : job;
}
