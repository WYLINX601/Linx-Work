// @effect-diagnostics nodeBuiltinImport:off - Pure native config adapters use host paths and SHA-256.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { patchJson, readJson } from "./JsoncConfigPatcher.ts";
import { patchToml, readToml } from "./TomlConfigPatcher.ts";

export const agentIds = ["claude_code", "codex", "pi", "oh_my_pi", "antigravity"] as const;

export function pathsFor(agentId: string) {
  const home = NodeOS.homedir(),
    env = process.env;
  const pi = env.PI_CODING_AGENT_DIR || NodePath.join(home, ".pi/agent");
  const paths = (dirs: string[], file: string, extra: string[] = []) => ({
    skillDirs: [...new Set([...dirs.map((d) => NodePath.join(d, "skills")), ...extra])],
    mcpConfigPaths: [...new Set(dirs.map((d) => NodePath.join(d, file)))],
  });
  switch (agentId) {
    // Opt-in shared Skill target. Keep it out of the external Agent matrix.
    case "common":
      return { skillDirs: [NodePath.join(home, ".agents", "skills")], mcpConfigPaths: [] };
    case "claude_code":
      return {
        skillDirs: [
          NodePath.join(env.CLAUDE_CONFIG_DIR || NodePath.join(home, ".claude"), "skills"),
        ],
        mcpConfigPaths: [NodePath.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json")],
      };
    case "codex":
      return paths([env.CODEX_HOME || NodePath.join(home, ".codex")], "config.toml");
    case "pi":
      return paths([pi], "mcp.json");
    case "oh_my_pi": {
      const omp = env.PI_CODING_AGENT_DIR || env.PI_CONFIG_DIR || NodePath.join(home, ".omp/agent");
      return {
        ...paths([omp], "mcp.json", [
          NodePath.join(omp, "managed-skills"),
          NodePath.join(pi, "skills"),
        ]),
        mcpConfigPaths: [
          ...new Set([
            NodePath.join(omp, "mcp.json"),
            NodePath.join(home, ".omp/mcp.json"),
            NodePath.join(pi, "mcp.json"),
          ]),
        ],
      };
    }
    case "antigravity":
      return paths(
        ["config", "antigravity", "antigravity-cli"].map((d) => NodePath.join(home, ".gemini", d)),
        "mcp_config.json",
        [NodePath.join(home, ".gemini/skills")],
      );
    default:
      throw Error("Unknown agent");
  }
}

type Config = Record<string, any>;
const object = (v: any) => v !== null && typeof v === "object" && !Array.isArray(v);
function raw(agent: string, text: string): Config {
  pathsFor(agent);
  const servers = agent === "codex" ? readToml(text).mcp_servers : readJson(text).mcpServers;
  if (servers !== undefined && !object(servers)) throw Error("Invalid MCP servers");
  return servers ?? {};
}

function normalize(c: Config): Config {
  if (!object(c)) throw Error("Invalid MCP configuration");
  if (c.command !== undefined)
    return {
      command: c.command,
      args: c.args ?? [],
      ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
      env: c.env ?? {},
    };
  const headers = { ...c.http_headers, ...c.headers };
  for (const [key, name] of Object.entries(c.env_http_headers ?? {}))
    headers[key] = "${" + name + "}";
  if (c.bearer_token_env_var) headers.Authorization = "Bearer ${" + c.bearer_token_env_var + "}";
  return {
    type: (c.type ?? c.transportKind ?? c.kind) === "sse" ? "sse" : "http",
    url: c.serverUrl ?? c.url ?? c.endpointUrl,
    headers,
  };
}
export function parseServers(agentId: string, text: string): Config {
  return Object.fromEntries(
    Object.entries(raw(agentId, text)).map(([key, c]) => [key, normalize(c)]),
  );
}

function encode(agent: string, c: Config): Config {
  const v = normalize(c);
  if (v.command !== undefined) return v;
  if (v.type === "sse" && agent !== "claude_code" && agent !== "oh_my_pi")
    throw Error("Unsupported SSE transport");
  if (agent === "antigravity") return { serverUrl: v.url, headers: v.headers };
  if (agent !== "codex") return v;
  const result: Config = { url: v.url };
  for (const [key, value] of Object.entries<string>(v.headers)) {
    const auth = key.toLowerCase() === "authorization";
    const match = (auth ? /^(?:Bearer )?\$\{(\w+)\}$/i : /^\$\{(\w+)\}$/).exec(value);
    if (match && auth) result.bearer_token_env_var = match[1];
    else if (match) (result.env_http_headers ??= {})[key] = match[1];
    else (result.http_headers ??= {})[key] = value;
  }
  return result;
}

export function patchServer(
  agentId: string,
  text: string,
  serverKey: string,
  config: Record<string, unknown> | null,
): string {
  if (!serverKey || ["__proto__", "prototype", "constructor"].includes(serverKey))
    throw Error("Invalid server key");
  if (config && agentId === "pi" && !/^[A-Za-z0-9_-]+$/.test(serverKey))
    throw Error("Pi server key requires mapping");
  const servers = raw(agentId, text || (agentId === "codex" ? "" : "{}"));
  if (!config && !Object.hasOwn(servers, serverKey)) return text;
  const extensions = { ...servers[serverKey] };
  for (const field of [
    "command",
    "args",
    "cwd",
    "env",
    "url",
    "type",
    "serverUrl",
    "headers",
    "http_headers",
    "env_http_headers",
    "bearer_token_env_var",
  ])
    delete extensions[field];
  if (agentId === "oh_my_pi") {
    delete extensions.exposure;
    delete extensions.toolExposure;
  }
  const next = config ? { ...extensions, ...encode(agentId, config) } : null;
  return (agentId === "codex" ? patchToml : patchJson)(text, serverKey, next);
}

export function configDigest(config: any): string {
  const c = normalize(config);
  const ir =
    c.command !== undefined
      ? { kind: "stdio", ...c, cwd: c.cwd ?? null }
      : { kind: c.type === "sse" ? "sse" : "streamable_http", url: c.url, headers: c.headers };
  const json = JSON.stringify(ir, (_, v) =>
    object(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return NodeCrypto.createHash("sha256")
    .update("linx-mcp-config-digest/1\0" + json)
    .digest("hex");
}
