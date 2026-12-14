// @effect-diagnostics-next-line nodeBuiltinImport:off -- Discovery shares native paths and NodeFSP.realpath checks with the Promise-based agent adapters.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Discovery shares native paths and NodeFSP.realpath checks with the Promise-based agent adapters.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { agentIds, configDigest, parseServers, pathsFor } from "../sync/ExternalAgentAdapters.ts";
import { readJson } from "../sync/JsoncConfigPatcher.ts";
import { McpConnectionService } from "./McpConnectionService.ts";

type Source = { sourceAgent: string; sourceLocator: string };
type Config = Record<string, any>;
function sources(projects: string[]): Source[] {
  const all: Source[] = [];
  for (const sourceAgent of agentIds) {
    const files = pathsFor(sourceAgent).mcpConfigPaths;
    for (const sourceLocator of files) all.push({ sourceAgent, sourceLocator });
    if (sourceAgent === "pi" || sourceAgent === "claude_code") {
      const dir =
        sourceAgent === "pi"
          ? NodePath.dirname(files[0]!)
          : NodePath.dirname(pathsFor(sourceAgent).skillDirs[0]!);
      all.push({ sourceAgent, sourceLocator: NodePath.join(dir, "settings.json") });
    }
  }
  for (const root of projects)
    all.push({ sourceAgent: "project", sourceLocator: NodePath.join(root, ".mcp.json") });
  return all;
}

function paste(text: string) {
  if (/^\s*(?:\{|\/)/.test(text)) {
    const data = readJson(text);
    const servers =
      data.mcpServers ??
      (data.command || data.url || data.serverUrl ? { [data.name || "server"]: data } : data);
    return parseServers("claude_code", JSON.stringify({ mcpServers: servers }));
  }
  return parseServers("codex", text);
}

async function load(source: Source, rawText?: string) {
  if (source.sourceAgent === "paste") return paste(rawText!);
  const file = source.sourceLocator;
  if (
    source.sourceAgent === "project" &&
    (await NodeFSP.realpath(file)) !==
      NodePath.join(await NodeFSP.realpath(NodePath.dirname(file)), ".mcp.json")
  )
    throw Error("Invalid project path");
  const info = await NodeFSP.stat(file);
  if (!info.isFile() || info.size > 8 * 1024 * 1024) throw Error("Invalid configuration file");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await NodeFSP.readFile(file));
  return parseServers(source.sourceAgent === "project" ? "claude_code" : source.sourceAgent, text);
}

function describe(c: Config) {
  const stdio = c.command !== undefined;
  const fields = stdio ? c.env : c.headers;
  if (
    typeof (stdio ? c.command : c.url) !== "string" ||
    !(stdio ? c.command : c.url).trim() ||
    !fields ||
    typeof fields !== "object" ||
    Array.isArray(fields) ||
    Object.values(fields).some((v) => typeof v !== "string")
  )
    throw Error("Invalid server");
  return {
    transportKind: stdio ? "stdio" : c.type === "sse" ? "sse" : "streamable_http",
    protectedKeys: Object.keys(fields),
  };
}

function draft(c: Config) {
  const info = describe(c);
  const slots: Config = Object.create(null);
  const stdio = info.transportKind === "stdio";
  for (const key of info.protectedKeys) {
    const value = (stdio ? c.env : c.headers)[key];
    const variable = /^\$\{([A-Za-z_]\w*)\}$/.exec(value);
    slots[key] = variable
      ? { kind: "env_ref", envVarName: variable[1] }
      : { kind: "secret_set", value };
  }
  if (stdio)
    return {
      transportKind: info.transportKind,
      stdioConfig: { command: c.command, args: c.args, cwd: c.cwd },
      envSlots: slots,
    };
  const auth = Object.keys(slots).find((k) => k.toLowerCase() === "authorization");
  const bearer = auth && /^Bearer \$\{([A-Za-z_]\w*)\}$/i.exec(c.headers[auth]);
  if (auth && bearer) delete slots[auth];
  return {
    transportKind: info.transportKind,
    endpointUrl: c.url,
    headerSlots: slots,
    ...(bearer ? { bearerSlot: { kind: "env_ref", envVarName: bearer[1] } } : {}),
  };
}

const pasteSource = { sourceAgent: "paste", sourceLocator: "paste" };
async function scan(files: Source[], rawText?: string) {
  const groups = new Map<
    string,
    Source & {
      serverKey: string;
      sources: Source[];
      status: string;
      transportKind: string;
      protectedKeys: string[];
    }
  >();
  const warnings: string[] = [];
  const keys = new Set<string>();
  for (const source of files) {
    try {
      const servers = await load(source, rawText);
      if (source === pasteSource && !Object.keys(servers).length) throw Error("No servers");
      for (const [serverKey, c] of Object.entries(servers)) {
        try {
          const description = describe(c);
          const digest = serverKey + "\0" + configDigest(c);
          const existing = groups.get(digest);
          if (existing) {
            existing.sources.push(source);
            continue;
          }
          const conflict = keys.has(serverKey);
          if (conflict)
            for (const item of groups.values())
              if (item.serverKey === serverKey) item.status = "conflict";
          keys.add(serverKey);
          groups.set(digest, {
            ...source,
            serverKey,
            ...description,
            sources: [source],
            status: conflict ? "conflict" : "unmanaged",
          });
        } catch {
          warnings.push(source.sourceAgent + ": invalid server");
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        warnings.push(source.sourceAgent + ": invalid configuration");
    }
  }
  return { groups, warnings };
}

export const discoveryCommand = Effect.fn("discoveryCommand")(function* (
  action: string,
  input: any,
) {
  const files = sources(input.includeProjectDirs ?? []);
  const op = action.split(".").at(-1);
  if (op === "parsePaste") {
    const { groups, warnings } = yield* Effect.promise(() => scan([pasteSource], input.rawText));
    return { items: [...groups.values()], warnings };
  }
  const service = yield* McpConnectionService;
  const managed = new Map<string, string>();
  const knownKeys = new Set<string>();
  const connections = yield* service.list();
  const index = Effect.fn("index")(function* (keys: Set<string>) {
    for (const connection of connections) {
      const key = connection.logicalServerKey ?? connection.name;
      if (connection.disabled || !keys.has(key)) continue;
      knownKeys.add(key);
      const loaded = yield* Effect.result(service.nativeConfig(connection.connectionId));
      if (loaded._tag === "Success")
        managed.set(key + "\0" + configDigest(loaded.success), connection.connectionId);
    }
  });
  if (op === "discoverLocal") {
    const { groups, warnings } = yield* Effect.promise(() => scan(files));
    yield* index(new Set([...groups.values()].map((item) => item.serverKey)));
    for (const [key, item] of groups) {
      if (managed.has(key)) item.status = "managed";
      else if (knownKeys.has(item.serverKey)) item.status = "conflict";
    }
    return { items: [...groups.values()], warnings };
  }
  if (op !== "importDiscovered") return { results: [] };
  yield* index(new Set(input.candidates.map((item: Config) => item.serverKey)));
  if (typeof input.rawText === "string") files.push(pasteSource);
  const results = yield* Effect.forEach(input.candidates as Config[], (candidate) =>
    Effect.gen(function* () {
      const { serverKey } = candidate;
      const source = files.find(
        (s) =>
          s.sourceAgent === candidate.sourceAgent && s.sourceLocator === candidate.sourceLocator,
      );
      if (!source) return { serverKey, ok: false, error: "invalid_source" };
      const servers = yield* Effect.tryPromise({
        try: () => load(source, input.rawText),
        catch: () => "source_unavailable" as const,
      });
      if (!Object.hasOwn(servers, serverKey))
        return { serverKey, ok: false, error: "server_missing" };
      const config = servers[serverKey];
      const settings = yield* Effect.try({
        try: () => draft(config),
        catch: () => "invalid_config" as const,
      });
      const identity = serverKey + "\0" + configDigest(config);
      const existing = managed.get(identity);
      if (existing) return { serverKey, ok: true, connectionId: existing, reused: true };
      const result = yield* service.command("save", {
        ...source,
        ...settings,
        name: candidate.overrideName || serverKey,
        logicalServerKey: serverKey,
        skipDiscovery: input.skipDiscovery ?? true,
        clientRequestId: input.clientRequestId + ":" + serverKey + ":" + configDigest(config),
      });
      managed.set(identity, result.connectionId);
      return { serverKey, ok: true, connectionId: result.connectionId };
    }).pipe(
      Effect.orElseSucceed(() => ({
        serverKey: candidate.serverKey,
        ok: false,
        error: "import_failed",
      })),
    ),
  );
  return { results };
});
