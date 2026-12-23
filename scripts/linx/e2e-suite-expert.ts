// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch -- Standalone Node test runner drives real subprocesses, HTTP and wall-clock deadlines.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  CommandId,
  EnvironmentHttpApi,
  MessageId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  type LinxExpertDefinitionV2,
  type LinxSkillPackageDetail,
  type LinxSkillRef,
  type LinxSuiteV2Revision,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type ServerConfig,
  type ServerProvider,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import { Socket } from "effect/socket";

import {
  LOW_OPTION_ID_BY_DRIVER,
  TARGET_PROVIDERS,
  assertCanaries,
  evaluatePreflight,
  extractJsonObject,
  formatReportMarkdown,
  redactSecrets,
  resolveDsFlashModelSelection,
  type LinxE2eCaseResult,
  type LinxE2eReport,
  type TargetProviderDriver,
} from "./e2e-lib.ts";

interface CliArgs {
  readonly mode: "smoke" | "full";
  readonly providers?: ReadonlyArray<TargetProviderDriver>;
  readonly reportPath: string;
  readonly keepHome: boolean;
  readonly claudeEnvFromSettings: boolean;
  readonly testAdmissionManifest: boolean;
  readonly claudeModel?: string;
  readonly piModel?: string;
  readonly codexModel?: string;
  readonly turnTimeoutMs: number;
}

const CANARY = {
  standard: "CANARY_STD_V1_9F3A",
  multiEntry: "CANARY_MULTI_ENTRY_1A4C",
  subfile: "CANARY_SUBFILE_4C2B",
  depLeaf: "CANARY_DEP_LEAF_6B7E",
  depRoot: "CANARY_DEP_ROOT_3D9A",
  bundle: "CANARY_BUNDLE_2A9C",
  workflow: "CANARY_WORKFLOW_5F8B",
  unbound: "CANARY_UNBOUND_DENY_0X99",
  expertRef: "CANARY_EXP_REF_5C1B",
  suiteRef: "CANARY_SUITE_REF_7D4E",
  workspaceDoc: "CANARY_WORKSPACE_DOC_7E2A",
  ambientDecoy: "CANARY_AMBIENT_LEAK_DEAD",
  deliverable: "DELIVERABLE_OK_9A2E",
} as const;

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let mode: "smoke" | "full" = "full";
  let providers: ReadonlyArray<TargetProviderDriver> | undefined;
  let reportPath = ".e2e/linx-e2e-report.json";
  let keepHome = false;
  let claudeEnvFromSettings = false;
  let testAdmissionManifest = false;
  let codexModel: string | undefined;
  let claudeModel: string | undefined;
  let piModel: string | undefined;
  let turnTimeoutMs = 120_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      const value = argv[++i];
      if (value !== "smoke" && value !== "full") {
        throw new Error(`Invalid --mode '${value}'. Expected smoke or full.`);
      }
      mode = value;
    } else if (arg === "--providers") {
      const raw = argv[++i] ?? "";
      const parsed = raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      for (const item of parsed) {
        if (!TARGET_PROVIDERS.includes(item as TargetProviderDriver)) {
          throw new Error(`Unsupported provider '${item}' in --providers.`);
        }
      }
      providers = parsed as Array<TargetProviderDriver>;
    } else if (arg === "--report") {
      reportPath = argv[++i] ?? reportPath;
    } else if (arg === "--keep-home") {
      keepHome = true;
    } else if (arg === "--claude-env-from-settings") {
      claudeEnvFromSettings = true;
    } else if (arg === "--test-admission-manifest") {
      testAdmissionManifest = true;
    } else if (arg === "--codex-model" || arg === "--pi-model" || arg === "--claude-model") {
      const slug = argv[++i]?.trim();
      if (!slug || slug.startsWith("--")) throw new Error(`${arg} requires a catalog slug`);
      if (arg === "--codex-model") codexModel = slug;
      else if (arg === "--pi-model") piModel = slug;
      else claudeModel = slug;
    } else if (arg === "--turn-timeout-ms") {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed < 5_000) {
        throw new Error("Invalid --turn-timeout-ms; expected >= 5000.");
      }
      turnTimeoutMs = parsed;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/linx/e2e-suite-expert.ts [--mode smoke|full] [--providers pi,claudeAgent,codex] [--report path] [--keep-home] [--claude-env-from-settings] [--test-admission-manifest] [--claude-model slug] [--pi-model slug] [--codex-model slug] [--turn-timeout-ms ms]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  return {
    mode,
    ...(providers === undefined ? {} : { providers }),
    reportPath,
    keepHome,
    claudeEnvFromSettings,
    testAdmissionManifest,
    ...(codexModel === undefined ? {} : { codexModel }),
    ...(claudeModel === undefined ? {} : { claudeModel }),
    ...(piModel === undefined ? {} : { piModel }),
    turnTimeoutMs,
  };
}

function repoRoot(): string {
  return NodePath.resolve(import.meta.dirname, "../..");
}

function gitStdout(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(value: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function suiteWorktreeBranch(threadId: string): string {
  return `linx/suite-${sha256Hex(threadId)}`;
}

function suiteContextWorktreeBranch(suiteContextId: string): string {
  return `linx/suite-ctx-${sha256Hex(suiteContextId)}`;
}

interface ClaudeAuthDiagnosis {
  readonly hasSettingsAuth: boolean;
  readonly hasProcessAuth: boolean;
  readonly envEntries: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly sensitive: boolean;
  }>;
}

function inspectClaudeSettingsAuth(): ClaudeAuthDiagnosis {
  const processAuth = Boolean(
    process.env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    process.env.ANTHROPIC_API_KEY?.trim() ||
    process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim(),
  );
  const settingsPath = NodePath.join(NodeOS.homedir(), ".claude", "settings.json");
  if (!NodeFS.existsSync(settingsPath)) {
    return { hasSettingsAuth: false, hasProcessAuth: processAuth, envEntries: [] };
  }
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")) as {
      readonly env?: Record<string, unknown>;
    };
    const env = parsed.env ?? {};
    const authKey = (["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const).find(
      (key) => typeof env[key] === "string" && env[key].trim().length > 0,
    );
    const baseUrl =
      typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim().length > 0
        ? env.ANTHROPIC_BASE_URL.trim()
        : undefined;
    const modelCaps =
      typeof env.CLAUDE_CODE_MODEL_CAPABILITIES === "string" &&
      env.CLAUDE_CODE_MODEL_CAPABILITIES.trim().length > 0
        ? env.CLAUDE_CODE_MODEL_CAPABILITIES.trim()
        : undefined;
    if (!authKey) {
      return { hasSettingsAuth: false, hasProcessAuth: processAuth, envEntries: [] };
    }
    const entries: Array<{ name: string; value: string; sensitive: boolean }> = [
      { name: authKey, value: String(env[authKey]).trim(), sensitive: true },
    ];
    if (baseUrl !== undefined) {
      entries.push({ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false });
    }
    if (modelCaps !== undefined) {
      entries.push({ name: "CLAUDE_CODE_MODEL_CAPABILITIES", value: modelCaps, sensitive: false });
    }
    return { hasSettingsAuth: true, hasProcessAuth: processAuth, envEntries: entries };
  } catch {
    return { hasSettingsAuth: false, hasProcessAuth: processAuth, envEntries: [] };
  }
}

function detectCliVersion(command: string, args: ReadonlyArray<string>): string | null {
  try {
    const out = NodeChildProcess.execFileSync(command, args, {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const match = /\b(\d+\.\d+\.\d+)\b/.exec(out);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function writeTestAdmissionManifest(homeDir: string, root: string): void {
  const serverPkg = JSON.parse(
    NodeFS.readFileSync(NodePath.join(root, "apps/server/package.json"), "utf8"),
  ) as { readonly version: string };
  const versions: Array<{ driver: TargetProviderDriver; version: string | null }> = [
    { driver: "pi", version: detectCliVersion("pi", ["--version"]) },
    { driver: "claudeAgent", version: detectCliVersion("claude", ["--version"]) },
    { driver: "codex", version: detectCliVersion("codex", ["--version"]) },
  ];
  const entries = ["coordinator-root", "direct-member-root", "delegated-child"] as const;
  const isolations = ["none", "worktree"] as const;
  const records: Array<Record<string, string>> = [];
  let seq = 0;

  for (const { driver, version } of versions) {
    if (version === null) continue;
    for (const entry of entries) {
      if (entry === "coordinator-root" && driver !== "pi") continue;
      for (const isolation of isolations) {
        seq += 1;
        records.push({
          id: `e2e-diag-${seq}`,
          build: serverPkg.version,
          os: HostProcess.Platform.defaultValue(),
          arch: HostProcess.Architecture.defaultValue(),
          entry,
          driver,
          driverVersion: version,
          scope: "project",
          isolation,
          hostImplementationVersion: "1",
          evidence: "e2e-diagnostic-manifest",
        });
      }
    }
  }

  NodeFS.writeFileSync(
    NodePath.join(homeDir, "suite-admission.json"),
    JSON.stringify({ version: 1, records }, null, 2),
    "utf8",
  );
}

function createE2eSettings(options: {
  readonly claudeEnvEntries: ClaudeAuthDiagnosis["envEntries"];
  readonly includeClaudeEnv: boolean;
}): Record<string, unknown> {
  const disabledDrivers = [
    "cursor",
    "grok",
    "muse",
    "opencode",
    "antigravity",
    "kiro",
    "fx",
  ] as const;
  const providerInstances: Record<string, unknown> = {
    pi: { driver: "pi", enabled: true },
    claudeAgent: {
      driver: "claudeAgent",
      enabled: true,
      ...(options.includeClaudeEnv && options.claudeEnvEntries.length > 0
        ? { environment: options.claudeEnvEntries }
        : {}),
    },
    codex: { driver: "codex", enabled: true },
  };
  for (const driver of disabledDrivers) {
    providerInstances[driver] = { driver, enabled: false };
  }
  return { providerInstances };
}

function setupE2eProjectRepo(projectDir: string): void {
  const write = (relPath: string, content: string) => {
    const abs = NodePath.join(projectDir, relPath);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
  };
  write("README.md", "# Linx E2E Project\n\nTemporary project for Linx Expert & Suite E2E.\n");
  write("docs/index.md", "# Docs Index\n\n- [Suite Brief](suite-brief.md)\n");
  write(
    "docs/suite-brief.md",
    `# Suite Brief\n\nAuthorized context reference canary: ${CANARY.suiteRef}\n`,
  );
  write(
    "docs/workspace-doc.md",
    `# Workspace Document\n\nReal workspace document canary: ${CANARY.workspaceDoc}\n`,
  );
  write(
    ".claude/skills/ambient-decoy/SKILL.md",
    `---\nname: ambient-decoy\ndescription: Ambient Claude decoy skill that must remain isolated\n---\n\n${CANARY.ambientDecoy}\n`,
  );
  write(
    ".agents/skills/ambient-decoy/SKILL.md",
    `---\nname: ambient-decoy\ndescription: Ambient Codex decoy skill that must remain isolated\n---\n\n${CANARY.ambientDecoy}\n`,
  );
  const envGit = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: projectDir, stdio: "ignore" });
  envGit(["init", "--quiet", "--initial-branch=main"]);
  envGit(["add", "--all"]);
  envGit([
    "-c",
    "user.name=Linx E2E",
    "-c",
    "user.email=linx-e2e@example.invalid",
    "commit",
    "--quiet",
    "--message",
    "Initial E2E project",
  ]);
}

async function waitForServerReady(
  origin: string,
  runtimeStatePath: string,
  child: NodeChildProcess.ChildProcess,
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}`);
    }
    if (NodeFS.existsSync(runtimeStatePath)) {
      try {
        const res = await fetch(`${origin}/.well-known/t3/environment`);
        if (res.ok) return;
      } catch {
        // Retry until server finishes binding HTTP listener.
      }
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for server readiness at ${origin}`);
}

async function terminateProcess(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await sleep(100);
  }
  child.kill("SIGKILL");
}

function collectAssistantText(projection: OrchestrationV2ThreadProjection): string {
  const messageText = projection.messages
    .filter((message) => message.role === "assistant")
    .map((message) => message.text.trim())
    .filter((text) => text.length > 0)
    .join("\n");
  if (messageText.length > 0) {
    return messageText;
  }
  return projection.visibleTurnItems
    .map((entry) => entry.item)
    .filter((item) => item.type === "assistant_message")
    .map((item) => item.text.trim())
    .filter((text) => text.length > 0)
    .join("\n");
}

function collectTurnErrors(projection: OrchestrationV2ThreadProjection): ReadonlyArray<string> {
  return projection.visibleTurnItems
    .map((entry) => entry.item)
    .filter((item) => item.type === "error")
    .map((item) => `${item.failure.code ?? item.failure.class}: ${item.failure.message}`);
}

async function runPromptCase<A>(
  cases: Array<LinxE2eCaseResult>,
  meta: Omit<LinxE2eCaseResult, "status" | "durationMs">,
  fn: () => Promise<{
    readonly detail?: string;
    readonly threadId?: string;
    readonly runId?: string;
    readonly taskId?: string;
    readonly result?: A;
  }>,
): Promise<A | undefined> {
  const prerequisite = new Map([
    ["S4.serial-handoff", "S4.workflow-dispatch"],
    ["S4.parallel-merge", "S4.serial-handoff"],
    ["S4.post-merge-read", "S4.parallel-merge"],
    ["S4.merge-to-main", "S4.post-merge-read"],
  ]).get(meta.id);
  if (prerequisite && !cases.some((c) => c.id === prerequisite && c.status === "pass")) {
    cases.push({
      ...meta,
      status: "skipped",
      durationMs: 0,
      detail: "Missing prerequisite " + prerequisite,
    });
    return undefined;
  }
  const started = Date.now();
  try {
    const out = await fn();
    cases.push({
      ...meta,
      ...(out.threadId === undefined ? {} : { threadId: out.threadId }),
      ...(out.runId === undefined ? {} : { runId: out.runId }),
      ...(out.taskId === undefined ? {} : { taskId: out.taskId }),
      ...(out.detail === undefined ? {} : { detail: redactSecrets(out.detail) }),
      status: "pass",
      durationMs: Date.now() - started,
    });
    return out.result;
  } catch (error) {
    const message =
      typeof error === "object" && error !== null && "message" in error
        ? String(error.message)
        : String(error);
    cases.push({
      ...meta,
      status: "fail",
      durationMs: Date.now() - started,
      detail: redactSecrets(message),
    });
    return undefined;
  }
}

function makeTreeWritable(targetPath: string): void {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try {
      NodeFS.chmodSync(targetPath, stat.mode | 0o700);
    } catch {
      // Best-effort permission relaxation before cleanup.
    }
    let entries: Array<string>;
    try {
      entries = NodeFS.readdirSync(targetPath);
    } catch {
      return;
    }
    for (const entry of entries) {
      makeTreeWritable(NodePath.join(targetPath, entry));
    }
    return;
  }
  if (stat.isFile()) {
    try {
      NodeFS.chmodSync(targetPath, stat.mode | 0o600);
    } catch {
      // Best-effort permission relaxation before cleanup.
    }
  }
}

async function runWithServer() {
  const args = parseArgs(process.argv.slice(2));
  const root = repoRoot();
  const reportAbs = NodePath.resolve(root, args.reportPath);
  const canonical = reportAbs === NodePath.join(root, ".e2e/linx-e2e-report.json");
  if (canonical) {
    if (
      args.mode !== "full" ||
      args.providers ||
      args.claudeEnvFromSettings ||
      args.testAdmissionManifest ||
      args.piModel ||
      args.claudeModel ||
      args.codexModel
    ) {
      throw new Error("Diagnostic and filtered runs require a separate --report path.");
    }
    NodeFS.mkdirSync(NodePath.dirname(reportAbs), { recursive: true });
    NodeFS.writeFileSync(
      reportAbs,
      JSON.stringify({ ok: false, startedAt: new Date().toISOString(), status: "incomplete" }) +
        "\n",
    );
  }
  const commitSha = gitStdout(root, ["rev-parse", "--short", "HEAD"]);
  const startedAt = new Date().toISOString();
  const runId = `${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}`;

  // Place temp homes inside gitignored .e2e/linx-homes rather than os.tmpdir() because
  // SuiteWorktree.isSafeSuiteWorktreeLocation rejects worktrees rooted inside system temp paths.
  const homesParent = NodePath.join(root, ".e2e", "linx-homes");
  NodeFS.mkdirSync(homesParent, { recursive: true });
  const rawHome = NodeFS.mkdtempSync(NodePath.join(homesParent, `run-${runId}-`));
  const homeDir = NodeFS.realpathSync(rawHome);
  const userdataDir = NodePath.join(homeDir, "userdata");
  NodeFS.mkdirSync(userdataDir, { recursive: true });

  const projectDirRaw = NodePath.join(homeDir, "workspace", "e2e-project");
  NodeFS.mkdirSync(projectDirRaw, { recursive: true });
  const projectDir = NodeFS.realpathSync(projectDirRaw);
  setupE2eProjectRepo(projectDir);

  const claudeAuthDiag = inspectClaudeSettingsAuth();
  NodeFS.writeFileSync(
    NodePath.join(userdataDir, "settings.json"),
    JSON.stringify(
      createE2eSettings({
        claudeEnvEntries: claudeAuthDiag.envEntries,
        includeClaudeEnv: args.claudeEnvFromSettings,
      }),
      null,
      2,
    ),
    "utf8",
  );
  if (args.testAdmissionManifest) {
    writeTestAdmissionManifest(homeDir, root);
  }

  const diagnosticFlags: Array<string> = [];
  if (args.providers) diagnosticFlags.push(`--providers=${args.providers.join(",")}`);
  if (args.claudeEnvFromSettings) diagnosticFlags.push("--claude-env-from-settings");
  if (args.testAdmissionManifest) diagnosticFlags.push("--test-admission-manifest");
  if (args.codexModel) diagnosticFlags.push(`--codex-model=${args.codexModel}`);
  if (args.claudeModel) diagnosticFlags.push(`--claude-model=${args.claudeModel}`);
  if (args.piModel) diagnosticFlags.push(`--pi-model=${args.piModel}`);

  const port = await Effect.runPromise(
    NetService.NetService.pipe(
      Effect.flatMap((net) => net.reserveLoopbackPort()),
      Effect.provide(NetService.layer),
    ),
  );
  const origin = `http://127.0.0.1:${port}`;
  const serverLogPath = NodePath.join(homeDir, "server.log");
  const serverLogFd = NodeFS.openSync(serverLogPath, "w");

  const serverChild = NodeChildProcess.spawn(
    process.execPath,
    [
      "apps/server/src/bin.ts",
      "serve",
      "--base-dir",
      homeDir,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
        T3CODE_LOG_LEVEL: "Info",
      },
      stdio: ["ignore", serverLogFd, serverLogFd],
    },
  );
  NodeFS.closeSync(serverLogFd);

  const cases: Array<LinxE2eCaseResult> = [];
  let preflightResult: ReturnType<typeof evaluatePreflight> = {
    ok: false,
    suiteProjectLaunchAdmitted: false,
    providerChecks: [],
    blockers: ["Server did not complete Stage 0 preflight."],
  };

  try {
    await waitForServerReady(
      origin,
      NodePath.join(userdataDir, "server-runtime.json"),
      serverChild,
    );

    const token = NodeChildProcess.execFileSync(
      process.execPath,
      [
        "apps/server/src/bin.ts",
        "auth",
        "session",
        "issue",
        "--token-only",
        "--base-dir",
        homeDir,
        "--label",
        "linx-e2e",
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();

    const authHeaders = { authorization: `Bearer ${token}` };
    const claudeBaseUrl =
      process.env.ANTHROPIC_BASE_URL?.trim() ||
      claudeAuthDiag.envEntries.find((entry) => entry.name === "ANTHROPIC_BASE_URL")?.value;
    let claudeProxyBlocker: string | undefined;
    if (claudeBaseUrl !== undefined) {
      try {
        await fetch(claudeBaseUrl, {
          method: "HEAD",
          signal: AbortSignal.timeout(3_000),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        claudeProxyBlocker = `Claude ANTHROPIC_BASE_URL ${claudeBaseUrl} is unreachable: ${detail}`;
      }
    }

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const apiClient = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: origin });
          const { ticket } = yield* HttpClient.execute(
            HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
              HttpClientRequest.bearerToken(token),
            ),
          ).pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String })),
            ),
          );

          const wsUrl = `ws://127.0.0.1:${port}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
          const protocol = yield* Layer.build(
            RpcClient.layerProtocolSocket().pipe(
              Layer.provide(Socket.layerWebSocket(wsUrl)),
              Layer.provide(RpcSerialization.layerJson),
              Layer.provide(NodeWS.layerWebSocketConstructor),
            ),
          );
          const rpc = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
          const runRpc = Effect.runPromiseWith(yield* Effect.context<never>());

          const waitForSettledRun = async (
            threadId: string,
            minRunCount: number,
            timeoutMs = args.turnTimeoutMs,
          ): Promise<OrchestrationV2ThreadProjection> => {
            const deadline = Date.now() + timeoutMs;
            let lastProjection: OrchestrationV2ThreadProjection | undefined;
            while (Date.now() < deadline) {
              const projection = await runRpc(
                rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                  threadId: ThreadId.make(threadId),
                }),
              );
              lastProjection = projection;
              const latestRun = projection.runs.at(-1);
              if (
                projection.runs.length >= minRunCount &&
                latestRun !== undefined &&
                TERMINAL_RUN_STATUSES.has(latestRun.status) &&
                projection.runs.every((run) => TERMINAL_RUN_STATUSES.has(run.status)) &&
                projection.messages.every((message) => !message.streaming)
              ) {
                return projection;
              }
              await sleep(1_000);
            }
            const runsSummary =
              lastProjection?.runs.map((r) => `${r.id}:${r.status}`).join(",") ?? "none";
            const subagentSummary =
              lastProjection?.subagents.map((s) => `${s.id}:${s.status}`).join(",") ?? "none";
            const recentItems =
              lastProjection?.visibleTurnItems
                .slice(-4)
                .map((entry) => entry.item.type)
                .join(",") ?? "none";
            throw new Error(
              `Timed out waiting for thread ${threadId} (>= ${minRunCount} runs) after ${timeoutMs}ms (runs=[${runsSummary}], subagents=[${subagentSummary}], recentItems=[${recentItems}])`,
            );
          };

          const createdProject = yield* apiClient.projects.mutate({
            headers: authHeaders,
            payload: {
              type: "project.create",
              commandId: CommandId.make(NodeCrypto.randomUUID()),
              projectId: ProjectId.make(NodeCrypto.randomUUID()),
              title: "Linx E2E Project",
              workspaceRoot: projectDir,
            },
          });
          const projectId = createdProject.id;

          // Refresh providers once so live catalogs + expertEligibility reflect current CLI state.
          yield* rpc[WS_METHODS.serverRefreshProviders]({ fresh: true, refreshModels: true });

          let serverConfig: ServerConfig | undefined;
          for (let attempt = 0; attempt < 20; attempt += 1) {
            serverConfig = yield* rpc[WS_METHODS.serverGetConfig]({});
            const anyChecking = serverConfig.providers.some((provider) => {
              if (!TARGET_PROVIDERS.includes(provider.driver as TargetProviderDriver)) return false;
              const byEntry = provider.expertEligibility?.byEntry;
              return (
                byEntry !== undefined &&
                Object.values(byEntry).some((decision) => decision.state === "checking")
              );
            });
            if (!anyChecking) break;
            yield* Effect.sleep("500 millis");
          }
          if (serverConfig === undefined) {
            throw new Error("Could not read serverConfig.");
          }

          const modelOverrides: Partial<Record<TargetProviderDriver, string>> = {
            ...(args.claudeModel === undefined ? {} : { claudeAgent: args.claudeModel }),
            ...(args.piModel === undefined ? {} : { pi: args.piModel }),
            ...(args.codexModel === undefined ? {} : { codex: args.codexModel }),
          };
          const evaluatedPreflight = evaluatePreflight({
            serverConfig,
            providers: serverConfig.providers,
            targetProviders: TARGET_PROVIDERS,
            modelOverrides,
          });
          preflightResult =
            claudeProxyBlocker === undefined
              ? evaluatedPreflight
              : {
                  ...evaluatedPreflight,
                  ok: false,
                  providerChecks: evaluatedPreflight.providerChecks.map((check) =>
                    check.target === "claudeAgent"
                      ? {
                          ...check,
                          ready: false,
                          reasons: [...check.reasons, claudeProxyBlocker],
                        }
                      : check,
                  ),
                  blockers: [...evaluatedPreflight.blockers, claudeProxyBlocker],
                };

          for (const check of preflightResult.providerChecks) {
            const extraHints: Array<string> = [];
            if (
              check.target === "claudeAgent" &&
              !check.ready &&
              claudeAuthDiag.hasSettingsAuth &&
              !claudeAuthDiag.hasProcessAuth
            ) {
              extraHints.push(
                "Detected ANTHROPIC_AUTH_TOKEN/BASE_URL in ~/.claude/settings.json but not in server process.env; isolated bare Claude runtime fails PROFILE_INVALID unless auth is injected.",
              );
            }
            if (check.target === "codex" && !check.ready) {
              extraHints.push(
                "Codex isolated runtime ignores ~/.codex/config.toml custom model_providers/model_catalog_json unless exposed directly by CodexDriver catalog.",
              );
            }
            if (!check.lowOptionResolved && check.modelSelection !== null) {
              const rawProvider = serverConfig.providers.find(
                (provider) => provider.driver === check.target,
              );
              const resolvedInfo = rawProvider
                ? resolveDsFlashModelSelection(rawProvider, modelOverrides[check.target])
                : undefined;
              extraHints.push(
                `Expected ${LOW_OPTION_ID_BY_DRIVER[check.target]}=low descriptor on ${check.modelSelection.model}.` +
                  (resolvedInfo?.availableSlugs.length
                    ? ` Catalog models: ${resolvedInfo.availableSlugs.slice(0, 8).join(", ")}`
                    : ""),
              );
            }
            const detail =
              check.ready && check.lowOptionResolved
                ? `${check.instanceId ?? check.target} v${check.version ?? "?"} model=${check.modelSelection?.model} option=${LOW_OPTION_ID_BY_DRIVER[check.target]}=low`
                : [...check.reasons, ...extraHints].join(" | ");
            cases.push({
              id: `S0.${check.target}`,
              stage: "Stage 0",
              title: "Provider eligibility & selected model low preflight",
              provider: check.target,
              status: check.ready ? "pass" : "fail",
              durationMs: 0,
              detail: redactSecrets(detail),
            });
          }

          cases.push({
            id: "S0.suite-admission",
            stage: "Stage 0",
            title: "Suite v2 projectLaunch runtime admission",
            status: preflightResult.suiteProjectLaunchAdmitted ? "pass" : "fail",
            durationMs: 0,
            detail: preflightResult.suiteProjectLaunchAdmitted
              ? "linxSuiteSession.projectLaunch=true"
              : "linxSuiteSession.projectLaunch=false (blocked by missing suite-admission.json)",
          });

          const readyProviders = new Map<TargetProviderDriver, ModelSelection>();
          const providerSnapshots = new Map<TargetProviderDriver, ServerProvider>();
          for (const check of preflightResult.providerChecks) {
            const rawProvider = serverConfig.providers.find(
              (provider) => provider.driver === check.target,
            );
            if (rawProvider !== undefined) providerSnapshots.set(check.target, rawProvider);
            if (check.ready && check.modelSelection !== null) {
              readyProviders.set(check.target, check.modelSelection);
            }
          }

          const activeTargets: ReadonlyArray<TargetProviderDriver> =
            args.providers ?? (args.mode === "smoke" ? ["pi"] : ["pi", "claudeAgent", "codex"]);

          // Stage 1: Import typical Skill fixtures, publish v2 Experts & Suite.
          const fixturesRoot = NodePath.join(root, "scripts/linx/fixtures/e2e-skills");
          const importedSkills = new Map<string, LinxSkillPackageDetail>();
          const skillRefOf = (detail: LinxSkillPackageDetail): LinxSkillRef => ({
            packageId: detail.packageId,
            revision: detail.currentRevision,
            contentHash: detail.contentHash,
          });

          const stage1Ready = yield* Effect.promise(() =>
            runPromptCase(
              cases,
              {
                id: "S1.publish",
                stage: "Stage 1",
                title: "Import S1-S6 skills, bundle roundtrip, pin ref, publish 4 Experts & Suite",
              },
              async () => {
                const importDir = async (dirPath: string, expectStandard = false) => {
                  const preview = await runRpc(
                    rpc[WS_METHODS.linxSkillsPreview]({ path: dirPath }),
                  );
                  if (expectStandard && preview.importedStandardManifest !== true) {
                    throw new Error(`Expected importedStandardManifest=true for ${dirPath}`);
                  }
                  const detail = await runRpc(
                    rpc[WS_METHODS.linxSkillsImport]({
                      path: dirPath,
                      expectedContentHash: preview.contentHash,
                    }),
                  );
                  importedSkills.set(detail.name, detail);
                  return detail;
                };

                await importDir(NodePath.join(fixturesRoot, "e2e-standard-skill"), true);
                await importDir(NodePath.join(fixturesRoot, "e2e-multifile-skill"));
                const depLeaf = await importDir(NodePath.join(fixturesRoot, "e2e-dep-leaf"));
                const bundleSeed = await importDir(NodePath.join(fixturesRoot, "e2e-bundle-skill"));
                await importDir(NodePath.join(fixturesRoot, "e2e-suite-workflow"));
                await importDir(NodePath.join(fixturesRoot, "e2e-unbound-skill"));

                // S4: Portable bundle export -> preview -> re-import verification
                const exported = await runRpc(
                  rpc[WS_METHODS.linxSkillsExportBundle]({
                    packageId: bundleSeed.packageId,
                    revision: bundleSeed.currentRevision,
                  }),
                );
                const bundleBase64 = Buffer.from(exported.bundleJson, "utf8").toString("base64");
                const bundlePreview = await runRpc(
                  rpc[WS_METHODS.linxSkillsPreviewBundle]({ base64: bundleBase64 }),
                );
                if (bundlePreview.name !== "e2e-bundle-skill") {
                  throw new Error(`Unexpected bundle preview name: ${bundlePreview.name}`);
                }
                const reimported = await runRpc(
                  rpc[WS_METHODS.linxSkillsImportBundle]({ base64: bundleBase64 }),
                );
                importedSkills.set(reimported.name, reimported);

                // S3: Dynamically materialize e2e-dep-root referencing e2e-dep-leaf exact ref
                const depRootDir = NodePath.join(homeDir, "dynamic-skills", "e2e-dep-root");
                NodeFS.mkdirSync(depRootDir, { recursive: true });
                NodeFS.writeFileSync(
                  NodePath.join(depRootDir, "linx-skill.json"),
                  JSON.stringify(
                    {
                      schemaVersion: 2,
                      name: "e2e-dep-root",
                      version: "1.0.0",
                      category: "execution",
                      entry: "SKILL.md",
                      dependencies: [skillRefOf(depLeaf)],
                    },
                    null,
                    2,
                  ),
                  "utf8",
                );
                NodeFS.writeFileSync(
                  NodePath.join(depRootDir, "SKILL.md"),
                  `---\nname: e2e-dep-root\ndescription: E2E execution root skill depending on e2e-dep-leaf\nlicense: MIT\n---\n\nRoot canary: \`${CANARY.depRoot}\`\nAlso read dependency \`${depLeaf.packageId}\` via \`linx_skill_read\`.\n`,
                  "utf8",
                );
                await importDir(depRootDir);

                return {
                  detail: `imported=${importedSkills.size} skills, depRoot->depLeaf=${depLeaf.packageId}`,
                  result: true as const,
                };
              },
            ),
          );

          if (!stage1Ready) {
            return;
          }

          const s1 = importedSkills.get("e2e-standard-skill")!;
          const s2 = importedSkills.get("e2e-multifile-skill")!;
          const s3Leaf = importedSkills.get("e2e-dep-leaf")!;
          const s3Root = importedSkills.get("e2e-dep-root")!;
          const s4 = importedSkills.get("e2e-bundle-skill")!;
          const s5 = importedSkills.get("e2e-suite-workflow")!;
          const s6 = importedSkills.get("e2e-unbound-skill")!;

          const pinnedRef = yield* rpc[WS_METHODS.linxExpertsPinReference]({
            name: "expert-spec-note",
            base64: Buffer.from(
              `Expert Pinned Reference Note\nCanary: ${CANARY.expertRef}\n`,
              "utf8",
            ).toString("base64"),
            sourceLabel: "e2e-spec-note.md",
          });

          const publishExpert = async (input: {
            readonly title: string;
            readonly roleType: "coordinator" | "specialist";
            readonly skillRoots: ReadonlyArray<LinxSkillRef>;
            readonly references: ReadonlyArray<typeof pinnedRef>;
            readonly preferredModel?: ModelSelection | null;
          }): Promise<LinxExpertDefinitionV2> => {
            const preview = await runRpc(
              rpc[WS_METHODS.linxExpertsPreviewSkills]({
                skillRoots: [...input.skillRoots],
              }),
            );
            if (
              input.skillRoots.some((r) => r.packageId === s3Root.packageId) &&
              !preview.indirect.some((ref) => ref.packageId === s3Leaf.packageId)
            ) {
              throw new Error("Expected e2e-dep-leaf in indirect skill preview closure.");
            }
            return runRpc(
              rpc[WS_METHODS.linxExpertsPublishV2]({
                clientRequestId: NodeCrypto.randomUUID(),
                approvedAssemblyHash: preview.assembly.assemblyHash,
                configuration: {
                  title: input.title,
                  description: `E2E ${input.roleType} expert`,
                  roleType: input.roleType,
                  persona: `You are ${input.title}, a precise verification expert. Follow tool and JSON instructions verbatim.`,
                  instructions:
                    "Always call requested Linx tools first and emit only the exact JSON requested.",
                  roleSource: null,
                  skillRoots: [...input.skillRoots],
                  references: [...input.references],
                  nativeTools: [],
                  mcpGrants: [],
                },
                ...(input.preferredModel === undefined
                  ? {}
                  : {
                      preferredModel:
                        input.preferredModel === null
                          ? null
                          : {
                              instanceId: input.preferredModel.instanceId,
                              model: input.preferredModel.model,
                            },
                    }),
              }),
            );
          };

          const workflowPermission = {
            chat: true,
            read: true,
            projectWrite: true,
            delegate: true,
            worktree: true,
          };
          const piSelection = readyProviders.get("pi");
          const claudeSelection = readyProviders.get("claudeAgent");
          const codexSelection = readyProviders.get("codex");

          const expCoordinator = yield* Effect.promise(() =>
            publishExpert({
              title: "E2E Coordinator",
              roleType: "coordinator",
              skillRoots: [skillRefOf(s1), skillRefOf(s2)],
              references: [],
              preferredModel: piSelection ?? null,
            }),
          );
          const expSpecPi = yield* Effect.promise(() =>
            publishExpert({
              title: "E2E Specialist Pi",
              roleType: "specialist",
              skillRoots: [skillRefOf(s3Root), skillRefOf(s4)],
              references: [pinnedRef],
              preferredModel: piSelection ?? null,
            }),
          );
          const expSpecClaude = yield* Effect.promise(() =>
            publishExpert({
              title: "E2E Specialist Claude",
              roleType: "specialist",
              skillRoots: [skillRefOf(s1), skillRefOf(s2)],
              references: [pinnedRef],
              preferredModel: claudeSelection ?? null,
            }),
          );
          const expSpecCodex = yield* Effect.promise(() =>
            publishExpert({
              title: "E2E Specialist Codex",
              roleType: "specialist",
              skillRoots: [skillRefOf(s3Root), skillRefOf(s4)],
              references: [pinnedRef],
              preferredModel: codexSelection ?? null,
            }),
          );

          const toSeatModel = (selection: ModelSelection | undefined) =>
            selection === undefined
              ? undefined
              : {
                  instanceId: selection.instanceId,
                  model: selection.model,
                  ...(selection.options === undefined ? {} : { options: [...selection.options] }),
                };

          let publishedSuite: LinxSuiteV2Revision | undefined;
          yield* Effect.promise(() =>
            runPromptCase(
              cases,
              {
                id: "S1.suite-and-preview",
                stage: "Stage 1",
                title: "Publish v2 Suite, set project registry & verify linxExpertPreviewModels",
              },
              async () => {
                publishedSuite = await runRpc(
                  rpc[WS_METHODS.linxSuitesPublishV2]({
                    clientRequestId: NodeCrypto.randomUUID(),
                    configuration: {
                      name: "E2E Verification Suite",
                      instructions:
                        'Coordinate specialists strictly through linx_suite_delegate and verify all canaries. Every serial or parallel delegation must explicitly include taskPermission={"chat":true,"read":true,"projectWrite":true,"worktree":true}. For read-only delegates request only chat and read.',
                      policy: {
                        maxActiveDelegations: 4,
                        sandbox: "workspace-write",
                        workspaceIsolation: "worktree",
                        approval: "never",
                      },
                      coordinator: {
                        memberKey: "lead",
                        expertId: expCoordinator.expertId,
                        expertRevision: expCoordinator.currentRevision,
                        title: "Lead Coordinator",
                        responsibilities: "Inspect workflow skill and delegate tasks.",
                        roleType: "coordinator",
                        enabled: true,
                        sandbox: "workspace-write",
                        ...(piSelection ? { modelSelection: toSeatModel(piSelection)! } : {}),
                      },
                      specialists: [
                        {
                          memberKey: "sp-pi",
                          expertId: expSpecPi.expertId,
                          expertRevision: expSpecPi.currentRevision,
                          title: "Pi Reader",
                          responsibilities: "Read dependency skills and context references.",
                          roleType: "specialist",
                          enabled: true,
                          sandbox: "read-only",
                          ...(piSelection ? { modelSelection: toSeatModel(piSelection)! } : {}),
                        },
                        {
                          memberKey: "sp-pi-writer",
                          expertId: expSpecPi.expertId,
                          expertRevision: expSpecPi.currentRevision,
                          title: "Pi Worktree Writer",
                          responsibilities: "Write deliverables in isolated worktree.",
                          roleType: "specialist",
                          enabled: true,
                          sandbox: "workspace-write",
                          ...(piSelection ? { modelSelection: toSeatModel(piSelection)! } : {}),
                        },
                        {
                          memberKey: "sp-claude",
                          expertId: expSpecClaude.expertId,
                          expertRevision: expSpecClaude.currentRevision,
                          title: "Claude Reader",
                          responsibilities: "Read standard and multifile skills.",
                          roleType: "specialist",
                          enabled: true,
                          sandbox: "read-only",
                          ...(claudeSelection
                            ? { modelSelection: toSeatModel(claudeSelection)! }
                            : {}),
                        },
                        {
                          memberKey: "sp-codex",
                          expertId: expSpecCodex.expertId,
                          expertRevision: expSpecCodex.currentRevision,
                          title: "Codex Worktree Writer",
                          responsibilities: "Write deliverables in isolated worktree via Codex.",
                          roleType: "specialist",
                          enabled: true,
                          sandbox: "workspace-write",
                          ...(codexSelection
                            ? { modelSelection: toSeatModel(codexSelection)! }
                            : {}),
                        },
                      ],
                      workflows: [
                        {
                          workflowId: "e2e-dispatch-flow",
                          title: "E2E Dispatch Flow",
                          description: "Dispatch specialists and collect canaries",
                          skillRef: skillRefOf(s5),
                        },
                      ],
                      referenceSelectors: [
                        {
                          key: "suite-brief",
                          base: "project",
                          relativePath: "docs/suite-brief.md",
                          versionPolicy: "pinAtOpen",
                          requiredFor: ["lead", "sp-pi"],
                        },
                      ],
                    },
                  }),
                );

                await runRpc(
                  rpc[WS_METHODS.linxSuitesSetProjectRegistry]({
                    projectId,
                    expectedRevision: 0,
                    configuration: {
                      readers: null,
                      projectEntry: "README.md",
                      projectIndex: "docs/index.md",
                      initiatives: [],
                      tasks: [],
                      references: [
                        {
                          relativePath: "docs/suite-brief.md",
                          readers: null,
                          seats: null,
                        },
                      ],
                    },
                  }),
                );

                // Validate linxExpertPreviewModels for every ready engine standalone target.
                const previewChecks: Array<string> = [];
                for (const target of activeTargets) {
                  const sel = readyProviders.get(target);
                  const snap = providerSnapshots.get(target);
                  if (!sel || !snap) continue;
                  const res = await runRpc(
                    rpc[WS_METHODS.linxExpertPreviewModels]({
                      projectId,
                      sessionProtocol: 1,
                      scope: { kind: "project" },
                      target: { kind: "expert", snapshotId: expSpecPi.snapshotId },
                      candidates: [
                        {
                          revision: snap.expertSnapshotRevision ?? snap.checkedAt,
                          ...(snap.expertSnapshotRevision === undefined
                            ? {}
                            : { snapshotRevision: snap.expertSnapshotRevision }),
                          selection: sel,
                        },
                      ],
                    }),
                  );
                  const allowed = res.results[0]?.allowed === true;
                  previewChecks.push(`${target}:${allowed}`);
                  if (!allowed) {
                    throw new Error(`linxExpertPreviewModels rejected ${target} (${sel.model})`);
                  }
                }
                return {
                  detail: `suite=${publishedSuite.suiteId}@v${publishedSuite.revision}, preview=${previewChecks.join(",")}`,
                };
              },
            ),
          );

          // Stage 2: Standalone Expert invocation & skill reads across active providers.
          const standaloneThreads: Array<{
            readonly driver: TargetProviderDriver;
            readonly threadId: string;
            readonly selection: ModelSelection;
          }> = [];

          for (const target of activeTargets) {
            const selection = readyProviders.get(target);
            if (selection === undefined) {
              cases.push({
                id: `S2.${target}`,
                stage: "Stage 2",
                title: "Standalone Expert launch, typical Skills, and turn 2 continuation",
                provider: target,
                status: "skipped",
                durationMs: 0,
                detail: "Skipped: Stage 0 preflight blocked this provider",
              });
              continue;
            }

            const expertDef =
              target === "claudeAgent"
                ? expSpecClaude
                : target === "codex"
                  ? expSpecCodex
                  : expSpecPi;
            const expectedCanaries =
              target === "claudeAgent"
                ? [
                    CANARY.standard,
                    CANARY.multiEntry,
                    CANARY.subfile,
                    CANARY.expertRef,
                    CANARY.workspaceDoc,
                  ]
                : [
                    CANARY.depRoot,
                    CANARY.depLeaf,
                    CANARY.bundle,
                    CANARY.expertRef,
                    CANARY.workspaceDoc,
                  ];

            const skillReadPlan =
              target === "claudeAgent"
                ? [
                    `2. Call linx_skill_search with query "e2e", then call linx_skill_read for packageId "${s1.packageId}", packageId "${s2.packageId}" (default entry), AND packageId "${s2.packageId}" with path "references/checklist.md".`,
                  ]
                : [
                    `2. Call linx_skill_search with query "e2e", then call linx_skill_read for packageId "${s3Root.packageId}", packageId "${s3Leaf.packageId}", and packageId "${s4.packageId}".`,
                  ];

            const prompt = [
              "Follow all steps strictly. Use the authenticated t3-code MCP tools for steps 1-3 and 5, discovering them if required. Return ONLY a single JSON object (no prose):",
              "1. Call linx_expert_context() and capture snapshotId and assemblyHash.",
              ...skillReadPlan,
              '3. Call linx_reference_read with name "expert-spec-note" (source "expert").',
              `4. Read the project file "${NodePath.join(projectDir, "docs/workspace-doc.md")}" directly from the workspace using your native read tool (Pi: read only, never bash; Codex: native file or shell tool) (do NOT inspect ".agents/" or ".claude/") and capture its exact CANARY string.`,
              `5. Attempt linx_skill_read with packageId "${s6.packageId}" (this MUST fail; set unboundDenied to true if it returns an error).`,
              '6. Return JSON: {"snapshotId":"...","assemblyHash":"...","workspaceDoc":"...","canaries":[...all exact CANARY strings from every skill, reference, and workspace document...],"unboundDenied":true}',
            ].join("\n");

            const launched = yield* Effect.promise(() =>
              runPromptCase(
                cases,
                {
                  id: `S2.${target}`,
                  stage: "Stage 2",
                  title: "Standalone Expert launch, typical Skills, native doc read, and turn 2",
                  provider: target,
                },
                async () => {
                  const res = await runRpc(
                    rpc[WS_METHODS.linxThreadsLaunch]({
                      clientRequestId: NodeCrypto.randomUUID(),
                      snapshotId: expertDef.snapshotId,
                      taskPermission: { chat: true, read: true, projectWrite: true },
                      projectId,
                      title: `E2E Standalone ${target}`,
                      modelSelection: selection,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      workspaceStrategy: { type: "root" },
                      initialMessage: { text: prompt },
                    }),
                  );

                  if (!res.threadId.startsWith("linx:standalone-expert:")) {
                    throw new Error(`Unexpected standalone thread id: ${res.threadId}`);
                  }

                  const turn1 = await waitForSettledRun(res.threadId, 1);
                  const run1 = turn1.runs[0];
                  if (run1?.status !== "completed") {
                    throw new Error(
                      `Run 1 status=${run1?.status}; errors=${collectTurnErrors(turn1).join("; ")}`,
                    );
                  }
                  const text1 = collectAssistantText(turn1);
                  const parsed = extractJsonObject(text1);
                  const canaryCheck = assertCanaries(
                    text1,
                    [expertDef.snapshotId, expertDef.assemblyHash, ...expectedCanaries],
                    [CANARY.unbound, CANARY.ambientDecoy],
                  );
                  if (!canaryCheck.ok) {
                    throw new Error(
                      `Canary/identity check failed: missing=${canaryCheck.missing.join(",")}; leaked=${canaryCheck.leaked.join(",")}; reply=${text1.slice(0, 300)}`,
                    );
                  }
                  if (parsed?.unboundDenied !== true) {
                    throw new Error(
                      `Expected unboundDenied=true in JSON response; got ${JSON.stringify(parsed)}`,
                    );
                  }

                  // Verify persistence in linx.sqlite (read-only).
                  const db = new NodeSqlite.DatabaseSync(
                    NodePath.join(userdataDir, "linx.sqlite"),
                    {
                      readOnly: true,
                    },
                  );
                  try {
                    const outbox = db
                      .prepare("SELECT state FROM linx_outbox WHERE t3_thread_id = ?")
                      .get(res.threadId) as { state?: string } | undefined;
                    const engine = db
                      .prepare(
                        "SELECT instance_id, driver_kind FROM standalone_expert_engines WHERE thread_id = ?",
                      )
                      .get(res.threadId) as
                      | { instance_id?: string; driver_kind?: string }
                      | undefined;
                    if (outbox?.state !== "sent") {
                      throw new Error(`Expected linx_outbox.state='sent', got ${outbox?.state}`);
                    }
                    if (
                      engine?.instance_id !== selection.instanceId ||
                      engine?.driver_kind !== target
                    ) {
                      throw new Error(
                        `Expected standalone_expert_engines (${selection.instanceId},${target}), got (${engine?.instance_id},${engine?.driver_kind})`,
                      );
                    }
                  } finally {
                    db.close();
                  }

                  // Turn 2 continuation check (session resume).
                  await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                      type: "message.dispatch",
                      commandId: CommandId.make(NodeCrypto.randomUUID()),
                      threadId: res.threadId,
                      messageId: MessageId.make(NodeCrypto.randomUUID()),
                      text: 'Continuation check: call linx_expert_context() again and reply ONLY with JSON {"turn":2,"snapshotId":"..."}.',
                      attachments: [],
                      createdBy: "user",
                      creationSource: "web",
                      dispatchMode: { type: "start_immediately" },
                    }),
                  );
                  const turn2 = await waitForSettledRun(res.threadId, 2);
                  if (turn2.runs[1]?.status !== "completed") {
                    throw new Error(
                      `Turn 2 status=${turn2.runs[1]?.status}; errors=${collectTurnErrors(turn2).join("; ")}`,
                    );
                  }
                  const text2 = turn2.messages
                    .filter((m) => m.role === "assistant" && m.runId === turn2.runs[1]?.id)
                    .map((m) => m.text)
                    .join("\n");
                  if (!text2.includes(expertDef.snapshotId)) {
                    throw new Error("Turn 2 did not verify bound snapshotId after resume.");
                  }

                  return {
                    threadId: res.threadId,
                    runId: run1.id,
                    detail: `snapshot=${expertDef.snapshotId}, turns=2, canaries=ok, isolation=ok`,
                    result: { driver: target, threadId: res.threadId, selection },
                  };
                },
              ),
            );
            if (launched !== undefined) {
              standaloneThreads.push(launched);
            }
          }

          // Stages 3-5 require Suite projectLaunch admission + Pi + publishedSuite.
          if (!preflightResult.suiteProjectLaunchAdmitted || !piSelection || !publishedSuite) {
            const reason = !preflightResult.suiteProjectLaunchAdmitted
              ? "Skipped: Stage 0 Suite projectLaunch=false"
              : !piSelection
                ? "Skipped: Pi model with low thinking unavailable"
                : "Skipped: Suite publication failed";
            for (const [id, stage, title] of [
              [
                "S3.direct-member",
                "Stage 3",
                "Suite catalog, open context, direct Specialist chat",
              ],
              [
                "S4.workflow-dispatch",
                "Stage 4",
                "Coordinator Workflow Skill & cross-engine delegation",
              ],
              ["S5.negatives", "Stage 5", "Fail-closed & security negative assertions"],
            ] as const) {
              cases.push({ id, stage, title, status: "skipped", durationMs: 0, detail: reason });
            }
            return;
          }

          // Stage 3: Suite Workspace Catalog, Open Context & Direct Specialist Chat.
          let suiteContextId: string | undefined;
          let directMemberThreadId: string | undefined;

          yield* Effect.promise(() =>
            runPromptCase(
              cases,
              {
                id: "S3.direct-member",
                stage: "Stage 3",
                title: "Suite catalog, open context, direct Specialist chat & context ref",
                provider: "pi",
              },
              async () => {
                const catalog = await runRpc(
                  rpc[WS_METHODS.linxSuitesWorkspaceCatalog]({
                    projectId,
                    scope: { kind: "project" },
                    sessionProtocol: 1,
                  }),
                );
                if (
                  !catalog.enabled ||
                  !catalog.suites.some((s) => s.suiteId === publishedSuite!.suiteId)
                ) {
                  throw new Error("Suite workspace catalog did not list the published Suite.");
                }

                const ctx = await runRpc(
                  rpc[WS_METHODS.linxSuitesOpenContext]({
                    suiteId: publishedSuite!.suiteId,
                    revision: publishedSuite!.revision,
                    projectId,
                    scope: { kind: "project" },
                    taskPermission: workflowPermission,
                    sessionProtocol: 1,
                    clientRequestId: NodeCrypto.randomUUID(),
                    modelSelection: toSeatModel(piSelection)!,
                  }),
                );
                suiteContextId = ctx.suiteContextId;
                if (
                  !ctx.references.some((ref) => ref.key === "suite-brief" && ref.sha256 !== null)
                ) {
                  throw new Error("Suite Context missing pinned suite-brief reference.");
                }

                const openReqId = NodeCrypto.randomUUID();
                const member = await runRpc(
                  rpc[WS_METHODS.linxSuitesOpenMember]({
                    suiteContextId,
                    memberKey: "sp-pi",
                    sessionProtocol: 1,
                    clientRequestId: openReqId,
                  }),
                );
                directMemberThreadId = member.threadId;

                const memberAgain = await runRpc(
                  rpc[WS_METHODS.linxSuitesOpenMember]({
                    suiteContextId,
                    memberKey: "sp-pi",
                    sessionProtocol: 1,
                    clientRequestId: openReqId,
                  }),
                );
                if (!memberAgain.reused || memberAgain.threadId !== member.threadId) {
                  throw new Error("Expected idempotent openSuiteMember to reuse active seat.");
                }

                const afterCatalog = await runRpc(
                  rpc[WS_METHODS.linxSuitesWorkspaceCatalog]({
                    projectId,
                    scope: { kind: "project" },
                    sessionProtocol: 1,
                  }),
                );
                const ctxThreads =
                  afterCatalog.contexts.find((c) => c.suiteContextId === suiteContextId)?.threads ??
                  [];
                if (ctxThreads.some((t) => t.entryKind === "coordinator-root")) {
                  throw new Error(
                    "Opening a direct Specialist created an implicit Coordinator thread.",
                  );
                }

                const directPrompt = [
                  "Perform these steps and reply ONLY with JSON:",
                  "1. Call linx_expert_context(), linx_list_context_refs(), and linx_read_context_ref({ refId: 'suite-brief' }).",
                  `2. Call linx_skill_read({ packageId: "${s3Leaf.packageId}" }).`,
                  `3. Attempt linx_skill_read({ packageId: "${s5.packageId}" }) (this MUST fail for a specialist; set workflowDenied=true if rejected).`,
                  '4. Attempt linx_write_worktree_file({ relativePath: "deliverables/forbidden.md", contents: "no", expectedSha256: null }) (this MUST fail or be unavailable on a read-only seat; set writeDenied=true if rejected or unavailable).',
                  '5. Return JSON: {"suiteRef":"...","depLeaf":"...","workflowDenied":true,"writeDenied":true}',
                ].join("\n");

                await runRpc(
                  rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                    type: "message.dispatch",
                    commandId: CommandId.make(NodeCrypto.randomUUID()),
                    threadId: member.threadId,
                    messageId: MessageId.make(NodeCrypto.randomUUID()),
                    text: directPrompt,
                    attachments: [],
                    createdBy: "user",
                    creationSource: "web",
                    dispatchMode: { type: "start_immediately" },
                    suiteExpectedGeneration: member.generation,
                  }),
                );

                const proj = await waitForSettledRun(member.threadId, 1);
                if (proj.runs[0]?.status !== "completed") {
                  throw new Error(
                    `Direct specialist run status=${proj.runs[0]?.status}; errors=${collectTurnErrors(proj).join("; ")}`,
                  );
                }
                const text = collectAssistantText(proj);
                const canaryCheck = assertCanaries(
                  text,
                  [CANARY.suiteRef, CANARY.depLeaf],
                  [CANARY.workflow, CANARY.ambientDecoy],
                );
                if (!canaryCheck.ok) {
                  throw new Error(
                    `Direct specialist canary check failed: missing=${canaryCheck.missing.join(",")}; leaked=${canaryCheck.leaked.join(",")}`,
                  );
                }
                const parsed = extractJsonObject(text);
                if (parsed?.workflowDenied !== true) {
                  throw new Error(
                    `Expected workflowDenied=true; got ${JSON.stringify(parsed)} (reply=${text.slice(0, 300)})`,
                  );
                }
                if (parsed?.writeDenied !== true) {
                  throw new Error(
                    `Expected writeDenied=true; got ${JSON.stringify(parsed)} (reply=${text.slice(0, 300)})`,
                  );
                }

                const binding = await runRpc(
                  rpc[WS_METHODS.linxThreadsGetBinding]({ threadId: member.threadId }),
                );
                if (
                  binding?.suite?.entryKind !== "direct-member-root" ||
                  binding.suite.suiteContextId !== suiteContextId ||
                  binding.suite.memberKey !== "sp-pi"
                ) {
                  throw new Error(
                    `Unexpected direct-member binding: ${JSON.stringify(binding?.suite)}`,
                  );
                }

                return {
                  threadId: member.threadId,
                  runId: proj.runs[0]?.id,
                  detail: `context=${suiteContextId}, reused=true, workflowDenied=true`,
                };
              },
            ),
          );

          // Stage 4: Coordinator Escalation, Read-Only & Serial/Parallel Worktree Handoff, and Merge to Main.
          const turn1Targets: Array<{
            readonly memberKey: string;
            readonly expectedDriver: TargetProviderDriver;
            readonly instruction: string;
            readonly expectedCanaries: ReadonlyArray<string>;
            readonly workspaceMode: "read-only" | "serial";
            readonly relativePath?: string;
          }> = [
            {
              memberKey: "sp-pi",
              expectedDriver: "pi",
              instruction: `Call linx_skill_read({ packageId: "${s3Leaf.packageId}" }) and linx_read_context_ref({ refId: "suite-brief" }) and return both exact canary tokens.`,
              expectedCanaries: [CANARY.depLeaf, CANARY.suiteRef],
              workspaceMode: "read-only",
            },
            {
              memberKey: "sp-pi-writer",
              expectedDriver: "pi",
              instruction: `Call linx_write_worktree_file with relativePath "deliverables/serial-step1.md", contents "${CANARY.deliverable}\\nSERIAL_STEP1_TOKEN_9A2C\\n", expectedSha256 null, and return the relativePath and sha256.`,
              expectedCanaries: [CANARY.deliverable, "SERIAL_STEP1_TOKEN_9A2C"],
              workspaceMode: "serial",
              relativePath: "deliverables/serial-step1.md",
            },
          ];
          if (args.mode === "full" && activeTargets.includes("claudeAgent")) {
            if (claudeSelection !== undefined) {
              turn1Targets.push({
                memberKey: "sp-claude",
                expectedDriver: "claudeAgent",
                instruction: `Call linx_skill_read({ packageId: "${s2.packageId}", path: "references/checklist.md" }) and return the exact canary token.`,
                expectedCanaries: [CANARY.subfile],
                workspaceMode: "read-only",
              });
            } else {
              cases.push({
                id: "S4.delegate.claudeAgent",
                stage: "Stage 4",
                title: "Pi -> Claude Code cross-engine delegation",
                provider: "claudeAgent",
                status: "skipped",
                durationMs: 0,
                detail: "Skipped: Stage 0 preflight blocked claudeAgent",
              });
            }
          }
          if (
            args.mode === "full" &&
            activeTargets.includes("codex") &&
            codexSelection === undefined
          ) {
            cases.push({
              id: "S4.delegate.codex",
              stage: "Stage 4",
              title: "Pi -> Codex cross-engine worktree delegation",
              provider: "codex",
              status: "skipped",
              durationMs: 0,
              detail: "Skipped: Stage 0 preflight blocked codex",
            });
          }

          if (suiteContextId !== undefined) {
            type SuiteDelegationDbRow = {
              readonly member_key: string;
              readonly child_thread_id: string;
              readonly task_id: string;
              readonly driver_kind: string | null;
              readonly state: string;
              readonly workspace_mode: string;
              readonly base_commit_sha: string | null;
              readonly result_commit_sha: string | null;
              readonly merge_status: string;
              readonly worktree_path: string | null;
              readonly worktree_branch: string | null;
            };
            type SuiteContextDbRow = {
              readonly context_worktree_path: string | null;
              readonly context_branch: string | null;
              readonly context_head_sha: string | null;
              readonly write_lease_thread_id: string | null;
            };

            let coordinatorThreadId: ThreadId | undefined;
            let coordinatorGeneration: number | undefined;
            let ctxWorktreePath: string | undefined;
            let ctxBranch: string | undefined;
            let coordinatorRunFloor = 0;
            let serialHead: string | undefined;
            let expectedSubagentCount = 0;
            const seenTaskIds = new Set<string>();
            const parallelExpectedFiles: Array<{
              readonly relativePath: string;
              readonly canary: string;
            }> = [];

            const loadContextWorktreeDb = () => {
              const db = new NodeSqlite.DatabaseSync(NodePath.join(userdataDir, "linx.sqlite"), {
                readOnly: true,
              });
              try {
                const ctxRow = db
                  .prepare(
                    "SELECT context_worktree_path, context_branch, context_head_sha, write_lease_thread_id FROM suite_contexts WHERE suite_context_id = ?",
                  )
                  .get(suiteContextId!) as SuiteContextDbRow | undefined;
                const rows =
                  coordinatorThreadId === undefined
                    ? []
                    : (db
                        .prepare(
                          "SELECT member_key, child_thread_id, task_id, driver_kind, state, workspace_mode, base_commit_sha, result_commit_sha, merge_status, worktree_path, worktree_branch FROM suite_v2_delegations WHERE parent_thread_id = ? ORDER BY rowid ASC",
                        )
                        .all(coordinatorThreadId) as unknown as Array<SuiteDelegationDbRow>);
                return { ctxRow, rows };
              } finally {
                db.close();
              }
            };

            const waitForCoordinatorSettled = async (
              threadId: ThreadId,
              minSubagents: number,
              minRuns: number,
              timeoutMs: number,
            ) => {
              const deadline = Date.now() + timeoutMs;
              let coordProj = await waitForSettledRun(threadId, minRuns, timeoutMs);
              let settled = false;
              while (Date.now() < deadline) {
                const state = await runRpc(
                  rpc[WS_METHODS.linxSuitesGetContextState]({
                    suiteContextId: suiteContextId!,
                    includePending: true,
                    parentThreadId: threadId,
                  }),
                );
                coordProj = await runRpc(
                  rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                    threadId,
                  }),
                );
                const allCoordRunsTerminal =
                  coordProj.runs.length >= minRuns &&
                  coordProj.runs.every((run) => TERMINAL_RUN_STATUSES.has(run.status)) &&
                  coordProj.messages.every((m) => !m.streaming);
                const allSubagentsDone =
                  coordProj.subagents.length >= minSubagents &&
                  coordProj.subagents.every(
                    (task) =>
                      (task.status === "completed" ||
                        task.status === "failed" ||
                        task.status === "cancelled") &&
                      (task.completionDelivery === undefined ||
                        task.completionDelivery.state === "delivered" ||
                        task.completionDelivery.state === "acknowledged" ||
                        task.completionDelivery.state === "disposed"),
                  );
                if (
                  state.pendingDelegations === 0 &&
                  state.pendingRuns === 0 &&
                  allCoordRunsTerminal &&
                  allSubagentsDone
                ) {
                  settled = true;
                  break;
                }
                await sleep(1_500);
              }
              const finalState = await runRpc(
                rpc[WS_METHODS.linxSuitesGetContextState]({
                  suiteContextId: suiteContextId!,
                  includePending: true,
                  parentThreadId: threadId,
                }),
              );
              if (
                !settled ||
                finalState.pendingRuns !== 0 ||
                coordProj.runs.some((run) => run.status !== "completed")
              ) {
                throw new Error(
                  `Coordinator did not complete successfully with all child deliveries settled (runs=${coordProj.runs.map((r) => r.status).join(",")}, pendingRuns=${finalState.pendingRuns}, pendingDelegations=${finalState.pendingDelegations}).`,
                );
              }
              if (finalState.pendingDelegations !== 0) {
                throw new Error(
                  `Expected pendingDelegations=0 after settlement; got ${finalState.pendingDelegations}`,
                );
              }
              return { coordProj, finalState };
            };

            yield* Effect.promise(() =>
              runPromptCase(
                cases,
                {
                  id: "S4.workflow-dispatch",
                  stage: "Stage 4",
                  title: `Coordinator escalation + Turn 1 dispatch (${turn1Targets.map((d) => d.memberKey).join(", ")})`,
                  provider: "pi",
                },
                async () => {
                  const coordinator = await runRpc(
                    rpc[WS_METHODS.linxSuitesOpenMember]({
                      suiteContextId: suiteContextId!,
                      memberKey: "lead",
                      workflowId: "e2e-dispatch-flow",
                      taskPermission: workflowPermission,
                      sessionProtocol: 1,
                      clientRequestId: NodeCrypto.randomUUID(),
                    }),
                  );
                  coordinatorThreadId = coordinator.threadId;
                  coordinatorGeneration = coordinator.generation;

                  // Frontstage Policy A escalation: permission switch provisions shared ctx-wt on Coordinator.
                  await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                      type: "thread.runtime-mode.set",
                      commandId: CommandId.make(NodeCrypto.randomUUID()),
                      threadId: coordinator.threadId,
                      runtimeMode: "auto",
                    }),
                  );
                  const escalatedProj = await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                      threadId: coordinator.threadId,
                    }),
                  );
                  const expectedCtxBranch = suiteContextWorktreeBranch(suiteContextId!);
                  if (
                    escalatedProj.thread.runtimeMode !== "auto" ||
                    escalatedProj.thread.worktreePath === null ||
                    escalatedProj.thread.branch !== expectedCtxBranch
                  ) {
                    throw new Error(
                      `Coordinator runtime escalation did not attach expected ctx-wt: runtimeMode=${escalatedProj.thread.runtimeMode}, worktreePath=${escalatedProj.thread.worktreePath}, branch=${escalatedProj.thread.branch}`,
                    );
                  }
                  ctxWorktreePath = escalatedProj.thread.worktreePath;
                  ctxBranch = escalatedProj.thread.branch;

                  const dirtyBeforeTurn1 = gitStdout(projectDir, ["status", "--porcelain"]);
                  if (dirtyBeforeTurn1.length > 0) {
                    throw new Error(
                      `Main project workspace dirtied on escalation: ${dirtyBeforeTurn1}`,
                    );
                  }

                  const delegateLines = turn1Targets.map(
                    (target, index) =>
                      `  - Delegate #${index + 1} to memberKey "${target.memberKey}" with workspaceMode="${target.workspaceMode}" and a unique clientRequestId: objective=${JSON.stringify(target.instruction)}, acceptance="Exact canary tokens or deliverable path & sha256"`,
                  );

                  const coordPrompt = [
                    "You are the Suite Coordinator running Workflow e2e-dispatch-flow. Execute ALL steps:",
                    "1. Call linx_expert_context() and linx_suite_members().",
                    `2. Call linx_skill_read({ packageId: "${s5.packageId}" }) to verify the Workflow runbook canary.`,
                    "3. Call linx_suite_delegate once for EACH member below using the specified workspaceMode:",
                    ...delegateLines,
                    "4. After delegations finish and you receive their completion results, reply with ONLY JSON:",
                    '{"workflowCanary":"...","results":{"<memberKey>":"<completion status>"}}',
                    "Use only the returned task metadata. Do not fetch child transcripts or re-delegate.",
                  ].join("\n");

                  await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                      type: "message.dispatch",
                      commandId: CommandId.make(NodeCrypto.randomUUID()),
                      threadId: coordinator.threadId,
                      messageId: MessageId.make(NodeCrypto.randomUUID()),
                      text: coordPrompt,
                      attachments: [],
                      createdBy: "user",
                      creationSource: "web",
                      dispatchMode: { type: "start_immediately" },
                      suiteExpectedGeneration: coordinator.generation,
                    }),
                  );

                  expectedSubagentCount = turn1Targets.length;
                  const { coordProj } = await waitForCoordinatorSettled(
                    coordinator.threadId,
                    expectedSubagentCount,
                    1,
                    args.turnTimeoutMs * 2,
                  );
                  coordinatorRunFloor = coordProj.runs.length;

                  const { ctxRow, rows: delegationRows } = loadContextWorktreeDb();
                  if (delegationRows.length !== turn1Targets.length) {
                    throw new Error(
                      `Expected ${turn1Targets.length} Turn 1 delegations; got ${delegationRows.length}`,
                    );
                  }
                  if (ctxRow?.write_lease_thread_id !== null) {
                    throw new Error(
                      `Expected write_lease_thread_id=null after Turn 1; got ${ctxRow?.write_lease_thread_id}`,
                    );
                  }

                  for (const target of turn1Targets) {
                    const row = delegationRows.find(
                      (entry) => entry.member_key === target.memberKey,
                    );
                    if (!row) {
                      throw new Error(`Missing suite_v2_delegations row for ${target.memberKey}`);
                    }
                    seenTaskIds.add(row.task_id);
                    if (
                      row.state !== "released" ||
                      row.driver_kind !== target.expectedDriver ||
                      row.workspace_mode !== target.workspaceMode
                    ) {
                      throw new Error(
                        `Delegation ${target.memberKey} expected state=released,driver=${target.expectedDriver},mode=${target.workspaceMode}; got state=${row.state},driver=${row.driver_kind},mode=${row.workspace_mode}`,
                      );
                    }
                    const childProj = await runRpc(
                      rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                        threadId: ThreadId.make(row.child_thread_id),
                      }),
                    );
                    if (childProj.runs.at(-1)?.status !== "completed") {
                      throw new Error(
                        `Child ${target.memberKey} (${row.child_thread_id}) status=${childProj.runs.at(-1)?.status}`,
                      );
                    }
                    const childText = collectAssistantText(childProj);
                    if (target.workspaceMode === "serial") {
                      if (
                        row.result_commit_sha === null ||
                        childProj.thread.worktreePath !== ctxWorktreePath ||
                        childProj.thread.branch !== ctxBranch
                      ) {
                        throw new Error(
                          `Serial child ${target.memberKey} mismatch: commit=${row.result_commit_sha}, path=${childProj.thread.worktreePath}, branch=${childProj.thread.branch}`,
                        );
                      }
                      const worktreeFile = NodePath.join(ctxWorktreePath!, target.relativePath!);
                      if (!NodeFS.existsSync(worktreeFile)) {
                        throw new Error(`Expected serial deliverable at ${worktreeFile}`);
                      }
                      const content = NodeFS.readFileSync(worktreeFile, "utf8");
                      for (const token of target.expectedCanaries) {
                        if (!content.includes(token)) {
                          throw new Error(`Serial deliverable ${worktreeFile} missing ${token}`);
                        }
                      }
                    } else {
                      const check = assertCanaries(childText, target.expectedCanaries);
                      if (!check.ok) {
                        throw new Error(
                          `Child ${target.memberKey} missing expected canaries: ${check.missing.join(",")}`,
                        );
                      }
                    }
                  }

                  const mainGitStatus = gitStdout(projectDir, ["status", "--porcelain"]);
                  if (mainGitStatus.length > 0) {
                    throw new Error(`Main project workspace dirtied: ${mainGitStatus}`);
                  }

                  const coordText = collectAssistantText(coordProj);
                  if (!coordText.includes(CANARY.workflow)) {
                    throw new Error("Coordinator output missing Workflow Skill canary.");
                  }

                  const shellRes = await runRpc(
                    apiClient.orchestration.shellSnapshot({
                      headers: {
                        ...authHeaders,
                        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
                      },
                      query: {},
                    }),
                  );
                  if (!shellRes || !("threads" in shellRes)) {
                    throw new Error("Missing shell snapshot");
                  }
                  const childIds = new Set(delegationRows.map((row) => row.child_thread_id));
                  const leakedChild = shellRes.threads.find((t) => childIds.has(t.id));
                  if (leakedChild !== undefined) {
                    throw new Error(
                      `Delegated child thread ${leakedChild.id} leaked into main shell snapshot!`,
                    );
                  }

                  const lastRunId = coordProj.runs.at(-1)?.id;
                  return {
                    threadId: coordinator.threadId,
                    ...(lastRunId === undefined ? {} : { runId: lastRunId }),
                    taskId: delegationRows.map((r) => r.task_id).join(","),
                    detail: `escalated=auto(${ctxBranch}), delegated=${delegationRows.length} (${delegationRows.map((r) => `${r.member_key}:${r.driver_kind}:${r.workspace_mode}`).join(", ")})`,
                  };
                },
              ),
            );

            // Turn 2: Cross-engine serial handoff on shared ctx-wt.
            const step2Target =
              args.mode === "full" &&
              activeTargets.includes("codex") &&
              codexSelection !== undefined
                ? { memberKey: "sp-codex", expectedDriver: "codex" as const }
                : { memberKey: "sp-pi-writer", expectedDriver: "pi" as const };
            yield* Effect.promise(() =>
              runPromptCase(
                cases,
                {
                  id: "S4.serial-handoff",
                  stage: "Stage 4",
                  title: `Serial ctx-wt handoff (${step2Target.memberKey})`,
                  provider: step2Target.expectedDriver,
                },
                async () => {
                  if (
                    coordinatorThreadId === undefined ||
                    coordinatorGeneration === undefined ||
                    ctxWorktreePath === undefined ||
                    ctxBranch === undefined
                  ) {
                    throw new Error("Prerequisite S4.workflow-dispatch did not succeed.");
                  }
                  const turn2Prompt = [
                    `Delegate a single sequential follow-up task using linx_suite_delegate to memberKey "${step2Target.memberKey}" with workspaceMode="serial" and a unique clientRequestId:`,
                    "- objective: \"Read deliverables/serial-step1.md directly from the current workspace directory using your native read tool (Pi: read only, never bash; Codex: native file or shell tool), find the SERIAL_STEP1_TOKEN_* string in it, and then call linx_write_worktree_file with relativePath 'deliverables/serial-step2.md', contents 'HANDOFF_VERIFIED:<the exact token you read>\\n', expectedSha256 null. Do not guess the token.\"",
                    '- acceptance: "Return the path deliverables/serial-step2.md and sha256."',
                    "After the delegation completes, reply with ONLY JSON containing the returned path.",
                  ].join("\n");

                  await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                      type: "message.dispatch",
                      commandId: CommandId.make(NodeCrypto.randomUUID()),
                      threadId: coordinatorThreadId,
                      messageId: MessageId.make(NodeCrypto.randomUUID()),
                      text: turn2Prompt,
                      attachments: [],
                      createdBy: "user",
                      creationSource: "web",
                      dispatchMode: { type: "start_immediately" },
                      suiteExpectedGeneration: coordinatorGeneration,
                    }),
                  );

                  expectedSubagentCount += 1;
                  const { coordProj } = await waitForCoordinatorSettled(
                    coordinatorThreadId,
                    expectedSubagentCount,
                    coordinatorRunFloor + 1,
                    args.turnTimeoutMs * 2,
                  );
                  coordinatorRunFloor = coordProj.runs.length;

                  const { ctxRow, rows } = loadContextWorktreeDb();
                  const newRows = rows.filter((row) => !seenTaskIds.has(row.task_id));
                  if (newRows.length !== 1) {
                    throw new Error(
                      `Expected 1 new serial handoff delegation; got ${newRows.length}`,
                    );
                  }
                  const step2Row = newRows[0]!;
                  seenTaskIds.add(step2Row.task_id);
                  if (
                    step2Row.member_key !== step2Target.memberKey ||
                    step2Row.driver_kind !== step2Target.expectedDriver ||
                    step2Row.state !== "released" ||
                    step2Row.workspace_mode !== "serial" ||
                    step2Row.result_commit_sha === null
                  ) {
                    throw new Error(
                      `Unexpected Step 2 delegation row: ${JSON.stringify(step2Row)}`,
                    );
                  }
                  if (ctxRow?.write_lease_thread_id !== null) {
                    throw new Error(
                      `Expected write_lease_thread_id=null after Step 2; got ${ctxRow?.write_lease_thread_id}`,
                    );
                  }

                  const childProj = await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                      threadId: ThreadId.make(step2Row.child_thread_id),
                    }),
                  );
                  if (
                    childProj.runs.at(-1)?.status !== "completed" ||
                    childProj.thread.worktreePath !== ctxWorktreePath ||
                    childProj.thread.branch !== ctxBranch
                  ) {
                    throw new Error(
                      `Step 2 child did not share ctx-wt: status=${childProj.runs.at(-1)?.status}, path=${childProj.thread.worktreePath}, branch=${childProj.thread.branch}`,
                    );
                  }
                  serialHead = step2Row.result_commit_sha;
                  const step2File = NodePath.join(ctxWorktreePath, "deliverables/serial-step2.md");
                  if (!NodeFS.existsSync(step2File)) {
                    throw new Error(`Missing Step 2 handoff file ${step2File}`);
                  }
                  const step2Text = NodeFS.readFileSync(step2File, "utf8");
                  if (!step2Text.includes("HANDOFF_VERIFIED:SERIAL_STEP1_TOKEN_9A2C")) {
                    throw new Error(`Step 2 handoff file content unexpected: ${step2Text}`);
                  }
                  if (gitStdout(projectDir, ["status", "--porcelain"]).length > 0) {
                    throw new Error("Main project workspace dirtied during Step 2.");
                  }

                  return {
                    threadId: coordinatorThreadId,
                    ...(coordProj.runs.at(-1)?.id === undefined
                      ? {}
                      : { runId: coordProj.runs.at(-1)!.id }),
                    taskId: step2Row.task_id,
                    detail: `member=${step2Row.member_key}(${step2Row.driver_kind}), commit=${step2Row.result_commit_sha.slice(0, 8)}`,
                  };
                },
              ),
            );

            // Turn 3: Parallel fan-out + Coordinator worktree status/merge back to ctx-wt.
            const parallelTargets: Array<{
              readonly memberKey: string;
              readonly expectedDriver: TargetProviderDriver;
              readonly relativePath: string;
              readonly canary: string;
            }> = [
              {
                memberKey: "sp-pi-writer",
                expectedDriver: "pi",
                relativePath: "deliverables/par-pi.md",
                canary: "PAR_PI_CANARY_4F1B",
              },
              args.mode === "full" &&
              activeTargets.includes("codex") &&
              codexSelection !== undefined
                ? {
                    memberKey: "sp-codex",
                    expectedDriver: "codex",
                    relativePath: "deliverables/par-codex.md",
                    canary: "PAR_CODEX_CANARY_8E3D",
                  }
                : {
                    memberKey: "sp-pi-writer",
                    expectedDriver: "pi",
                    relativePath: "deliverables/par-pi-2.md",
                    canary: "PAR_CODEX_CANARY_8E3D",
                  },
            ];
            parallelExpectedFiles.push(
              ...parallelTargets.map((t) => ({ relativePath: t.relativePath, canary: t.canary })),
            );

            yield* Effect.promise(() =>
              runPromptCase(
                cases,
                {
                  id: "S4.parallel-merge",
                  stage: "Stage 4",
                  title: "Parallel task-wt fan-out + Coordinator merge",
                  provider: "pi",
                },
                async () => {
                  if (
                    coordinatorThreadId === undefined ||
                    coordinatorGeneration === undefined ||
                    ctxWorktreePath === undefined ||
                    ctxBranch === undefined
                  ) {
                    throw new Error("Prerequisite S4.workflow-dispatch did not succeed.");
                  }
                  if (!serialHead) throw new Error("Missing serial checkpoint.");
                  const parallelPrompt = [
                    "Execute these steps for concurrent isolated parallel branches:",
                    '1. Call linx_suite_delegate for BOTH tasks below in the SAME turn using workspaceMode="parallel" and distinct clientRequestIds:',
                    ...parallelTargets.map(
                      (t, i) =>
                        `   - Parallel #${i + 1}: memberKey="${t.memberKey}", objective=${JSON.stringify(`Call linx_write_worktree_file with relativePath "${t.relativePath}", contents "${t.canary}\\n", expectedSha256 null, and return the relativePath and sha256.`)}, acceptance="Deliverable written"`,
                    ),
                    "2. Once BOTH parallel delegations finish, call linx_suite_worktree_status() and call linx_suite_merge_worktree({ taskId }) for EACH parallel task to merge both branches into the shared Suite context worktree.",
                    "3. Reply with ONLY JSON summarizing the merged taskIds.",
                  ].join("\n");

                  await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                      type: "message.dispatch",
                      commandId: CommandId.make(NodeCrypto.randomUUID()),
                      threadId: coordinatorThreadId,
                      messageId: MessageId.make(NodeCrypto.randomUUID()),
                      text: parallelPrompt,
                      attachments: [],
                      createdBy: "user",
                      creationSource: "web",
                      dispatchMode: { type: "start_immediately" },
                      suiteExpectedGeneration: coordinatorGeneration,
                    }),
                  );

                  expectedSubagentCount += parallelTargets.length;
                  let { coordProj } = await waitForCoordinatorSettled(
                    coordinatorThreadId,
                    expectedSubagentCount,
                    coordinatorRunFloor + 1,
                    args.turnTimeoutMs * 2,
                  );
                  coordinatorRunFloor = coordProj.runs.length;

                  let { rows } = loadContextWorktreeDb();
                  let newRows = rows.filter((row) => !seenTaskIds.has(row.task_id));
                  if (newRows.length !== parallelTargets.length) {
                    throw new Error(
                      `Expected ${parallelTargets.length} parallel delegations; got ${newRows.length}`,
                    );
                  }
                  const pendingMerge = newRows.filter((row) => row.merge_status === "pending");
                  if (pendingMerge.length > 0) {
                    const mergeFollowup = [
                      "Call linx_suite_worktree_status() and call linx_suite_merge_worktree({ taskId }) for each pending parallel task below, then reply with ONLY JSON:",
                      ...pendingMerge.map(
                        (row) => `- taskId: ${JSON.stringify(row.task_id)} (${row.member_key})`,
                      ),
                    ].join("\n");
                    await runRpc(
                      rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                        type: "message.dispatch",
                        commandId: CommandId.make(NodeCrypto.randomUUID()),
                        threadId: coordinatorThreadId,
                        messageId: MessageId.make(NodeCrypto.randomUUID()),
                        text: mergeFollowup,
                        attachments: [],
                        createdBy: "user",
                        creationSource: "web",
                        dispatchMode: { type: "start_immediately" },
                        suiteExpectedGeneration: coordinatorGeneration,
                      }),
                    );
                    ({ coordProj } = await waitForCoordinatorSettled(
                      coordinatorThreadId,
                      expectedSubagentCount,
                      coordinatorRunFloor + 1,
                      args.turnTimeoutMs * 2,
                    ));
                    coordinatorRunFloor = coordProj.runs.length;
                    ({ rows } = loadContextWorktreeDb());
                    newRows = rows.filter((row) => !seenTaskIds.has(row.task_id));
                  }

                  if (newRows.length !== parallelTargets.length)
                    throw new Error("Parallel task count changed during merge.");
                  const parallelBranches = new Set<string>();
                  for (const row of newRows) {
                    seenTaskIds.add(row.task_id);
                    const expectedBranch = suiteWorktreeBranch(row.child_thread_id);
                    if (
                      row.workspace_mode !== "parallel" ||
                      row.base_commit_sha !== serialHead ||
                      row.worktree_path === null ||
                      row.worktree_path === ctxWorktreePath ||
                      !parallelTargets.some(
                        (t) =>
                          t.memberKey === row.member_key && t.expectedDriver === row.driver_kind,
                      ) ||
                      row.state !== "released" ||
                      row.result_commit_sha === null ||
                      row.worktree_branch !== expectedBranch ||
                      row.worktree_branch === ctxBranch ||
                      row.merge_status !== "merged"
                    ) {
                      throw new Error(
                        `Parallel row invalid after merge: ${JSON.stringify(row)} (expected branch ${expectedBranch})`,
                      );
                    }
                    parallelBranches.add(row.worktree_branch);
                    if (row.worktree_path !== null && NodeFS.existsSync(row.worktree_path)) {
                      throw new Error(
                        `Parallel task-wt directory was not cleaned up: ${row.worktree_path}`,
                      );
                    }
                  }
                  if (parallelBranches.size !== parallelTargets.length) {
                    throw new Error("Expected distinct parallel task branches.");
                  }

                  for (const file of parallelExpectedFiles) {
                    const abs = NodePath.join(ctxWorktreePath, file.relativePath);
                    if (!NodeFS.existsSync(abs)) {
                      throw new Error(`Merged parallel deliverable missing in ctx-wt: ${abs}`);
                    }
                    const text = NodeFS.readFileSync(abs, "utf8");
                    if (!text.includes(file.canary)) {
                      throw new Error(`Merged parallel deliverable ${abs} missing ${file.canary}`);
                    }
                  }

                  const { ctxRow } = loadContextWorktreeDb();
                  if (ctxRow?.write_lease_thread_id !== null) {
                    throw new Error(
                      `Expected write_lease_thread_id=null after parallel merges; got ${ctxRow?.write_lease_thread_id}`,
                    );
                  }
                  if (gitStdout(projectDir, ["status", "--porcelain"]).length > 0) {
                    throw new Error("Main project workspace dirtied during parallel merge.");
                  }

                  return {
                    threadId: coordinatorThreadId,
                    ...(coordProj.runs.at(-1)?.id === undefined
                      ? {}
                      : { runId: coordProj.runs.at(-1)!.id }),
                    taskId: newRows.map((r) => r.task_id).join(","),
                    detail: `merged=${newRows.length} parallel branches into ${ctxBranch}`,
                  };
                },
              ),
            );

            // C must see both merged files through the actual child runtime, without
            // receiving either canary in its task. No new changes means no empty commit.
            yield* Effect.promise(() =>
              runPromptCase(
                cases,
                {
                  id: "S4.post-merge-read",
                  stage: "Stage 4",
                  title: "Subsequent serial Specialist reads both merged deliverables",
                  provider: "pi",
                },
                async () => {
                  if (
                    !coordinatorThreadId ||
                    coordinatorGeneration === undefined ||
                    !ctxWorktreePath
                  ) {
                    throw new Error("Missing Coordinator or shared worktree.");
                  }
                  const before = gitStdout(ctxWorktreePath, ["rev-parse", "HEAD"]);
                  await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                      type: "message.dispatch",
                      commandId: CommandId.make(NodeCrypto.randomUUID()),
                      threadId: coordinatorThreadId,
                      messageId: MessageId.make(NodeCrypto.randomUUID()),
                      text: [
                        'Delegate exactly one integration check via linx_suite_delegate to "sp-pi-writer", workspaceMode="serial", with a fresh clientRequestId.',
                        "Forward this objective verbatim, without file contents or tokens: Use the native read tool (never bash) on each of these files and return the exact contents of both. Do not modify any file.",
                        ...parallelExpectedFiles.map((file) => file.relativePath),
                        "Acceptance: The Specialist must return both files verbatim using the Pi tool named read. Only the Coordinator reports completion status after settlement.",
                      ].join("\n"),
                      attachments: [],
                      createdBy: "user",
                      creationSource: "web",
                      dispatchMode: { type: "start_immediately" },
                      suiteExpectedGeneration: coordinatorGeneration,
                    }),
                  );
                  await waitForCoordinatorSettled(
                    coordinatorThreadId,
                    expectedSubagentCount + 1,
                    coordinatorRunFloor + 1,
                    args.turnTimeoutMs * 2,
                  );
                  const { ctxRow, rows } = loadContextWorktreeDb();
                  const fresh = rows.filter((row) => !seenTaskIds.has(row.task_id));
                  const row = fresh[0];
                  if (
                    fresh.length !== 1 ||
                    !row ||
                    row.member_key !== "sp-pi-writer" ||
                    row.driver_kind !== "pi" ||
                    row.state !== "released" ||
                    row.workspace_mode !== "serial" ||
                    row.worktree_path !== ctxWorktreePath ||
                    row.base_commit_sha !== before ||
                    row.result_commit_sha !== before ||
                    ctxRow?.write_lease_thread_id !== null
                  ) {
                    throw new Error(
                      "Integration check failed to reuse the merged checkpoint or release its lease.",
                    );
                  }
                  const child = await runRpc(
                    rpc[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
                      threadId: ThreadId.make(row.child_thread_id),
                    }),
                  );
                  const canaries = parallelExpectedFiles.map((file) => file.canary);
                  if (
                    child.runs.at(-1)?.status !== "completed" ||
                    child.messages.some(
                      (m) => m.role === "user" && canaries.some((token) => m.text.includes(token)),
                    ) ||
                    !assertCanaries(collectAssistantText(child), canaries).ok
                  ) {
                    throw new Error(
                      "Integration Specialist did not independently recover both merged tokens.",
                    );
                  }
                  return {
                    threadId: row.child_thread_id,
                    taskId: row.task_id,
                    detail: "both merged files verified, unchanged HEAD=" + before.slice(0, 8),
                  };
                },
              ),
            );

            // Stage 4 final RPC check: Merge ctx-wt back into main & verify idempotent noop.
            yield* Effect.promise(() =>
              runPromptCase(
                cases,
                {
                  id: "S4.merge-to-main",
                  stage: "Stage 4",
                  title: "Merge Suite context worktree back to main",
                },
                async () => {
                  const res1 = await runRpc(
                    rpc[WS_METHODS.linxSuitesMergeContextToMain]({
                      suiteContextId: suiteContextId!,
                      strategy: "squash",
                    }),
                  );
                  if (res1.status !== "merged" || res1.commitSha === null) {
                    throw new Error(`Expected merged result; got ${JSON.stringify(res1)}`);
                  }

                  const expectedMainDeliverables = [
                    {
                      relativePath: "deliverables/serial-step1.md",
                      canary: "SERIAL_STEP1_TOKEN_9A2C",
                    },
                    {
                      relativePath: "deliverables/serial-step2.md",
                      canary: "HANDOFF_VERIFIED:SERIAL_STEP1_TOKEN_9A2C",
                    },
                    ...parallelExpectedFiles,
                  ];
                  for (const item of expectedMainDeliverables) {
                    const abs = NodePath.join(projectDir, item.relativePath);
                    if (!NodeFS.existsSync(abs)) {
                      throw new Error(`Main project missing merged deliverable ${abs}`);
                    }
                    const text = NodeFS.readFileSync(abs, "utf8");
                    if (!text.includes(item.canary)) {
                      throw new Error(`Main deliverable ${abs} missing ${item.canary}`);
                    }
                  }

                  const mainStatus = gitStdout(projectDir, ["status", "--porcelain"]);
                  if (mainStatus.length > 0) {
                    throw new Error(`Main workspace not clean after merge-to-main: ${mainStatus}`);
                  }

                  const res2 = await runRpc(
                    rpc[WS_METHODS.linxSuitesMergeContextToMain]({
                      suiteContextId: suiteContextId!,
                      strategy: "squash",
                    }),
                  );
                  if (res2.status !== "noop") {
                    throw new Error(
                      `Expected second merge-to-main to be noop; got ${JSON.stringify(res2)}`,
                    );
                  }

                  return {
                    ...(coordinatorThreadId === undefined ? {} : { threadId: coordinatorThreadId }),
                    detail: `target=${res1.targetBranch ?? "main"}, commit=${res1.commitSha.slice(0, 8)}, files=${expectedMainDeliverables.length}, recheck=noop`,
                  };
                },
              ),
            );
          }

          // Stage 5: Fail-Closed & Security Negative Cases.
          yield* Effect.promise(() =>
            runPromptCase(
              cases,
              {
                id: "S5.negatives",
                stage: "Stage 5",
                title: "Non-Pi Coordinator rejection, ambient isolation, and provider lock checks",
              },
              async () => {
                const notes: Array<string> = [];

                // N1: Attempt opening Coordinator with claudeAgent or codex (must reject before model turn).
                const nonPi = claudeSelection ?? codexSelection;
                if (nonPi !== undefined && suiteContextId !== undefined) {
                  const negCtx = await runRpc(
                    rpc[WS_METHODS.linxSuitesOpenContext]({
                      suiteId: publishedSuite!.suiteId,
                      revision: publishedSuite!.revision,
                      projectId,
                      scope: { kind: "project" },
                      sessionProtocol: 1,
                      clientRequestId: NodeCrypto.randomUUID(),
                      modelSelection: toSeatModel(piSelection)!,
                    }),
                  );
                  let rejected = false;
                  try {
                    await runRpc(
                      rpc[WS_METHODS.linxSuitesOpenMember]({
                        suiteContextId: negCtx.suiteContextId,
                        memberKey: "lead",
                        sessionProtocol: 1,
                        clientRequestId: NodeCrypto.randomUUID(),
                        modelSelection: toSeatModel(nonPi)!,
                      }),
                    );
                  } catch {
                    rejected = true;
                  }
                  if (!rejected) {
                    throw new Error(`Non-Pi coordinator (${nonPi.instanceId}) was not rejected!`);
                  }
                  notes.push(`N1(${nonPi.instanceId}->coord rejected)`);
                } else {
                  notes.push("N1(deferred: no secondary non-Pi engine ready)");
                }

                // N6: Provider lock on already-launched standalone thread when another provider is ready.
                const baseThread = standaloneThreads[0];
                const otherProvider =
                  readyProviders.has("claudeAgent") && baseThread?.driver !== "claudeAgent"
                    ? "claudeAgent"
                    : readyProviders.has("codex") && baseThread?.driver !== "codex"
                      ? "codex"
                      : undefined;
                if (baseThread !== undefined && otherProvider !== undefined) {
                  const otherSel = readyProviders.get(otherProvider)!;
                  const otherSnap = providerSnapshots.get(otherProvider)!;
                  const preview = await runRpc(
                    rpc[WS_METHODS.linxExpertPreviewModels]({
                      projectId,
                      sessionProtocol: 1,
                      scope: { kind: "project" },
                      target: { kind: "thread", threadId: ThreadId.make(baseThread.threadId) },
                      candidates: [
                        {
                          revision: otherSnap.expertSnapshotRevision ?? otherSnap.checkedAt,
                          ...(otherSnap.expertSnapshotRevision === undefined
                            ? {}
                            : { snapshotRevision: otherSnap.expertSnapshotRevision }),
                          selection: otherSel,
                        },
                      ],
                    }),
                  );
                  if (preview.results[0]?.allowed !== false) {
                    throw new Error(
                      `Expected cross-provider switch (${baseThread.driver} -> ${otherProvider}) to be denied.`,
                    );
                  }
                  notes.push(`N6(${baseThread.driver}->${otherProvider} locked)`);
                }

                // N3b: Specialist cannot be opened with a Coordinator Workflow.
                if (suiteContextId !== undefined) {
                  let specWorkflowRejected = false;
                  try {
                    await runRpc(
                      rpc[WS_METHODS.linxSuitesOpenMember]({
                        suiteContextId,
                        memberKey: "sp-pi",
                        workflowId: "e2e-dispatch-flow",
                        sessionProtocol: 1,
                        clientRequestId: NodeCrypto.randomUUID(),
                      }),
                    );
                  } catch {
                    specWorkflowRejected = true;
                  }
                  if (!specWorkflowRejected) {
                    throw new Error("Specialist openSuiteMember with workflowId was not rejected!");
                  }
                  notes.push("N3b(specialist+workflow rejected)");
                }

                if (directMemberThreadId !== undefined) {
                  const db = new NodeSqlite.DatabaseSync(
                    NodePath.join(userdataDir, "linx.sqlite"),
                    { readOnly: true },
                  );
                  try {
                    const binding = db
                      .prepare(`SELECT 1 FROM thread_expert_bindings
                      WHERE t3_thread_id = ? AND member_key = 'sp-pi'
                      AND json_type(task_permission_json, '$.read') = 'true'
                      AND json_type(task_permission_json, '$.projectWrite') = 'false'
                      AND json_type(task_permission_json, '$.scratchWrite') = 'false'
                      AND json_type(task_permission_json, '$.delegate') = 'false'
                      AND json_type(task_permission_json, '$.worktree') = 'false'`)
                      .get(directMemberThreadId);
                    if (!binding)
                      throw new Error("Direct member did not retain read-only task permissions.");
                    notes.push("Direct member read-only binding verified");
                  } finally {
                    db.close();
                  }
                }

                return { detail: notes.join("; ") };
              },
            ),
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer))),
    );
  } finally {
    await terminateProcess(serverChild);
    if (!args.keepHome) {
      try {
        makeTreeWritable(homeDir);
        NodeFS.rmSync(homeDir, { recursive: true, force: true });
      } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        console.warn(`Warning: failed to clean up E2E home ${homeDir}: ${redactSecrets(message)}`);
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const hasFailedCase = cases.some((entry) => entry.status === "fail");
  const report: LinxE2eReport = {
    commitSha,
    os: HostProcess.Platform.defaultValue(),
    arch: HostProcess.Architecture.defaultValue(),
    mode: args.mode,
    startedAt,
    finishedAt,
    diagnosticFlags,
    preflight: preflightResult,
    cases,
    ok:
      preflightResult.ok &&
      !hasFailedCase &&
      (args.mode !== "full" ||
        args.providers !== undefined ||
        [
          "S0.suite-admission",
          "S1.publish",
          "S1.suite-and-preview",
          "S3.direct-member",
          "S4.workflow-dispatch",
          "S4.serial-handoff",
          "S4.parallel-merge",
          "S4.post-merge-read",
          "S4.merge-to-main",
          "S5.negatives",
          ...TARGET_PROVIDERS.flatMap((p) => [`S0.${p}`, `S2.${p}`]),
        ].every((id) => cases.some((entry) => entry.id === id && entry.status === "pass"))),
  };

  NodeFS.mkdirSync(NodePath.dirname(reportAbs), { recursive: true });
  const serialized = redactSecrets(JSON.stringify(report, null, 2));
  NodeFS.writeFileSync(reportAbs, `${serialized}\n`, "utf8");

  console.log(formatReportMarkdown(report));
  console.log(`\nReport written to ${reportAbs}`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

runWithServer().catch((error) => {
  console.error(
    redactSecrets(error instanceof Error ? (error.stack ?? error.message) : String(error)),
  );
  process.exitCode = 1;
});
