import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ModelSelection, ServerProvider } from "@t3tools/contracts";
import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import {
  allowsExpertDriver,
  expertAdmissionReason as expertEngineReason,
  expertAdmissionToEligibility,
  projectExpertAdmission,
  type ExpertEntry,
} from "../expert/ExpertAdmission.ts";
export { allowsExpertDriver, expertEngineReason };
export type { ExpertEntry };
// New host combinations stay out of general standalone use until product sign-off.
// The Suite switch does not control standalone threads.
export const expertEngineProbesEnabled = Config.Boolean("LINX_ENABLE_EXPERT_ENGINE_PROBES").pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
);
export class StandaloneExpertRefused extends Schema.TaggedError<StandaloneExpertRefused>()(
  "StandaloneExpertRefused",
  { message: Schema.String, reason: Schema.optionalKey(Schema.String) },
) {}

const readHost = Effect.gen(function* () {
  return {
    platform: yield* HostProcess.Platform,
    architecture: yield* HostProcess.Architecture,
    probes: yield* expertEngineProbesEnabled,
  };
});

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
  const admission = projectExpertAdmission({
    provider,
    live: instance?.driverKind === provider.driver ? live : undefined,
    profileAvailable,
    host,
  });
  const expertEligibility = expertAdmissionToEligibility(admission);
  const standalone = admission.byEntry.standalone;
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
    const live = yield* instance.snapshot.getSnapshot;
    const provider = live;
    const host = yield* readHost;
    const profileAvailable =
      instance.managedExpertProfile === true ||
      (instance.expertAuthAvailable ? yield* instance.expertAuthAvailable : false);
    const admission = projectExpertAdmission({
      provider,
      live,
      profileAvailable,
      host,
    });
    const decision =
      provider.driver !== instance.driverKind || provider.instanceId !== model.instanceId
        ? ({ state: "blocked", reason: "CHECK_FAILED" } as const)
        : admission.byEntry[entry];
    const reason = decision.state === "blocked" ? decision.reason : null;
    if (reason) {
      let message = "Expert engine requires a live authenticated provider instance.";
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
    return { instance, provider, admission };
  },
);
