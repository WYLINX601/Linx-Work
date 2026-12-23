import { StandaloneExpertRefused, assertStandaloneExpertProvider } from "./ExpertEngine.ts";
export { StandaloneExpertRefused, assertStandaloneExpertProvider };
import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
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
import { isMalformedStoredTaskPermission } from "../suite/SuiteTaskPermission.ts";
import { ThreadBindingRepository, type LinxThreadBinding } from "./ThreadBindingRepository.ts";
import { resolveExpertNativeExecution } from "./ExpertNativeExecution.ts";

const prefix = "linx:standalone-expert:";
const encodeInstructions = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const standaloneExpertThreadId = (commandId: string) => ThreadId.make(prefix + commandId);
export const isStandaloneExpertThread = (id: ThreadId) => id.startsWith(prefix);

type StandaloneBindingIdentity = Pick<
  LinxThreadBinding,
  | "threadId"
  | "projectId"
  | "snapshotId"
  | "suiteSnapshotId"
  | "suiteContextId"
  | "memberKey"
  | "parentThreadId"
  | "workflowId"
  | "workflowSkillRefJson"
  | "workflowAssemblyHash"
  | "taskPermissionJson"
>;

type StandaloneThreadIdentity = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "forkedFrom" | "delegatedFrom" | "workflowRun"
>;

/** A historical or current standalone binding with no Suite, workflow, or parent identity. */
export const isStandaloneExpertBindingIdentity = (
  binding: StandaloneBindingIdentity | null,
  projectId?: string,
): binding is StandaloneBindingIdentity =>
  binding !== null &&
  (projectId === undefined || binding.projectId === projectId) &&
  binding.snapshotId.length > 0 &&
  binding.suiteSnapshotId === null &&
  binding.suiteContextId == null &&
  binding.memberKey === null &&
  binding.parentThreadId === null &&
  binding.workflowId === null &&
  binding.workflowSkillRefJson === null &&
  binding.workflowAssemblyHash === null &&
  !isMalformedStoredTaskPermission(binding.taskPermissionJson);

/** A standalone Expert is a pure root thread, not a side chat, workflow step, fork, or delegation. */
export const isStandaloneExpertThreadIdentity = (thread: StandaloneThreadIdentity): boolean =>
  thread.lineage.parentThreadId === null &&
  thread.lineage.relationshipToParent === null &&
  thread.lineage.rootThreadId === thread.id &&
  thread.lineage.sideChat !== true &&
  thread.lineage.workflowStep !== true &&
  thread.forkedFrom === null &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

/** Shared structural check for Suite root threads and shells. */
export const isPureRootThreadIdentity = (
  thread: Pick<
    StandaloneThreadIdentity | OrchestrationV2ThreadShell,
    "id" | "lineage" | "forkedFrom" | "delegatedFrom" | "workflowRun"
  >,
): boolean =>
  thread.lineage.parentThreadId === null &&
  thread.lineage.relationshipToParent === null &&
  thread.lineage.rootThreadId === thread.id &&
  thread.lineage.sideChat !== true &&
  thread.lineage.workflowStep !== true &&
  thread.forkedFrom === null &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null;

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
    base: ProviderAdapterRuntimePolicy,
  ) {
    const bindings = yield* ThreadBindingRepository;
    const snapshots = yield* ExpertSnapshotService;
    const skills = yield* SkillPackageService;
    yield* assertStandaloneExpertProvider(providers, model);
    const binding = yield* bindings.getBinding(thread.id).pipe(Effect.mapError(unavailable));
    if (
      !isStandaloneExpertBindingIdentity(binding, thread.projectId) ||
      binding.threadId !== thread.id ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !isStandaloneExpertThreadIdentity(thread)
    ) {
      return yield* unavailable();
    }
    const snapshot = yield* snapshots
      .getById(binding.snapshotId)
      .pipe(Effect.mapError(unavailable));
    if (snapshot?.schemaVersion !== 2) return yield* unavailable();
    const nativeExecution = yield* resolveExpertNativeExecution({
      binding,
      policy: base,
    });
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
    const nativePolicy: ProviderAdapterRuntimePolicy = native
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
