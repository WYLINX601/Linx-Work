// oxlint-disable-next-line effecttsgo/node-builtin-import -- Normalize and confine local Codex catalog paths against CODEX_HOME.
import * as NodePath from "node:path";
import { parse as parseToml } from "smol-toml";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type { CodexEffectiveRuntime } from "./CodexManagedRuntime.ts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import { SuiteV2ExecutionRefused } from "../linx/suite/SuiteV2ExecutionPolicy.ts";

export { supportsCodexExpert } from "./ExpertHost.ts";

export interface CodexExpertGatewayConfig {
  readonly openaiBaseUrl?: string;
  readonly modelCatalogJson?: string;
}

const TOP_LEVEL_TOML_KEYS = new Set(["openai_base_url", "model_catalog_json"]);

function readTomlBasicString(
  source: string,
  start: number,
): { readonly value: string; readonly end: number } | undefined {
  let out = "";
  let index = start;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === '"') return { value: out, end: index + 1 };
    if (ch === "\n" || ch === "\r") return undefined;
    if (ch === "\\") {
      const next = source[index + 1];
      if (next === undefined) return undefined;
      switch (next) {
        case "b":
          out += "\b";
          index += 2;
          break;
        case "t":
          out += "\t";
          index += 2;
          break;
        case "n":
          out += "\n";
          index += 2;
          break;
        case "f":
          out += "\f";
          index += 2;
          break;
        case "r":
          out += "\r";
          index += 2;
          break;
        case '"':
          out += '"';
          index += 2;
          break;
        case "\\":
          out += "\\";
          index += 2;
          break;
        case "u":
        case "U": {
          const hexLen = next === "u" ? 4 : 8;
          const hex = source.slice(index + 2, index + 2 + hexLen);
          if (hex.length !== hexLen || !/^[0-9a-fA-F]+$/.test(hex)) return undefined;
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
            return undefined;
          }
          out += String.fromCodePoint(codePoint);
          index += 2 + hexLen;
          break;
        }
        default:
          return undefined;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return undefined;
}

function readTomlLiteralString(
  source: string,
  start: number,
): { readonly value: string; readonly end: number } | undefined {
  let index = start;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === "'") return { value: source.slice(start, index), end: index + 1 };
    if (ch === "\n" || ch === "\r") return undefined;
    index += 1;
  }
  return undefined;
}

function skipTomlCommentOrLineEnd(source: string, start: number): number | undefined {
  let index = start;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === " " || ch === "\t") {
      index += 1;
      continue;
    }
    if (ch === "#") {
      while (index < source.length && source[index] !== "\n") index += 1;
      return index;
    }
    if (ch === "\r" || ch === "\n") return index;
    return undefined;
  }
  return index;
}

function skipTomlStatementValue(source: string, start: number): number {
  let index = start;
  let depth = 0;
  while (index < source.length) {
    const ch = source[index]!;
    if (source.startsWith('"""', index)) {
      index += 3;
      while (index < source.length && !source.startsWith('"""', index)) {
        if (source[index] === "\\" && index + 1 < source.length) index += 2;
        else index += 1;
      }
      index = Math.min(source.length, index + 3);
      continue;
    }
    if (source.startsWith("'''", index)) {
      index += 3;
      while (index < source.length && !source.startsWith("'''", index)) index += 1;
      index = Math.min(source.length, index + 3);
      continue;
    }
    if (ch === '"') {
      const parsed = readTomlBasicString(source, index + 1);
      if (!parsed) {
        while (index < source.length && source[index] !== "\n") index += 1;
        return index;
      }
      index = parsed.end;
      continue;
    }
    if (ch === "'") {
      const parsed = readTomlLiteralString(source, index + 1);
      if (!parsed) {
        while (index < source.length && source[index] !== "\n") index += 1;
        return index;
      }
      index = parsed.end;
      continue;
    }
    if (ch === "#") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if ((ch === "]" || ch === "}") && depth > 0) {
      depth -= 1;
      index += 1;
      continue;
    }
    if ((ch === "\n" || ch === "\r") && depth === 0) {
      return index;
    }
    index += 1;
  }
  return index;
}

function parseTopLevelTomlStrings(raw: string): ReadonlyMap<string, string> {
  const source = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const result = new Map<string, string>();
  let index = 0;
  while (index < source.length) {
    while (
      index < source.length &&
      (source[index] === " " ||
        source[index] === "\t" ||
        source[index] === "\r" ||
        source[index] === "\n")
    ) {
      index += 1;
    }
    if (index >= source.length) break;
    const ch = source[index]!;
    if (ch === "#") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    // Stop at the first [section] or [[array_of_tables]] header.
    if (ch === "[") break;
    const keyStart = index;
    while (index < source.length && /[A-Za-z0-9_-]/.test(source[index]!)) {
      index += 1;
    }
    const key = source.slice(keyStart, index);
    if (key.length === 0) {
      index = skipTomlStatementValue(source, index);
      continue;
    }
    while (index < source.length && (source[index] === " " || source[index] === "\t")) index += 1;
    if (source[index] !== "=") {
      index = skipTomlStatementValue(source, index);
      continue;
    }
    index += 1;
    while (index < source.length && (source[index] === " " || source[index] === "\t")) index += 1;
    if (TOP_LEVEL_TOML_KEYS.has(key)) {
      const parsed =
        source[index] === '"' && !source.startsWith('"""', index)
          ? readTomlBasicString(source, index + 1)
          : source[index] === "'" && !source.startsWith("'''", index)
            ? readTomlLiteralString(source, index + 1)
            : undefined;
      if (parsed !== undefined) {
        const lineEnd = skipTomlCommentOrLineEnd(source, parsed.end);
        if (lineEnd !== undefined) {
          result.set(key, parsed.value);
          index = lineEnd;
          continue;
        }
      }
    }
    index = skipTomlStatementValue(source, index);
  }
  return result;
}

function validateCodexGatewayUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const url = URL.parse(trimmed);
  if (
    !url ||
    url.username ||
    url.password ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  ) {
    return undefined;
  }
  return trimmed;
}

const validateCodexModelCatalogPath = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  home: string,
  raw: string | undefined,
) {
  if (!raw || raw.includes("\0")) return undefined;
  const candidate = NodePath.resolve(home, raw);
  if (NodePath.extname(candidate) !== ".json") return undefined;
  const stat = yield* fs.lstat(candidate).pipe(Effect.orElseSucceed(() => undefined));
  if (stat?.type !== "File") return undefined;
  const realHome = yield* fs.realPath(home).pipe(Effect.orElseSucceed(() => undefined));
  const realCatalog = yield* fs.realPath(candidate).pipe(Effect.orElseSucceed(() => undefined));
  if (realHome === undefined || realCatalog === undefined) return undefined;
  const homePrefix = realHome.endsWith("/") ? realHome : `${realHome}/`;
  return realCatalog.startsWith(homePrefix) ? realCatalog : undefined;
});

/** Read validated top-level gateway URL and local catalog JSON overrides from home/config.toml. */
export const readCodexExpertGatewayConfig = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, home: string) {
    const content = yield* fs
      .readFileString(NodePath.join(home, "config.toml"))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (content === undefined) return {} satisfies CodexExpertGatewayConfig;
    const entries = parseTopLevelTomlStrings(content);
    const openaiBaseUrl = validateCodexGatewayUrl(entries.get("openai_base_url"));
    const modelCatalogJson = yield* validateCodexModelCatalogPath(
      fs,
      home,
      entries.get("model_catalog_json"),
    );
    return {
      ...(openaiBaseUrl === undefined ? {} : { openaiBaseUrl }),
      ...(modelCatalogJson === undefined ? {} : { modelCatalogJson }),
    } satisfies CodexExpertGatewayConfig;
  },
  Effect.orElseSucceed((): CodexExpertGatewayConfig => ({})),
  Effect.withTracerEnabled(false),
);

// The CLI owns refresh and logout. Only the short-lived access token crosses
// stdin to the private app-server. Never link, write or return the CLI profile.
const decodeLogin = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      auth_mode: Schema.Literal("chatgpt"),
      tokens: Schema.Struct({
        access_token: Schema.NonEmptyString,
        account_id: Schema.NonEmptyString,
      }),
    }),
  ),
);
export const readCodexExpertLogin = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, home: string) {
    const file = home + "/auth.json";
    const stat = yield* fs.lstat(file);
    if (stat.type !== "File" || (stat.mode & 0o077) !== 0) return yield* isolationFailure();
    const source = yield* fs.readFileString(file);
    const { tokens } = yield* decodeLogin(source);
    return {
      type: "chatgptAuthTokens" as const,
      accessToken: tokens.access_token,
      chatgptAccountId: tokens.account_id,
    };
  },
  Effect.mapError(() => isolationFailure()),
  Effect.withTracerEnabled(false),
);

// Codex may trust the cwd during thread/start, after config/read has returned an empty list.
// A post-start server inventory is too late to prevent a project stdio command from running.
export const checkCodexProjectMcp = Effect.fn("CodexExpertRuntime.checkProjectMcp")(function* (
  fs: FileSystem.FileSystem,
  cwd: string,
) {
  const refused = () =>
    new SuiteV2ExecutionRefused({
      message: "Codex isolation refused project config with MCP servers or unverifiable settings.",
    });
  let dir = yield* fs.realPath(cwd).pipe(Effect.mapError(refused));
  while (true) {
    const file = NodePath.join(dir, ".codex", "config.toml");
    const stat = yield* fs
      .lstat(file)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(refused()),
        ),
      );
    if (stat !== undefined) {
      if (stat.type !== "File" || stat.size > 1048576n) return yield* refused();
      const source = yield* fs.readFileString(file).pipe(Effect.mapError(refused));
      const config = yield* Effect.try({ try: () => parseToml(source), catch: refused });
      if (Object.hasOwn(config, "mcp_servers")) return yield* refused();
    }
    const parent = NodePath.dirname(dir);
    if (
      parent === dir ||
      (yield* fs.exists(NodePath.join(dir, ".git")).pipe(Effect.mapError(refused)))
    )
      break;
    dir = parent;
  }
});

/** Isolation that must hold for every Expert turn, native execution or Toolkit-only. */
const residentIsolationConfig = {
  "skills.bundled.enabled": false,
  "skills.include_instructions": false,
  "cloud.skills.enabled": false,
  "features.skip_host_skill_discovery": true,
  "features.skill_mcp_dependency_install": false,
  "features.view_image": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.plugins": false,
  "features.apps": false,
  "features.enable_mcp_apps": false,
  "features.code_mode": false,
  "features.hooks": false,
  "features.goals": false,
  web_search: "disabled",
  project_doc_max_bytes: 0,
  project_root_markers: [],
} as const;

/** Added only while the Expert lacks a W0 admission, an unlock, or is in a restricted mode. */
const restrictedConfig = {
  "features.shell_tool": false,
  // App-server delivers the native shell through the code-mode host. An unadmitted Expert never
  // runs commands, so the host stays off with the shell.
  "features.code_mode_host": false,
  approval_policy: "never",
} as const;

export const expertCodexArgs = Object.entries(residentIsolationConfig).flatMap(([name, value]) => [
  "-c",
  name + "=" + JSON.stringify(value),
]);

export const expertCodexRestrictedArgs = Object.entries(restrictedConfig).flatMap(
  ([name, value]) => ["-c", name + "=" + JSON.stringify(value)],
);

/**
 * Added only after the server admits native execution. The resident config keeps the JS code mode
 * off; the host is what app-server uses to run native shell commands for an admitted Expert.
 */
export const expertCodexNativeArgs = Object.entries({
  "features.code_mode_host": true,
  "features.shell_tool": true,
} as const).flatMap(([name, value]) => ["-c", name + "=" + JSON.stringify(value)]);

export const isolationFailure = () =>
  new SuiteV2ExecutionRefused({
    message: "Codex cannot verify an isolated Expert session with the authenticated toolkit.",
  });

/** App-server records project trust here; nothing else may appear in its private config. */
function isManagedTrustConfig(source: string): boolean {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  let index = 0;
  let projects = 0;
  while (index < lines.length) {
    const line = lines[index]!.trim();
    if (line.length === 0) {
      index += 1;
      continue;
    }
    if (!/^\[projects\."(?:\\.|[^"\\])+"\]$/.test(line)) return false;
    if (lines[index + 1]?.trim() !== 'trust_level = "trusted"') return false;
    projects += 1;
    index += 2;
  }
  return projects > 0;
}

function formatCodexGatewayArgs(gateway: CodexExpertGatewayConfig): ReadonlyArray<string> {
  return [
    ...(gateway.openaiBaseUrl
      ? ["-c", "openai_base_url=" + JSON.stringify(gateway.openaiBaseUrl)]
      : []),
    ...(gateway.modelCatalogJson
      ? ["-c", "model_catalog_json=" + JSON.stringify(gateway.modelCatalogJson)]
      : []),
  ];
}

export const prepareExpertCodex = Effect.fn("CodexExpertRuntime.prepare")(function* (
  runtime: CodexEffectiveRuntime | undefined,
  stateDir: string,
  threadId: string,
  instanceId: string,
  fs: FileSystem.FileSystem,
  digest: Digest.Digest["Service"],
  local?: { home: string; config: CodexEffectiveRuntime["config"]; environment: NodeJS.ProcessEnv },
) {
  const login = !runtime && local ? yield* readCodexExpertLogin(fs, local.home) : undefined;
  const gateway = login && local ? yield* readCodexExpertGatewayConfig(fs, local.home) : {};
  const extraArgs = formatCodexGatewayArgs(gateway);
  if (login && local) {
    runtime = {
      config: { ...local.config, launchArgs: "" },
      revision: [
        "cli",
        local.home,
        login.chatgptAccountId,
        gateway.openaiBaseUrl ?? "",
        gateway.modelCatalogJson ?? "",
      ]
        .map((part) => part.length + ":" + part)
        .join(""),
      environment: { PATH: local.environment.PATH },
    };
  }
  if (!runtime || (!login && runtime.config.setupMode !== "managed"))
    return yield* isolationFailure();
  const key = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(
      [instanceId, runtime.revision, threadId].map((part) => part.length + ":" + part).join(""),
    ),
  );
  // A private profile survives restart for native resume. Neither home nor cwd is the project.
  const root = stateDir + "/linx-codex/" + key;
  const cwd = root + "/workspace";
  const homePath = root + "/profile";
  const directories = [stateDir + "/linx-codex", root, cwd, homePath];
  const identities = new Map<string, bigint>();
  for (const dir of directories) {
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const stat = yield* fs.lstat(dir);
    if (stat.type !== "Directory" || (stat.mode & 0o077) !== 0 || Option.isNone(stat.ino))
      return yield* isolationFailure();
    identities.set(dir, stat.ino.value);
  }
  // Read names instead of following links. Broken links are also foreign profile state.
  const forbidden = new Set([
    "hooks.json",
    "instructions.md",
    "rules",
    "hooks",
    "auth.json",
    "agents.md",
    "agents.override.md",
    "skills",
    "plugins",
    ".codex",
    ".agents",
  ]);
  const verify = Effect.gen(function* () {
    for (const dir of directories) {
      const stat = yield* fs.lstat(dir);
      if (
        stat.type !== "Directory" ||
        (stat.mode & 0o077) !== 0 ||
        Option.getOrUndefined(stat.ino) !== identities.get(dir)
      )
        return yield* isolationFailure();
    }
    for (const dir of [root, cwd, homePath]) {
      const names = yield* fs.readDirectory(dir);
      if (names.some((name) => forbidden.has(name.toLowerCase()))) return yield* isolationFailure();
    }
    const privateConfig = homePath + "/config.toml";
    const configStat = yield* fs.lstat(privateConfig).pipe(Effect.orElseSucceed(() => undefined));
    if (configStat !== undefined) {
      if (configStat.type !== "File" || (configStat.mode & 0o077) !== 0) {
        return yield* isolationFailure();
      }
      const source = yield* fs.readFileString(privateConfig);
      if (!isManagedTrustConfig(source)) return yield* isolationFailure();
    }
  }).pipe(Effect.mapError(isolationFailure));
  yield* verify;
  return {
    verify,
    readLogin:
      login && local
        ? readCodexExpertLogin(fs, local.home).pipe(
            Effect.filterOrFail(
              (next) => next.chatgptAccountId === login.chatgptAccountId,
              isolationFailure,
            ),
          )
        : undefined,
    cwd,
    extraArgs,
    settings: { ...runtime.config, homePath },
    environment: { PATH: runtime.environment.PATH, HOME: root, CODEX_HOME: homePath },
  };
});
