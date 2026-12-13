import { StandaloneExpertRefused, assertStandaloneExpertProvider } from "./ExpertEngine.ts";
export { StandaloneExpertRefused, assertStandaloneExpertProvider };
import { type ModelSelection, type OrchestrationV2AppThread, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import {
  SkillPackageService,
  frozenSkillExecutionInstructions,
  frozenSkillIsolationMessage,
  frozenSkillPreparationMessage,
} from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "./ThreadBindingRepository.ts";

const prefix = "linx:standalone-expert:";
const encodeInstructions = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const standaloneExpertThreadId = (commandId: string) => ThreadId.make(prefix + commandId);
export const isStandaloneExpertThread = (id: ThreadId) => id.startsWith(prefix);

const unavailable = () =>
  new StandaloneExpertRefused({
    message: "This harness cannot enforce the standalone Expert policy.",
  });

export const standaloneSkillEnvironment = {
  nativeSkillDiscoveryDisabled: true,
  authenticatedTextToolkit: true,
  expertPolicyEnforced: true,
} as const;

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
      .pipe(
        Effect.mapError(
          (error) => new StandaloneExpertRefused({ message: frozenSkillPreparationMessage(error) }),
        ),
      );
    if (assembly?.access.mode !== "toolkit")
      return yield* new StandaloneExpertRefused({ message: frozenSkillIsolationMessage });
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
      frozenSkillExecutionInstructions(base.runtimeMode, base.interactionMode),
      frozenIdentity,
    ].join("\n\n");
    return { ...base, standaloneExpertInstructions } satisfies ProviderAdapterV2RuntimePolicy;
  },
);
