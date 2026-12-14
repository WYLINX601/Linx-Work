import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assertCanaries,
  evaluatePreflight,
  extractJsonObject,
  formatReportMarkdown,
  redactSecrets,
  resolveDsFlashModelSelection,
} from "./e2e-lib.ts";

function makeProvider(
  driver: "pi" | "claudeAgent" | "codex",
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  const optionId =
    driver === "pi" ? "thinking" : driver === "claudeAgent" ? "effort" : "reasoningEffort";
  const modelSlug =
    driver === "claudeAgent" ? "auto/deepseek-v4.1-flash[1m]" : "auto/deepseek-v4.1-flash";
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: driver === "pi" ? "1.5.2" : driver === "claudeAgent" ? "2.1.335" : "0.177.3",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T00:00:00.000Z",
    slashCommands: [],
    skills: [],
    expertEligibility: {
      version: 1,
      revision: "2026-12-13T00:00:00.000Z",
      byEntry: {
        standalone: { state: "ready" },
        "direct-member-root": { state: "ready" },
        "delegated-child": { state: "ready" },
        "coordinator-root":
          driver === "pi" ? { state: "ready" } : { state: "blocked", reason: "ROLE_RESTRICTED" },
        "isolated-replay": { state: "blocked", reason: "VERSION_UNSUPPORTED" },
      },
    },
    models: [
      { slug: "default", name: "Default", isCustom: false, capabilities: null },
      {
        slug: modelSlug,
        name: "DS Flash",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: optionId,
              label: "Effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "medium", label: "Medium", isDefault: true },
              ],
            },
          ],
        },
      },
    ],
    ...overrides,
  };
}

function makeServerConfig(
  providers: ReadonlyArray<ServerProvider>,
  projectLaunch = true,
): ServerConfig {
  return {
    environment: {
      environmentId: EnvironmentId.make("env-1"),
      label: "Test",
      kind: "local-desktop",
      capabilities: {
        linxSuiteSession: {
          version: 1,
          manage: true,
          projectLaunch,
          scratchLaunch: false,
          history: true,
          delegations: true,
          replay: false,
        },
      },
    },
    providers,
  } as unknown as ServerConfig;
}

describe("resolveDsFlashModelSelection", () => {
  it("resolves driver-specific low option ids and excludes default slug", () => {
    const pi = resolveDsFlashModelSelection(makeProvider("pi"));
    expect(pi.lowOptionResolved).toBe(true);
    expect(pi.selection).toEqual({
      instanceId: "pi",
      model: "auto/deepseek-v4.1-flash",
      options: [{ id: "thinking", value: "low" }],
    });

    const claude = resolveDsFlashModelSelection(makeProvider("claudeAgent"));
    expect(claude.lowOptionResolved).toBe(true);
    expect(claude.selection).toEqual({
      instanceId: "claudeAgent",
      model: "auto/deepseek-v4.1-flash[1m]",
      options: [{ id: "effort", value: "low" }],
    });

    const codex = resolveDsFlashModelSelection(makeProvider("codex"));
    expect(codex.lowOptionResolved).toBe(true);
    expect(codex.selection).toEqual({
      instanceId: "codex",
      model: "auto/deepseek-v4.1-flash",
      options: [{ id: "reasoningEffort", value: "low" }],
    });
  });

  it("reports missing low capability without fabricating invalid options", () => {
    const provider = makeProvider("codex", {
      models: [
        { slug: "default", name: "Default", isCustom: false, capabilities: null },
        {
          slug: "auto/deepseek-v4.1-flash",
          name: "DS Flash",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ],
    });
    const result = resolveDsFlashModelSelection(provider);
    expect(result.lowOptionResolved).toBe(false);
    expect(result.selection?.model).toBe("auto/deepseek-v4.1-flash");
    expect(result.selection?.options).toBeUndefined();
    expect(result.warning).toContain("reasoningEffort");
  });
});

describe("evaluatePreflight", () => {
  it("passes when suite projectLaunch and all three DS Flash providers are ready", () => {
    const providers = [makeProvider("pi"), makeProvider("claudeAgent"), makeProvider("codex")];
    const result = evaluatePreflight({
      serverConfig: makeServerConfig(providers, true),
      providers,
      targetProviders: ["pi", "claudeAgent", "codex"],
    });
    expect(result.ok).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.providerChecks.every((c) => c.ready && c.lowOptionResolved)).toBe(true);
  });

  it("captures projectLaunch=false, PROFILE_INVALID, VERSION_UNSUPPORTED, and ROLE_RESTRICTED drift", () => {
    const pi = makeProvider("pi");
    const claude = makeProvider("claudeAgent", {
      expertEligibility: {
        version: 1,
        revision: "r1",
        byEntry: {
          standalone: { state: "blocked", reason: "PROFILE_INVALID" },
          "direct-member-root": { state: "blocked", reason: "PROFILE_INVALID" },
          "delegated-child": { state: "blocked", reason: "PROFILE_INVALID" },
          "coordinator-root": { state: "ready" },
          "isolated-replay": { state: "blocked", reason: "ROLE_RESTRICTED" },
        },
      },
    });
    const codex = makeProvider("codex", {
      models: [],
      expertEligibility: {
        version: 1,
        revision: "r1",
        byEntry: {
          standalone: { state: "blocked", reason: "VERSION_UNSUPPORTED" },
          "direct-member-root": { state: "blocked", reason: "VERSION_UNSUPPORTED" },
          "delegated-child": { state: "blocked", reason: "VERSION_UNSUPPORTED" },
          "coordinator-root": { state: "blocked", reason: "ROLE_RESTRICTED" },
          "isolated-replay": { state: "blocked", reason: "ROLE_RESTRICTED" },
        },
      },
    });
    const result = evaluatePreflight({
      serverConfig: makeServerConfig([pi, claude, codex], false),
      providers: [pi, claude, codex],
      targetProviders: ["pi", "claudeAgent", "codex"],
    });
    expect(result.ok).toBe(false);
    expect(result.suiteProjectLaunchAdmitted).toBe(false);
    expect(result.blockers.some((b) => b.includes("projectLaunch=false"))).toBe(true);
    expect(
      result.blockers.some((b) => b.includes("claudeAgent:standalone=blocked:PROFILE_INVALID")),
    ).toBe(true);
    expect(result.blockers.some((b) => b.includes("expected blocked:ROLE_RESTRICTED"))).toBe(true);
    expect(
      result.blockers.some((b) => b.includes("codex:standalone=blocked:VERSION_UNSUPPORTED")),
    ).toBe(true);
  });
});

describe("extractJsonObject, assertCanaries, redactSecrets, formatReportMarkdown", () => {
  it("parses fenced JSON and checks expected and forbidden canaries", () => {
    const parsed = extractJsonObject('Here is output:\n```json\n{"a":"CANARY_1","b":true}\n```');
    expect(parsed).toEqual({ a: "CANARY_1", b: true });

    const duplicated = extractJsonObject('{"workflowDenied":true}\n{"workflowDenied":true}');
    expect(duplicated).toEqual({ workflowDenied: true });

    const check = assertCanaries(
      "token CANARY_1 and CANARY_LEAK",
      ["CANARY_1", "CANARY_2"],
      ["CANARY_LEAK"],
    );
    expect(check).toEqual({
      ok: false,
      missing: ["CANARY_2"],
      leaked: ["CANARY_LEAK"],
    });
  });

  it("redacts secrets and renders markdown report", () => {
    expect(redactSecrets(JSON.stringify({ ANTHROPIC_AUTH_TOKEN: "private-value" }))).not.toContain(
      "private-value",
    );
    const redacted = redactSecrets(
      "Authorization: Bearer secret-token-123456 ANTHROPIC_AUTH_TOKEN=sk-abcdef12345",
    );
    expect(redacted).not.toContain("secret-token-123456");
    expect(redacted).not.toContain("sk-abcdef12345");

    const providers = [makeProvider("pi")];
    const preflight = evaluatePreflight({
      serverConfig: makeServerConfig(providers, true),
      providers,
      targetProviders: ["pi"],
    });
    const md = formatReportMarkdown({
      commitSha: "abc1234",
      os: "darwin",
      arch: "arm64",
      mode: "smoke",
      startedAt: "2026-12-13T00:00:00.000Z",
      finishedAt: "2026-12-13T00:01:00.000Z",
      diagnosticFlags: [],
      preflight,
      cases: [
        {
          id: "S2.pi",
          stage: "Stage 2",
          title: "Standalone Expert",
          provider: "pi",
          status: "pass",
          durationMs: 1200,
          detail: "ok",
        },
      ],
      ok: true,
    });
    expect(md).toContain("Linx Expert & Suite E2E Report (smoke)");
    expect(md).toContain("S2.pi");
  });
});
