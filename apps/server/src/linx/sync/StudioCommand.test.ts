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
import * as SqlClient from "effect/sql/SqlClient";
import { studioCommand } from "./StudioCommand.ts";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  LinxWsRpcGroup,
  WS_METHODS,
} from "@t3tools/contracts";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import { WorkspaceAssetImport } from "../../assets/WorkspaceAssetImport.ts";
import { SuiteLaunchService } from "../suite/SuiteLaunchService.ts";
import { ExpertDefinitionService } from "../expert/ExpertDefinitionService.ts";
import { LinxLaunchService } from "../thread/LinxLaunchService.ts";
import { studioLayer, ExpertRpcActor } from "../rpc.ts";
const isJson = Schema.is(Schema.Json);
const studioPerfEnabled = process.env.RUN_STUDIO_PERF === "1";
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
const actor = {
  actor: "manager",
  environmentId: "fixture",
  canReadProjectFiles: true,
  canManageExperts: true,
};
const run = Effect.fn("Studio.test")(function* (
  name: string,
  input: Record<string, unknown>,
  write = true,
) {
  const db = yield* LinxSqlClient;
  return yield* studioCommand(
    "linx." + name,
    { environmentId: "fixture", clientRequestId: name, ...input },
    actor,
    write,
  ).pipe(Effect.provideService(SqlClient.SqlClient, db));
});
it.effect("imports matching local sources once, distributes and rejects unrelated projects", () =>
  Effect.gen(function* () {
    const db = yield* LinxSqlClient;
    yield* db`CREATE TABLE projection_projects(workspace_root TEXT,deleted_at TEXT,archived_at TEXT)`;
    yield* db`INSERT INTO projection_projects VALUES(${home},NULL,NULL)`;
    expect(
      yield* Effect.isFailure(run("skills.discoverLocal", { includeProjectDirs: ["/"] }, false)),
    ).toBe(true);
    expect(
      yield* Effect.isFailure(run("skills.syncMatrix", { environmentId: "other" }, false)),
    ).toBe(true);
    const path = NodePath.join(home, "skills", "demo");
    yield* Effect.promise(async () => {
      for (const dir of [path, NodePath.join(home, ".agents", "skills", "demo")]) {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(dir, "SKILL.md"),
          "---\nname: demo\ndescription: Demo skill\n---\nContent\n",
        );
      }
    });
    const scan = yield* run("skills.discoverLocal", {}, false);
    expect(scan.groups).toHaveLength(1);
    expect(scan.groups[0].sources).toHaveLength(2);
    const payload = {
      items: [{ path, dirDigest: scan.groups[0].dirDigest }, { path: home }],
      syncToAgents: ["codex"],
    };
    const first = yield* run("skills.importBatch", payload);
    expect(first.results[0].syncResults[0].status).toBe("synced");
    expect(first.results[1].error).toBe("invalid_source");
    expect((yield* run("skills.importBatch", payload)).results[0]).toEqual(first.results[0]);
    expect((yield* run("skills.syncMatrix", {}, false)).rows).toHaveLength(1);
    expect((yield* run("skills.discoverLocal", {}, false)).groups).toHaveLength(0);
  }).pipe(Effect.provide(services())),
);
it.effect("disables a pending connection and removes its managed entry without spawning it", () =>
  Effect.gen(function* () {
    const saved = yield* run("connections.save", {
      name: "demo",
      transportKind: "stdio",
      stdioConfig: { command: "never-start", args: [] },
      skipDiscovery: true,
    });
    const connectionId = saved.connectionId;
    expect(
      (yield* run("mcp.toggleSync", { connectionId, agentId: "claude_code", enabled: true }))
        .status,
    ).toBe("synced");
    yield* run("connections.disable", { connectionId, expectedRevision: 1 });
    const file = yield* Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(home, ".claude.json"), "utf8"),
    );
    expect(file).not.toContain("never-start");
  }).pipe(Effect.provide(services())),
);
it.effect(
  "encodes Studio responses through the production RPC layer and refuses a mismatched environment",
  () => {
    const deps = Layer.mergeAll(
      services(),
      Layer.mock(WorkspaceAssetImport)({}),
      Layer.mock(SuiteLaunchService)({}),
      Layer.mock(ExpertDefinitionService)({}),
      Layer.mock(LinxLaunchService)({}),
    );
    const db = Layer.effect(
      SqlClient.SqlClient,
      Effect.map(LinxSqlClient, (sql) => sql),
    ).pipe(Layer.provideMerge(deps));
    return Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(LinxWsRpcGroup);
      const input = { environmentId: actor.environmentId, clientRequestId: "targets" };
      const result = yield* client[WS_METHODS.linxSyncTargetsList](input);
      expect(isJson(result)).toBe(true);
      expect(
        yield* Effect.isFailure(
          client[WS_METHODS.linxSyncTargetsList]({ ...input, environmentId: "offline" }),
        ),
      ).toBe(true);
      const saved = yield* client[WS_METHODS.linxConnectionsSave]({
        ...input,
        clientRequestId: "save",
        name: "test",
        transportKind: "stdio",
        stdioConfig: { command: "never-start", args: [] },
        skipDiscovery: true,
      });
      expect(saved.discoveryStatus).toBe("pending");
      const matrix = yield* client[WS_METHODS.linxMcpSyncMatrix](input);
      expect(isJson(matrix)).toBe(true);
    }).pipe(
      Effect.provideService(ExpertRpcActor, actor),
      Effect.provide(
        Layer.merge(
          studioLayer.pipe(Layer.provide(db), Layer.provide(NodeServices.layer)),
          RpcAuthorization.layer([AuthProvidersManageScope, AuthOrchestrationReadScope]),
        ),
      ),
    );
  },
);

// oxlint-disable t3code/no-wall-clock-in-tests -- Opt-in Studio performance budget measurement uses real elapsed time.
it.live.skipIf(!studioPerfEnabled)(
  "measures five-agent discovery and real single-cell writes under the Studio load budget",
  () =>
    Effect.gen(function* () {
      const paths = [
        "skills",
        ".codex/skills",
        ".pi/agent/skills",
        ".omp/agent/skills",
        ".gemini/config/skills",
      ];
      const configs = [
        ".claude.json",
        ".codex/config.toml",
        ".pi/agent/mcp.json",
        ".omp/agent/mcp.json",
        ".gemini/config/mcp_config.json",
      ];
      vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
      yield* Effect.promise(async () => {
        for (const [index, dir] of paths.entries()) {
          for (let j = 0; j < 20; j++) {
            const name = "fixture-" + (index * 20 + j);
            const dest = NodePath.join(home, dir, name);
            await NodeFSP.mkdir(dest, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(dest, "SKILL.md"),
              "---\nname: " + name + "\ndescription: Performance sample\n---\nContent\n",
            );
          }
          const servers = Array.from({ length: 10 }, (_, j) => "fixture" + (index * 10 + j));
          const text =
            index === 1
              ? servers
                  .map((key) => "[mcp_servers." + key + ']\ncommand="echo"\nargs=[]\n')
                  .join("\n")
              : JSON.stringify({
                  mcpServers: Object.fromEntries(
                    servers.map((key) => [key, { command: "echo", args: [] }]),
                  ),
                });
          await NodeFSP.writeFile(NodePath.join(home, configs[index]!), text);
        }
      });
      const scan: number[] = [],
        link: number[] = [],
        config: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const skills = yield* run("skills.discoverLocal", {}, false);
        const mcp = yield* run("mcp.discoverLocal", {}, false);
        scan.push(performance.now() - start);
        expect(skills.groups).toHaveLength(100);
        expect(mcp.items).toHaveLength(50);
      }
      const adopted = yield* run("skills.importBatch", {
        items: [{ path: NodePath.join(home, "skills", "fixture-0") }],
      });
      const saved = yield* run("connections.save", {
        name: "performance",
        transportKind: "stdio",
        stdioConfig: { command: "never-start", args: [] },
        skipDiscovery: true,
      });
      for (let i = 0; i < 20; i++) {
        const input = { agentId: "codex", enabled: i % 2 === 0 };
        const start = performance.now();
        const skill = yield* run("skills.toggleSync", {
          ...input,
          logicalNameKey: adopted.results[0].logicalNameKey,
          clientRequestId: "s" + i,
        });
        const middle = performance.now();
        const mcp = yield* run("mcp.toggleSync", {
          ...input,
          connectionId: saved.connectionId,
          clientRequestId: "m" + i,
        });
        link.push(middle - start);
        config.push(performance.now() - middle);
        expect(skill.status).toBe(input.enabled ? "synced" : "disabled");
        expect(mcp.status).toBe(skill.status);
      }
      const stats = (samples: number[]) => {
        const sorted = samples.toSorted((a, b) => a - b);
        return { p50: sorted[9]!, p95: sorted[18]!, max: sorted[19]! };
      };
      yield* Effect.logInfo("Studio timings (ms)", {
        scan: stats(scan),
        link: stats(link),
        config: stats(config),
      });
      expect(stats(scan).p95).toBeLessThanOrEqual(800);
      expect(stats(link).max).toBeLessThanOrEqual(200);
      expect(stats(config).max).toBeLessThanOrEqual(200);
    }).pipe(Effect.provide(services())),
);
// oxlint-enable t3code/no-wall-clock-in-tests
