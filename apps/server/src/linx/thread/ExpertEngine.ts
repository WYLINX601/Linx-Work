import { supportsPiExpert } from "@t3tools/provider-pi/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type {
  ExpertEligibility,
  ExpertEngineReason,
  ModelSelection,
  ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { claudeExpertBuild, supportsCodexExpert } from "../../provider/ExpertHost.ts";
// New host combinations stay out of general standalone use until product sign-off.
// The Suite switch does not control standalone threads.
export const expertEngineProbesEnabled = Config.Boolean("LINX_ENABLE_EXPERT_ENGINE_PROBES").pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
);
export type ExpertEntry =
  | "standalone"
  | "coordinator-root"
  | "direct-member-root"
  | "delegated-child"
  | "isolated-replay";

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
export class StandaloneExpertRefused extends Schema.TaggedError<StandaloneExpertRefused>()(
  "StandaloneExpertRefused",
  { message: Schema.String, reason: Schema.optionalKey(Schema.String) },
) {}

type Decision = ExpertEligibility["byEntry"]["standalone"];
type Host = { platform: string; architecture: string; probes: boolean };
const readHost = Effect.gen(function* () {
  return {
    platform: yield* HostProcess.Platform,
    architecture: yield* HostProcess.Architecture,
    probes: yield* expertEngineProbesEnabled,
  };
});

export function expertEngineReason(
  provider: ServerProvider,
  profileAvailable: boolean,
  entry: ExpertEntry,
  { platform, architecture, probes }: Host,
): ExpertEngineReason | null {
  const { driver, version } = provider;
  if (!allowsExpertDriver("standalone", driver)) return "DRIVER_UNSUPPORTED";
  if (!allowsExpertDriver(entry, driver)) return "ROLE_RESTRICTED";
  if (platform === "linux" && !probes) return "HOST_RESTRICTED";
  if (!provider.enabled || provider.status === "disabled") return "DISABLED";
  if (!provider.installed) return "NOT_INSTALLED";
  if (provider.auth.status !== "authenticated") return "AUTH_REQUIRED";
  if (
    provider.modelsRetained ||
    provider.status === "error" ||
    provider.availability === "unavailable"
  )
    return "PROVIDER_UNAVAILABLE";
  if (driver === "codex") {
    if (!supportsCodexExpert(platform, architecture, version)) return "VERSION_UNSUPPORTED";
    if (!profileAvailable) return "PROFILE_INVALID";
  } else if (driver === "claudeAgent") {
    if (!version || claudeExpertBuild(platform, architecture)?.version !== version)
      return "VERSION_UNSUPPORTED";
    if (!profileAvailable) return "PROFILE_INVALID";
  } else if (!supportsPiExpert(platform, architecture, version, entry === "isolated-replay"))
    return "VERSION_UNSUPPORTED";
  return null;
}

export const projectExpertEligibility = Effect.fn("linx.expert.projectEligibility")(function* (
  providers: ProviderInstanceRegistry["Service"],
  provider: ServerProvider,
) {
  const host = yield* readHost;
  const eligibleDriver = allowsExpertDriver("standalone", provider.driver);
  const instance =
    eligibleDriver && provider.enabled
      ? yield* providers.getInstance(provider.instanceId)
      : undefined;
  const live = instance?.enabled ? yield* instance.snapshot.getSnapshot : undefined;
  const profileAvailable =
    instance?.managedExpertProfile === true ||
    (instance?.expertAuthAvailable ? yield* instance.expertAuthAvailable : false);
  const decision = (entry: ExpertEntry): Decision => {
    const reason = expertEngineReason(provider, profileAvailable, entry, host);
    if (reason) return { state: "blocked", reason };
    if (
      !live ||
      live.instanceId !== provider.instanceId ||
      instance?.driverKind !== provider.driver ||
      live.driver !== provider.driver ||
      live.version !== provider.version ||
      live.checkedAt !== provider.checkedAt
    )
      return { state: "blocked", reason: "CHECK_FAILED" };
    const liveReason = expertEngineReason(live, profileAvailable, entry, host);
    if (liveReason) return { state: "blocked", reason: liveReason };
    if (!provider.models.some((m) => m.slug !== "default"))
      return { state: "blocked", reason: "NO_MODELS" };
    return { state: "ready" };
  };
  const standalone = decision("standalone");
  const expertEligibility: ExpertEligibility = {
    version: 1,
    revision: provider.checkedAt,
    byEntry: {
      standalone,
      "direct-member-root": decision("direct-member-root"),
      "delegated-child": decision("delegated-child"),
      "coordinator-root": decision("coordinator-root"),
      "isolated-replay": decision("isolated-replay"),
    },
  };
  return {
    ...provider,
    expertEligibility,
    ...(standalone.state === "ready" ? { linxExpertReady: true } : {}),
  };
});

export const assertStandaloneExpertProvider = Effect.fn("linx.expert.assertStandaloneProvider")(
  function* (
    providers: ProviderInstanceRegistry["Service"],
    model: ModelSelection,
    entry: ExpertEntry = "standalone",
  ) {
    const instance = yield* providers.getInstance(model.instanceId);
    if (!instance?.enabled || !allowsExpertDriver(entry, instance.driverKind))
      return yield* new StandaloneExpertRefused({
        message:
          entry === "coordinator-root"
            ? "A Suite coordinator requires an enabled Pi Agent instance."
            : "The selected Expert engine is unavailable for this role.",
      });
    const provider = yield* instance.snapshot.getSnapshot;
    const host = yield* readHost;
    const reason =
      provider.driver !== instance.driverKind || provider.instanceId !== model.instanceId
        ? "CHECK_FAILED"
        : expertEngineReason(
            provider,
            instance.managedExpertProfile === true ||
              (instance.expertAuthAvailable ? yield* instance.expertAuthAvailable : false),
            entry,
            host,
          );
    if (reason) {
      let message =
        "Expert engine requires a live authenticated instance and current model catalog.";
      if (reason === "HOST_RESTRICTED")
        message = "incompatible: This Expert engine is limited to isolated validation hosts.";
      else if (
        reason === "VERSION_UNSUPPORTED" ||
        reason === "PROFILE_INVALID" ||
        reason === "MANAGED_PROFILE_REQUIRED"
      ) {
        message =
          instance.driverKind === "codex"
            ? "This Codex instance cannot provide a verified private Expert profile."
            : instance.driverKind === "claudeAgent"
              ? "incompatible: Claude Code requires a verified CLI (macOS arm64 2.1.335 or Linux x64 2.1.346), absolute executable, supported provider credentials and no launch overrides."
              : `Standalone Expert isolation requires Pi 1.5.2 on macOS arm64 or 1.10.0 on Linux x64. Detected Pi ${provider.version ?? "unknown"} on ${host.platform}/${host.architecture}.`;
      }
      return yield* new StandaloneExpertRefused({ reason, message });
    }
    return { instance, provider };
  },
);
