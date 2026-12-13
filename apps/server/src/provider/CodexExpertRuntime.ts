import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type { CodexEffectiveRuntime } from "./CodexManagedRuntime.ts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import { SuiteExecutionRefused } from "../linx/suite/SuiteExecutionPolicy.ts";

export { supportsCodexExpert } from "./ExpertHost.ts";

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

const isolatedConfig = {
  "skills.bundled.enabled": false,
  "skills.include_instructions": false,
  "cloud.skills.enabled": false,
  "features.skip_host_skill_discovery": true,
  "features.skill_mcp_dependency_install": false,
  "features.shell_tool": false,
  "features.view_image": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.plugins": false,
  "features.apps": false,
  "features.enable_mcp_apps": false,
  "features.code_mode": false,
  "features.code_mode_host": false,
  "features.hooks": false,
  "features.goals": false,
  web_search: "disabled",
  project_doc_max_bytes: 0,
  sandbox_mode: "read-only",
  approval_policy: "never",
} as const;

export const expertCodexArgs = Object.entries(isolatedConfig).flatMap(([name, value]) => [
  "-c",
  name + "=" + JSON.stringify(value),
]);

export const isolationFailure = () =>
  new SuiteExecutionRefused({
    message: "Codex cannot verify an isolated Expert session with the authenticated toolkit.",
  });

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
  if (login && local) {
    runtime = {
      config: { ...local.config, launchArgs: "" },
      revision: "cli:" + local.home.length + ":" + local.home + login.chatgptAccountId,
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
    "config.toml",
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
    settings: { ...runtime.config, homePath },
    environment: { PATH: runtime.environment.PATH, HOME: root, CODEX_HOME: homePath },
  };
});
