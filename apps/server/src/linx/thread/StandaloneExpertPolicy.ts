import { StandaloneExpertRefused, assertStandaloneExpertProvider } from "./ExpertEngine.ts";
export { StandaloneExpertRefused, assertStandaloneExpertProvider };
import { type ModelSelection, type OrchestrationV2AppThread, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ServerConfig } from "../../config.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import {
  SkillPackageService,
  frozenSkillExecutionInstructions,
  frozenSkillIsolationMessage,
  frozenSkillPreparationMessage,
} from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "./ThreadBindingRepository.ts";
import { resolveExpertNativeExecution } from "./ExpertNativeExecution.ts";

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
    options?: { readonly driverVersion?: string | null },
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
    const instance = yield* providers.getInstance(model.instanceId);
    const driverVersion =
      options?.driverVersion ??
      (instance === undefined ? undefined : (yield* instance.snapshot.getSnapshot).version);
    const nativeExecution = yield* resolveExpertNativeExecution({
      binding,
      driver: instance?.driverKind ?? "",
      driverVersion: driverVersion ?? "",
      entry: "standalone",
      scope: "project",
      policy: base,
      now: yield* Clock.currentTimeMillis,
    });
    if (nativeExecution.mode === "toolkit") {
      // Operators need to know why an Expert kept the read-only Toolkit: the thread, driver and
      // exact admission reason are the only way to tell a missing record from a revoked one.
      yield* Effect.logWarning("Standalone Expert kept the read-only Toolkit.", {
        threadId: thread.id,
        snapshotId: binding.snapshotId,
        driver: instance?.driverKind ?? "",
        driverVersion: driverVersion ?? "",
        reason: nativeExecution.reason,
      });
    }
    const config = yield* Effect.serviceOption(ServerConfig);
    const projectionRoot =
      nativeExecution.mode === "native" &&
      Option.isSome(config) &&
      base.cwd !== null &&
      base.cwd !== undefined
        ? `${config.value.linxSkillProjectionDir}/${snapshot.assemblyHash}`
        : undefined;
    const environment =
      projectionRoot === undefined || base.cwd === null || base.cwd === undefined
        ? standaloneSkillEnvironment
        : {
            ...standaloneSkillEnvironment,
            frozenProjection: {
              root: projectionRoot,
              worktree: base.cwd,
            },
          };
    const assembly = yield* skills
      .prepareFrozenRuntime(snapshot.assemblyHash, environment)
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
    const effectiveRuntimeMode =
      nativeExecution.mode === "native" ? nativeExecution.policy.runtimeMode : "approval-required";
    const native = nativeExecution.mode === "native";
    const standaloneExpertInstructions = [
      "Follow this Expert's role, persona and instructions.",
      native
        ? assembly.projection === undefined
          ? "Use the authenticated Skill tools to read the frozen Skills, and this thread's native file and command tools for project work. The frozen Skills stay read-only."
          : `Use the authenticated Skill tools to read the frozen Skills, and this thread's native file and command tools for project work. The verified read-only Skill projection is at ${assembly.projection}; run scripts from there and never treat it as a writable root. Project files outside that projection remain ordinary project files.`
        : "This thread is limited to the authenticated read-only Toolkit. Do not claim project files were read or commands ran; explain the limitation and what the user can do.",
      frozenSkillExecutionInstructions(effectiveRuntimeMode, base.interactionMode),
      frozenIdentity,
    ].join("\n\n");
    const nativePolicy: ProviderAdapterV2RuntimePolicy = native
      ? {
          ...base,
          runtimeMode: effectiveRuntimeMode,
          // Codex and Pi may natively escalate a mode; the target thread's own choice, the Suite
          // ceiling and the managed ceiling all stay in force.
          ...(base.maxRuntimeMode === undefined ? {} : { maxRuntimeMode: base.maxRuntimeMode }),
          // A read-only sandbox stays read-only even in the strongest runtime mode.
          approvalPolicy: base.approvalPolicy,
          sandboxPolicy: base.sandboxPolicy,
          standaloneExpertInstructions,
          expertNativeExecution: true,
          ...(assembly.projection === undefined
            ? {}
            : { expertSkillProjection: assembly.projection }),
        }
      : {
          ...base,
          runtimeMode: "approval-required",
          maxRuntimeMode: "approval-required",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          standaloneExpertInstructions,
        };
    return nativePolicy;
  },
);
