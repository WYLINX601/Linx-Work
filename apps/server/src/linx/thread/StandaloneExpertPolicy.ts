import { allowsExpertDriver, type ExpertEntry } from "./ExpertEngine.ts";
import { type ModelSelection, type OrchestrationV2AppThread, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { PI_STANDALONE_EXPERT_VERSION } from "@t3tools/provider-pi/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { supportedExpertCodexVersions } from "../../provider/CodexExpertRuntime.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "./ThreadBindingRepository.ts";

const prefix = "linx:standalone-expert:";
const encodeInstructions = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const standaloneExpertThreadId = (commandId: string) => ThreadId.make(prefix + commandId);
export const isStandaloneExpertThread = (id: ThreadId) => id.startsWith(prefix);

export class StandaloneExpertRefused extends Schema.TaggedError<StandaloneExpertRefused>()(
  "StandaloneExpertRefused",
  { message: Schema.String },
) {}

const unavailable = () =>
  new StandaloneExpertRefused({
    message: "This harness cannot enforce the standalone Expert policy.",
  });

export const standaloneSkillEnvironment = {
  nativeSkillDiscoveryDisabled: true,
  authenticatedTextToolkit: true,
  expertPolicyEnforced: true,
} as const;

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
    if (instance.driverKind === "claudeAgent") {
      if (
        instance.managedExpertProfile &&
        platform === "darwin" &&
        architecture === "arm64" &&
        version === "2.1.335"
      )
        return { instance, provider };
      return yield* new StandaloneExpertRefused({
        message:
          "incompatible: Claude Code requires a verified macOS arm64 CLI 2.1.335, absolute executable, private instance API key and no launch overrides.",
      });
    }
    if (instance.driverKind === "codex") {
      if (
        instance.managedExpertProfile &&
        platform === "darwin" &&
        architecture === "arm64" &&
        version &&
        supportedExpertCodexVersions.has(version)
      )
        return { instance, provider };
      return yield* new StandaloneExpertRefused({
        message: "This Codex instance cannot provide a verified private Expert profile.",
      });
    }
    if (
      version !== PI_STANDALONE_EXPERT_VERSION ||
      platform !== "darwin" ||
      architecture !== "arm64"
    ) {
      return yield* new StandaloneExpertRefused({
        message: `Standalone Expert isolation requires Pi ${PI_STANDALONE_EXPERT_VERSION} on macOS arm64. Detected Pi ${version ?? "unknown"} on ${platform}/${architecture}.`,
      });
    }
    return { instance, provider };
  },
);

export const resolveStandaloneExpertPolicy = Effect.fn("linx.expert.resolveStandalonePolicy")(
  function* (
    providers: ProviderInstanceRegistry["Service"],
    thread: OrchestrationV2AppThread,
    model: ModelSelection,
    base: ProviderAdapterV2RuntimePolicy,
  ) {
    const bindings = yield* ThreadBindingRepository;
    const snapshots = yield* ExpertSnapshotService;
    const skills = yield* SkillPackageService;
    yield* assertStandaloneExpertProvider(providers, model);
    const binding = yield* bindings.getBinding(thread.id).pipe(Effect.mapError(unavailable));
    if (
      binding === null ||
      binding.projectId !== thread.projectId ||
      binding.suiteSnapshotId !== null ||
      binding.memberKey !== null ||
      binding.parentThreadId !== null ||
      thread.lineage.relationshipToParent !== null
    ) {
      return yield* unavailable();
    }
    const snapshot = yield* snapshots
      .getById(binding.snapshotId)
      .pipe(Effect.mapError(unavailable));
    if (snapshot?.schemaVersion !== 2) return yield* unavailable();
    const assembly = yield* skills
      .prepareFrozenRuntime(snapshot.assemblyHash, standaloneSkillEnvironment)
      .pipe(Effect.mapError(unavailable));
    if (assembly?.access.mode !== "toolkit") return yield* unavailable();
    const nodes = yield* skills
      .frozenNodes(snapshot.assemblyHash)
      .pipe(Effect.mapError(unavailable));
    const descriptions = yield* Effect.forEach(nodes, (ref) => skills.getByRef(ref)).pipe(
      Effect.mapError(unavailable),
    );
    if (descriptions.some((entry) => entry === null)) return yield* unavailable();
    const { roleType, persona, instructions, references } = snapshot.configuration;
    const frozenIdentity = yield* encodeInstructions({
      snapshotId: snapshot.snapshotId,
      assemblyHash: snapshot.assemblyHash,
      roleType,
      persona,
      instructions,
      skills: descriptions.map((entry, index) => ({
        packageId: nodes[index]?.packageId,
        name: entry?.name,
        description: entry?.description,
      })),
      references: references.map(({ name, sha256 }) => ({ name, sha256 })),
    }).pipe(Effect.mapError(unavailable));
    const standaloneExpertInstructions = [
      "Follow this Expert's role, persona and instructions. Use the pinned references and frozen Skills through the authenticated tools listed for this thread.",
      frozenIdentity,
    ].join("\n\n");
    return { ...base, standaloneExpertInstructions } satisfies ProviderAdapterV2RuntimePolicy;
  },
);
