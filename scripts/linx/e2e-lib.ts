import type {
  ExpertEligibility,
  ModelSelection,
  ProviderOptionSelection,
  ServerConfig,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";

export const TARGET_PROVIDERS = ["pi", "claudeAgent", "codex"] as const;
export type TargetProviderDriver = (typeof TARGET_PROVIDERS)[number];

export const LOW_OPTION_ID_BY_DRIVER: Readonly<Record<TargetProviderDriver, string>> = {
  pi: "thinking",
  claudeAgent: "effort",
  codex: "reasoningEffort",
};

function lowOptionIdForDriver(driver: string): string | undefined {
  switch (driver) {
    case "pi":
      return LOW_OPTION_ID_BY_DRIVER.pi;
    case "claudeAgent":
      return LOW_OPTION_ID_BY_DRIVER.claudeAgent;
    case "codex":
      return LOW_OPTION_ID_BY_DRIVER.codex;
    default:
      return undefined;
  }
}

const DS_FLASH_PATTERN = /deepseek-v4\.1-flash|ds[\s-]*flash/i;

export interface ResolvedModelResult {
  readonly selection: ModelSelection | null;
  readonly lowOptionResolved: boolean;
  readonly warning?: string;
  readonly availableSlugs: ReadonlyArray<string>;
}

export interface ProviderPreflightCheck {
  readonly target: TargetProviderDriver;
  readonly found: boolean;
  readonly instanceId?: string;
  readonly version?: string | null;
  readonly ready: boolean;
  readonly eligibilityOk: boolean;
  readonly modelSelection: ModelSelection | null;
  readonly lowOptionResolved: boolean;
  readonly reasons: ReadonlyArray<string>;
}

export interface PreflightResult {
  readonly ok: boolean;
  readonly suiteProjectLaunchAdmitted: boolean;
  readonly providerChecks: ReadonlyArray<ProviderPreflightCheck>;
  readonly blockers: ReadonlyArray<string>;
}

export interface CanaryCheckResult {
  readonly ok: boolean;
  readonly missing: ReadonlyArray<string>;
  readonly leaked: ReadonlyArray<string>;
}

export interface LinxE2eCaseResult {
  readonly id: string;
  readonly stage: string;
  readonly title: string;
  readonly provider?: string;
  readonly status: "pass" | "fail" | "skipped";
  readonly durationMs: number;
  readonly threadId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly detail?: string;
}

export interface LinxE2eReport {
  readonly commitSha: string;
  readonly os: string;
  readonly arch: string;
  readonly mode: "smoke" | "full";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly diagnosticFlags: ReadonlyArray<string>;
  readonly preflight: PreflightResult;
  readonly cases: ReadonlyArray<LinxE2eCaseResult>;
  readonly ok: boolean;
}

const isTargetDriver = (value: string): value is TargetProviderDriver =>
  value === "pi" || value === "claudeAgent" || value === "codex";

const preferredDsFlashSlug = (driver: string) =>
  driver === "claudeAgent" ? "auto/deepseek-v4.1-flash[1m]" : "auto/deepseek-v4.1-flash";

const matchesDsFlash = (model: ServerProviderModel) =>
  DS_FLASH_PATTERN.test(model.slug) ||
  DS_FLASH_PATTERN.test(model.name) ||
  (model.aliases?.some((alias) => DS_FLASH_PATTERN.test(alias)) ?? false);

export function resolveDsFlashModelSelection(
  provider: ServerProvider,
  modelOverride?: string,
): ResolvedModelResult {
  const selectable = provider.models.filter((model) => model.slug !== "default");
  const availableSlugs = selectable.map((model) => model.slug);

  let chosen: ServerProviderModel | undefined;
  if (modelOverride !== undefined && modelOverride.trim().length > 0) {
    const trimmed = modelOverride.trim();
    chosen = selectable.find(
      (model) => model.slug === trimmed || (model.aliases?.includes(trimmed) ?? false),
    );
    if (chosen === undefined) {
      return {
        selection: null,
        lowOptionResolved: false,
        warning: `Override model '${trimmed}' not found in ${provider.instanceId} catalog.`,
        availableSlugs,
      };
    }
  } else {
    const matches = selectable.filter(matchesDsFlash);
    const preferredSlug = preferredDsFlashSlug(provider.driver);
    chosen =
      matches.find(
        (model) =>
          model.slug === preferredSlug || (model.aliases?.includes(preferredSlug) ?? false),
      ) ?? matches[0];
    if (chosen === undefined) {
      return {
        selection: null,
        lowOptionResolved: false,
        warning: `DS Flash model matching deepseek-v4.1-flash was not found in ${provider.instanceId} catalog.`,
        availableSlugs,
      };
    }
  }

  const optionId = isTargetDriver(provider.driver)
    ? lowOptionIdForDriver(provider.driver)
    : undefined;
  const descriptors = chosen.capabilities?.optionDescriptors ?? [];
  const descriptor =
    optionId === undefined
      ? undefined
      : descriptors.find((entry) => entry.id === optionId && entry.type === "select");
  const hasLow =
    descriptor?.type === "select" && descriptor.options.some((choice) => choice.id === "low");

  if (optionId !== undefined && hasLow) {
    const options: ReadonlyArray<ProviderOptionSelection> = [{ id: optionId, value: "low" }];
    return {
      selection: {
        instanceId: provider.instanceId,
        model: chosen.slug,
        options,
      },
      lowOptionResolved: true,
      availableSlugs,
    };
  }

  return {
    selection: {
      instanceId: provider.instanceId,
      model: chosen.slug,
    },
    lowOptionResolved: false,
    warning: `Model '${chosen.slug}' on ${provider.instanceId} does not expose '${optionId ?? "low"}=low' in optionDescriptors.`,
    availableSlugs,
  };
}

function decisionReason(
  decision: ExpertEligibility["byEntry"][keyof ExpertEligibility["byEntry"]],
): string {
  return decision.state === "blocked" ? `${decision.state}:${decision.reason}` : decision.state;
}

export function evaluatePreflight(input: {
  readonly serverConfig: ServerConfig;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly targetProviders: ReadonlyArray<TargetProviderDriver>;
  readonly modelOverrides?: Partial<Record<TargetProviderDriver, string>>;
}): PreflightResult {
  const blockers: Array<string> = [];
  const suiteProjectLaunchAdmitted =
    input.serverConfig.environment.capabilities.linxSuiteSession?.projectLaunch === true;
  if (!suiteProjectLaunchAdmitted) {
    blockers.push(
      "Suite v2 projectLaunch is disabled in server capabilities (linxSuiteSession.projectLaunch=false).",
    );
  }

  const providerChecks: Array<ProviderPreflightCheck> = [];
  for (const target of input.targetProviders) {
    const provider =
      input.providers.find((entry) => entry.driver === target && entry.instanceId === target) ??
      input.providers.find((entry) => entry.driver === target);

    if (provider === undefined) {
      const msg = `Provider '${target}' is missing from server providers snapshot.`;
      blockers.push(msg);
      providerChecks.push({
        target,
        found: false,
        ready: false,
        eligibilityOk: false,
        modelSelection: null,
        lowOptionResolved: false,
        reasons: [msg],
      });
      continue;
    }

    const reasons: Array<string> = [];
    if (!provider.enabled) reasons.push(`${target}:DISABLED`);
    if (!provider.installed) reasons.push(`${target}:NOT_INSTALLED`);
    if (provider.auth.status !== "authenticated") {
      reasons.push(`${target}:AUTH_${provider.auth.status.toUpperCase()}`);
    }
    if (provider.modelsRetained === true) reasons.push(`${target}:MODELS_RETAINED`);
    if (provider.status === "error" || provider.status === "disabled") {
      reasons.push(`${target}:STATUS_${provider.status.toUpperCase()}`);
    }
    if (provider.availability === "unavailable") {
      reasons.push(`${target}:AVAILABILITY_UNAVAILABLE`);
    }

    let eligibilityOk = true;
    const byEntry = provider.expertEligibility?.byEntry;
    if (byEntry === undefined) {
      eligibilityOk = false;
      reasons.push(`${target}:MISSING_EXPERT_ELIGIBILITY`);
    } else {
      const requiredReady = ["standalone", "direct-member-root", "delegated-child"] as const;
      for (const entry of requiredReady) {
        if (byEntry[entry].state !== "ready") {
          eligibilityOk = false;
          reasons.push(`${target}:${entry}=${decisionReason(byEntry[entry])}`);
        }
      }
      if (target === "pi") {
        if (byEntry["coordinator-root"].state !== "ready") {
          eligibilityOk = false;
          reasons.push(`${target}:coordinator-root=${decisionReason(byEntry["coordinator-root"])}`);
        }
      } else {
        const coord = byEntry["coordinator-root"];
        if (coord.state !== "blocked" || coord.reason !== "ROLE_RESTRICTED") {
          eligibilityOk = false;
          reasons.push(
            `${target}:coordinator-root expected blocked:ROLE_RESTRICTED, got ${decisionReason(coord)}`,
          );
        }
      }
    }

    const resolvedModel = resolveDsFlashModelSelection(provider, input.modelOverrides?.[target]);
    if (resolvedModel.selection === null || !resolvedModel.lowOptionResolved) {
      reasons.push(resolvedModel.warning ?? `${target}:DS_FLASH_LOW_UNAVAILABLE`);
    }

    const ready = reasons.length === 0;
    if (!ready) {
      blockers.push(...reasons);
    }
    providerChecks.push({
      target,
      found: true,
      instanceId: provider.instanceId,
      version: provider.version,
      ready,
      eligibilityOk,
      modelSelection: resolvedModel.selection,
      lowOptionResolved: resolvedModel.lowOptionResolved,
      reasons,
    });
  }

  return {
    ok: blockers.length === 0,
    suiteProjectLaunchAdmitted,
    providerChecks,
    blockers,
  };
}

function findBalancedJsonObjects(text: string): ReadonlyArray<string> {
  const objects: Array<string> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        objects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

export function extractJsonObject(text: string): Record<string, unknown> | null {
  const candidates: Array<string> = [];
  const fenceRegex = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  for (const match of text.matchAll(fenceRegex)) {
    const inner = match[1]?.trim();
    if (inner) candidates.push(inner);
  }
  candidates.push(text.trim());

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      const balanced = findBalancedJsonObjects(candidate);
      for (let i = balanced.length - 1; i >= 0; i -= 1) {
        try {
          const sliced: unknown = JSON.parse(balanced[i]!);
          if (sliced !== null && typeof sliced === "object" && !Array.isArray(sliced)) {
            return sliced as Record<string, unknown>;
          }
        } catch {
          // Try earlier candidate object.
        }
      }
    }
  }
  return null;
}

export function assertCanaries(
  haystack: string,
  expected: ReadonlyArray<string>,
  forbidden: ReadonlyArray<string> = [],
): CanaryCheckResult {
  const missing = expected.filter((token) => !haystack.includes(token));
  const leaked = forbidden.filter((token) => haystack.includes(token));
  return {
    ok: missing.length === 0 && leaked.length === 0,
    missing,
    leaked,
  };
}

export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/((?:sk|ant|pk|tk)[_-][A-Za-z0-9._-]{8,})/gi, "[REDACTED]")
    .replace(
      /((?:ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|wsTicket|credential)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      "$1[REDACTED]",
    );
}

export function formatReportMarkdown(report: LinxE2eReport): string {
  const lines: Array<string> = [
    `# Linx Expert & Suite E2E Report (${report.mode})`,
    "",
    `- Commit: \`${report.commitSha}\``,
    `- Host: \`${report.os}/${report.arch}\``,
    `- Diagnostic flags: ${report.diagnosticFlags.length === 0 ? "none" : report.diagnosticFlags.join(", ")}`,
    `- Suite projectLaunch admitted: \`${String(report.preflight.suiteProjectLaunchAdmitted)}\``,
    `- Overall: **${report.ok ? "PASS" : "FAIL"}**`,
    "",
    "## Stage 0 Preflight",
    "| Provider | Version | Eligibility | Model | Low Option | Status |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const check of report.preflight.providerChecks) {
    lines.push(
      `| ${check.target} | ${check.version ?? "none"} | ${check.eligibilityOk ? "ok" : "blocked"} | ${check.modelSelection?.model ?? "none"} | ${check.lowOptionResolved ? "low" : "missing"} | ${check.ready ? "ready" : check.reasons.join("; ")} |`,
    );
  }

  lines.push(
    "",
    "## Cases",
    "| Stage | Case | Provider | Status | Duration | Detail |",
    "| --- | --- | --- | --- | --- | --- |",
  );

  for (const entry of report.cases) {
    lines.push(
      `| ${entry.stage} | ${entry.id} (${entry.title}) | ${entry.provider ?? "-"} | ${entry.status.toUpperCase()} | ${entry.durationMs}ms | ${redactSecrets(entry.detail ?? "")} |`,
    );
  }

  return lines.join("\n");
}
