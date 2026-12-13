// @effect-diagnostics nodeBuiltinImport:off - Stream the installed CLI without buffering the executable in memory.
import { claudeExpertBuild } from "./ExpertHost.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as Effect from "effect/Effect";

import type { ClaudeAgentSdkQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { suiteContextTools, suiteV2ReferenceTools } from "../linx/expert/ExpertToolkit.ts";
import { expertNativeToolCapability } from "../linx/expert/ExpertNativeTools.ts";

type Server = {
  readonly name: string;
  readonly status: string;
  readonly tools?: readonly { readonly name: string }[] | undefined;
};
export function verifiedClaudeToolkit(servers: readonly Server[], suite: boolean) {
  const server = servers[0];
  if (
    servers.length !== 1 ||
    server?.name !== "t3-code" ||
    server.status !== "connected" ||
    !server.tools
  )
    return false;
  const names = server.tools.map((t) => t.name);
  return (
    names.includes("linx_expert_context") &&
    names.includes("linx_skill_read") &&
    names.every(
      (name) =>
        Object.hasOwn(suiteContextTools, name) ||
        (suite && Object.hasOwn(suiteV2ReferenceTools, name)) ||
        expertNativeToolCapability(name) !== undefined,
    )
  );
}

/** Forward only a single provider credential and its matching endpoint. */
export function claudeExpertAuth(env: NodeJS.ProcessEnv) {
  const endpoint = env.ANTHROPIC_BASE_URL;
  if (endpoint) {
    const url = URL.parse(endpoint);
    if (
      !url ||
      url.username ||
      url.password ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      )
    )
      return;
  }
  const keys = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
  const active = keys.filter((key) => env[key]?.trim());
  const key = active[0];
  if (!key || active.length !== 1 || (endpoint && key === "CLAUDE_CODE_OAUTH_TOKEN")) return;
  return { [key]: env[key]!, ...(endpoint ? { ANTHROPIC_BASE_URL: endpoint } : {}) };
}

/** Construct from an allowlist. SDK presets, launch flags and ambient settings can all add tools. */
export function controlledClaudeOptions(
  base: ClaudeAgentSdkQueryOptions,
  instructions: string,
  home: string,
): ClaudeAgentSdkQueryOptions {
  const auth = claudeExpertAuth(base.env ?? {});
  const server = base.mcpServers?.["t3-code"];
  if (
    !server ||
    server.type !== "http" ||
    !server.headers?.Authorization ||
    !instructions.trim() ||
    !auth
  )
    throw new Error(
      "incompatible: Claude Code requires an isolated API profile and authenticated toolkit.",
    );
  return {
    ...(base.resume === undefined
      ? { sessionId: base.sessionId }
      : {
          resume: base.resume,
          ...(base.resumeSessionAt ? { resumeSessionAt: base.resumeSessionAt } : {}),
        }),
    model: base.model,
    cwd: home,
    ...(base.pathToClaudeCodeExecutable
      ? { pathToClaudeCodeExecutable: base.pathToClaudeCodeExecutable }
      : {}),
    env: {
      PATH: base.env?.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: home + "/.claude",
      ...auth,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    },
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    systemPrompt: instructions,
    permissionMode: "default",
    extraArgs: { bare: null, "disable-slash-commands": null, "system-prompt-snapshot": "off" },
    mcpServers: { "t3-code": server },
    canUseTool: async (name, args, options) =>
      name.startsWith("mcp__t3-code__") && base.canUseTool
        ? base.canUseTool(name, args, options)
        : { behavior: "deny", message: "Only authorized Expert tools are available." },
  };
}

export const verifyClaudeExpertBinary = (file: string, platform: string, arch: string) =>
  Effect.tryPromise({
    try: async () => {
      const build = claudeExpertBuild(platform, arch);
      if (!build) return false;
      const digest = NodeCrypto.createHash("sha256");
      for await (const chunk of NodeFS.createReadStream(file)) digest.update(chunk);
      return digest.digest("hex") === build.sha256;
    },
    catch: () => "binary_unavailable" as const,
  }).pipe(Effect.orElseSucceed(() => false));
