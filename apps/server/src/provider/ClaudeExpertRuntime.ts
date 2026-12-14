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

const CLAUDE_AUTH_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

function parseValidClaudeModelCapabilities(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

type ClaudeExpertAuthEnv = {
  readonly ANTHROPIC_API_KEY?: string;
  readonly ANTHROPIC_AUTH_TOKEN?: string;
  readonly CLAUDE_CODE_OAUTH_TOKEN?: string;
  readonly ANTHROPIC_BASE_URL?: string;
};

type ClaudeExpertRuntimeEnv = ClaudeExpertAuthEnv & {
  readonly CLAUDE_CODE_MODEL_CAPABILITIES?: string;
};

/** Forward only a single provider credential and its matching endpoint. */
export function claudeExpertAuth(env: NodeJS.ProcessEnv): ClaudeExpertAuthEnv | undefined {
  const endpoint = env.ANTHROPIC_BASE_URL?.trim();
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
  const active = CLAUDE_AUTH_KEYS.filter((key) => env[key]?.trim());
  const key = active[0];
  if (!key || active.length !== 1 || (endpoint && key === "CLAUDE_CODE_OAUTH_TOKEN")) return;
  return { [key]: env[key]!, ...(endpoint ? { ANTHROPIC_BASE_URL: endpoint } : {}) };
}

/** Resolve Expert credentials from processEnv first; fall back to settingsEnv only when processEnv has no auth key. */
export function resolveClaudeExpertAuth(
  processEnv: NodeJS.ProcessEnv,
  settingsEnv?: Readonly<Record<string, unknown>>,
): ClaudeExpertAuthEnv | undefined {
  if (CLAUDE_AUTH_KEYS.some((key) => Boolean(processEnv[key]?.trim()))) {
    return claudeExpertAuth(processEnv);
  }
  if (!settingsEnv) return undefined;
  return claudeExpertAuth({
    ANTHROPIC_API_KEY:
      typeof settingsEnv.ANTHROPIC_API_KEY === "string" ? settingsEnv.ANTHROPIC_API_KEY : undefined,
    ANTHROPIC_AUTH_TOKEN:
      typeof settingsEnv.ANTHROPIC_AUTH_TOKEN === "string"
        ? settingsEnv.ANTHROPIC_AUTH_TOKEN
        : undefined,
    CLAUDE_CODE_OAUTH_TOKEN:
      typeof settingsEnv.CLAUDE_CODE_OAUTH_TOKEN === "string"
        ? settingsEnv.CLAUDE_CODE_OAUTH_TOKEN
        : undefined,
    ANTHROPIC_BASE_URL:
      typeof settingsEnv.ANTHROPIC_BASE_URL === "string"
        ? settingsEnv.ANTHROPIC_BASE_URL
        : undefined,
  });
}

/** Resolve Expert credentials plus validated CLAUDE_CODE_MODEL_CAPABILITIES JSON object if present. */
export function resolveClaudeExpertEnv(
  processEnv: NodeJS.ProcessEnv,
  settingsEnv?: Readonly<Record<string, unknown>>,
): ClaudeExpertRuntimeEnv | undefined {
  const auth = resolveClaudeExpertAuth(processEnv, settingsEnv);
  if (!auth) return undefined;
  const rawCaps =
    processEnv.CLAUDE_CODE_MODEL_CAPABILITIES !== undefined
      ? processEnv.CLAUDE_CODE_MODEL_CAPABILITIES
      : settingsEnv?.CLAUDE_CODE_MODEL_CAPABILITIES;
  const caps = parseValidClaudeModelCapabilities(rawCaps);
  return {
    ...auth,
    ...(caps ? { CLAUDE_CODE_MODEL_CAPABILITIES: caps } : {}),
  };
}

/** Construct from an allowlist. SDK presets, launch flags and ambient settings can all add tools. */
export function controlledClaudeOptions(
  base: ClaudeAgentSdkQueryOptions,
  instructions: string,
  home: string,
  options: {
    /** Set only after the server admitted native execution for this thread. */
    readonly nativeExecution?: boolean;
    /** The verified project/worktree directory. A Toolkit-only Expert stays in `home`. */
    readonly cwd?: string;
    /** A provider-sensitive path predicate; matching tools are denied even in native mode. */
    readonly denyPath?: (path: string) => boolean;
  } = {},
): ClaudeAgentSdkQueryOptions {
  const auth = claudeExpertAuth(base.env ?? {});
  const caps = parseValidClaudeModelCapabilities(base.env?.CLAUDE_CODE_MODEL_CAPABILITIES);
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
  const native = options.nativeExecution === true;
  const claudeEnv = {
    PATH: base.env?.PATH,
    HOME: home,
    CLAUDE_CONFIG_DIR: home + "/.claude",
    ...auth,
    ...(caps ? { CLAUDE_CODE_MODEL_CAPABILITIES: caps } : {}),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  };
  return {
    ...(base.resume === undefined
      ? { sessionId: base.sessionId }
      : {
          resume: base.resume,
          ...(base.resumeSessionAt ? { resumeSessionAt: base.resumeSessionAt } : {}),
        }),
    model: base.model,
    ...(base.effort === undefined ? {} : { effort: base.effort }),
    cwd: native ? (options.cwd ?? base.cwd ?? home) : home,
    ...(base.pathToClaudeCodeExecutable
      ? { pathToClaudeCodeExecutable: base.pathToClaudeCodeExecutable }
      : {}),
    env: claudeEnv,
    tools: native ? (base.tools ?? []) : [],
    settingSources: [],
    strictMcpConfig: true,
    systemPrompt: instructions,
    permissionMode: native ? (base.permissionMode ?? "default") : "default",
    extraArgs: { bare: null, "disable-slash-commands": null, "system-prompt-snapshot": "off" },
    mcpServers: { "t3-code": server },
    ...(native && base.allowedTools !== undefined ? { allowedTools: base.allowedTools } : {}),
    ...(native && base.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true as const }
      : {}),
    canUseTool: async (name, args, callbackOptions) => {
      if (native) {
        if (!name.startsWith("mcp__t3-code__") && options.denyPath?.(String(args))) {
          return { behavior: "deny", message: "That path is outside this Expert's profile." };
        }
        if (base.canUseTool) return base.canUseTool(name, args, callbackOptions);
        return name.startsWith("mcp__t3-code__")
          ? { behavior: "allow", updatedInput: args, toolUseID: callbackOptions.toolUseID }
          : { behavior: "deny", message: "Only authorized Expert tools are available." };
      }
      return name.startsWith("mcp__t3-code__") && base.canUseTool
        ? base.canUseTool(name, args, callbackOptions)
        : { behavior: "deny", message: "Only authorized Expert tools are available." };
    },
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

/**
 * The SDK puts the CLI's auth in `options.env`; its Bash tool inherits that environment unless the
 * CLI scrubs it. Until a live W0 run proves the installed CLI does, native Claude execution stays
 * closed. This is deliberately independent of the admission manifest: passing W0 requires both.
 */
export const claudeNativeExecutionEnvironmentSafe = (
  env: Readonly<Record<string, string | undefined>>,
) =>
  CLAUDE_AUTH_KEYS.every((key) => (env[key] ?? "").trim().length === 0) &&
  env.ENABLE_TOOL_SEARCH !== "true" &&
  (env.CLAUDE_CONFIG_DIR ?? "").length > 0;
