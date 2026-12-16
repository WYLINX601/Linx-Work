// @effect-diagnostics nodeBuiltinImport:off - admission revisions hash canonical JSON.
import * as NodeCrypto from "node:crypto";

import type {
  ExpertEligibility,
  ExpertEngineReason,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { supportsPiExpert } from "@t3tools/provider-pi/server";

import { supportsClaudeExpert, supportsCodexExpert } from "../../provider/ExpertHost.ts";
import { canonicalExpertV2Json } from "./ExpertV2Fingerprint.ts";

export type ExpertEntry =
  | "standalone"
  | "coordinator-root"
  | "direct-member-root"
  | "delegated-child"
  | "isolated-replay";

export type ExpertAdmissionDecision = ExpertEligibility["byEntry"]["standalone"];

export interface ExpertAdmission {
  readonly version: 1;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly admissionRevision: string;
  readonly byEntry: Record<ExpertEntry, ExpertAdmissionDecision>;
}

export interface ExpertHost {
  readonly platform: string;
  readonly architecture: string;
  readonly probes: boolean;
}

const ADMISSION_ENTRIES: ReadonlyArray<ExpertEntry> = [
  "standalone",
  "direct-member-root",
  "delegated-child",
  "coordinator-root",
  "isolated-replay",
];

/** Eligibility only. The live registry and the adapter must also attest isolation. */
export function allowsExpertDriver(entry: ExpertEntry, driver: string) {
  switch (entry) {
    case "coordinator-root":
    case "isolated-replay":
      return driver === "pi";
    case "standalone":
    case "direct-member-root":
    case "delegated-child":
      return driver === "pi" || driver === "codex" || driver === "claudeAgent";
    default:
      return false;
  }
}

export function expertAdmissionReason(
  provider: ServerProvider,
  profileAvailable: boolean,
  entry: ExpertEntry,
  { platform, architecture, probes }: ExpertHost,
): ExpertEngineReason | null {
  const { driver, version } = provider;
  if (!allowsExpertDriver("standalone", driver)) return "DRIVER_UNSUPPORTED";
  if (!allowsExpertDriver(entry, driver)) return "ROLE_RESTRICTED";
  if (platform === "linux" && !probes) return "HOST_RESTRICTED";
  if (!provider.enabled || provider.status === "disabled") return "DISABLED";
  if (!provider.installed) return "NOT_INSTALLED";
  if (provider.auth.status !== "authenticated") return "AUTH_REQUIRED";
  if (provider.status === "error" || provider.availability === "unavailable")
    return "PROVIDER_UNAVAILABLE";
  if (driver === "codex") {
    if (!supportsCodexExpert(platform, architecture, version)) return "VERSION_UNSUPPORTED";
    if (!profileAvailable) return "PROFILE_INVALID";
  } else if (driver === "claudeAgent") {
    if (!supportsClaudeExpert(platform, architecture, version)) return "VERSION_UNSUPPORTED";
    if (!profileAvailable) return "PROFILE_INVALID";
  } else if (!supportsPiExpert(platform, architecture, version, entry === "isolated-replay"))
    return "VERSION_UNSUPPORTED";
  return null;
}

const admissionRevisionFor = (
  provider: ServerProvider,
  profileAvailable: boolean,
  host: ExpertHost,
  byEntry: Record<ExpertEntry, ExpertAdmissionDecision>,
): string => {
  const input = {
    version: 1,
    instanceId: provider.instanceId,
    driver: provider.driver,
    providerVersion: provider.version,
    enabled: provider.enabled,
    installed: provider.installed,
    authStatus: provider.auth.status,
    authType: provider.auth.type ?? null,
    status: provider.status,
    availability: provider.availability ?? null,
    profileAvailable,
    host: {
      platform: host.platform,
      architecture: host.architecture,
      probes: host.probes,
    },
    byEntry,
  };
  return `adm_${NodeCrypto.createHash("sha256").update(canonicalExpertV2Json(input)).digest("hex")}`;
};

export function projectExpertAdmission(input: {
  readonly provider: ServerProvider;
  readonly live: ServerProvider | undefined;
  readonly profileAvailable: boolean;
  readonly host: ExpertHost;
}): ExpertAdmission {
  const { provider, live, profileAvailable, host } = input;
  const liveMatches =
    live !== undefined &&
    live.instanceId === provider.instanceId &&
    live.driver === provider.driver &&
    live.version === provider.version &&
    live.checkedAt === provider.checkedAt;
  const decision = (entry: ExpertEntry): ExpertAdmissionDecision => {
    const reason = expertAdmissionReason(provider, profileAvailable, entry, host);
    if (reason) return { state: "blocked", reason };
    if (!live || !liveMatches) return { state: "blocked", reason: "CHECK_FAILED" };
    const liveReason = expertAdmissionReason(live, profileAvailable, entry, host);
    if (liveReason) return { state: "blocked", reason: liveReason };
    return { state: "ready" };
  };
  const byEntry = Object.fromEntries(
    ADMISSION_ENTRIES.map((entry) => [entry, decision(entry)]),
  ) as Record<ExpertEntry, ExpertAdmissionDecision>;
  return {
    version: 1,
    instanceId: provider.instanceId,
    driver: provider.driver,
    admissionRevision: admissionRevisionFor(provider, profileAvailable, host, byEntry),
    byEntry,
  };
}

export function expertAdmissionToEligibility(admission: ExpertAdmission): ExpertEligibility {
  return {
    version: 1,
    revision: admission.admissionRevision,
    byEntry: admission.byEntry,
  };
}

export function expertAdmissionFromEligibility(
  eligibility: ExpertEligibility,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
): ExpertAdmission {
  return {
    version: 1,
    instanceId,
    driver,
    admissionRevision: eligibility.revision,
    byEntry: eligibility.byEntry,
  };
}
