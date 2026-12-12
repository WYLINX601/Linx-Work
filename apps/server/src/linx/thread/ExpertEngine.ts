import { supportsPiExpert } from "@t3tools/provider-pi/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ModelSelection } from "@t3tools/contracts";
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
  { message: Schema.String },
) {}

export const assertStandaloneExpertProvider = Effect.fn("linx.expert.assertStandaloneProvider")(
  function* (
    providers: ProviderInstanceRegistry["Service"],
    model: ModelSelection,
    entry: ExpertEntry = "standalone",
  ) {
    const instance = yield* providers.getInstance(model.instanceId);
    if (!instance?.enabled || !allowsExpertDriver(entry, instance.driverKind)) {
      return yield* new StandaloneExpertRefused({
        message:
          entry === "coordinator-root"
            ? "A Suite coordinator requires an enabled Pi Agent instance."
            : "The selected Expert engine is unavailable for this role.",
      });
    }
    const provider = yield* instance.snapshot.getSnapshot;
    if (
      !provider.enabled ||
      !provider.installed ||
      provider.auth.status !== "authenticated" ||
      provider.modelsRetained ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.availability === "unavailable" ||
      provider.driver !== instance.driverKind ||
      provider.instanceId !== model.instanceId
    )
      return yield* new StandaloneExpertRefused({
        message: "Expert engine requires a live authenticated instance and current model catalog.",
      });
    const { version } = provider;
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    if (
      (platform === "linux" || instance.driverKind === "claudeAgent") &&
      !(yield* expertEngineProbesEnabled)
    ) {
      return yield* new StandaloneExpertRefused({
        message: "incompatible: This Expert engine is limited to isolated validation hosts.",
      });
    }
    if (instance.driverKind === "claudeAgent") {
      if (
        instance.managedExpertProfile &&
        version &&
        claudeExpertBuild(platform, architecture)?.version === version
      )
        return { instance, provider };
      return yield* new StandaloneExpertRefused({
        message:
          "incompatible: Claude Code requires a verified CLI (macOS arm64 2.1.335 or Linux x64 2.1.346), absolute executable, private instance API key and no launch overrides.",
      });
    }
    if (instance.driverKind === "codex") {
      if (instance.managedExpertProfile && supportsCodexExpert(platform, architecture, version))
        return { instance, provider };
      return yield* new StandaloneExpertRefused({
        message: "This Codex instance cannot provide a verified private Expert profile.",
      });
    }
    if (!supportsPiExpert(platform, architecture, version, entry === "isolated-replay")) {
      return yield* new StandaloneExpertRefused({
        message: `Standalone Expert isolation requires Pi 1.5.2 on macOS arm64 or 1.10.0 on Linux x64. Detected Pi ${version ?? "unknown"} on ${platform}/${architecture}.`,
      });
    }
    return { instance, provider };
  },
);
