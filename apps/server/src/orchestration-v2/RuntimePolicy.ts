import {
  isRuntimeModeAbove,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { checkCodexProjectMcp } from "../provider/CodexExpertRuntime.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ExpertSnapshotService } from "../linx/expert/ExpertSnapshotService.ts";
import { SkillPackageService } from "../linx/skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "../linx/thread/ThreadBindingRepository.ts";
import {
  isStandaloneExpertThread,
  resolveStandaloneExpertPolicy,
  StandaloneExpertRefused,
} from "../linx/thread/StandaloneExpertPolicy.ts";
import {
  resolveSuitePolicy,
  SuiteExecutionPolicy,
  SuiteExecutionRefused,
} from "../linx/suite/SuiteExecutionPolicy.ts";
import {
  SuiteV2ExecutionPolicy,
  SuiteV2ExecutionRefused,
  suiteV2ThreadRole,
} from "../linx/suite/SuiteV2ExecutionPolicy.ts";
import {
  RuntimePolicyAboveCeilingError,
  RuntimePolicyV2,
  type RuntimePolicyV2Shape,
} from "./RuntimePolicyService.ts";

export { isRuntimePolicyAboveCeilingError } from "./RuntimePolicyService.ts";
export { RuntimePolicyAboveCeilingError, RuntimePolicyV2 };
export type { RuntimePolicyV2Shape };

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
  SuiteExecutionRefused,
  SuiteV2ExecutionRefused,
  StandaloneExpertRefused,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
  | FileSystem.FileSystem
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    const suitePolicy = yield* Effect.serviceOption(SuiteExecutionPolicy);
    const suiteV2Policy = yield* Effect.serviceOption(SuiteV2ExecutionPolicy);
    const expertBindings = yield* Effect.serviceOption(ThreadBindingRepository);
    const expertSnapshots = yield* Effect.serviceOption(ExpertSnapshotService);
    const expertSkills = yield* Effect.serviceOption(SkillPackageService);
    const fileSystem = yield* FileSystem.FileSystem;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const workspace = yield* workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        const base = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
        });
        if (isStandaloneExpertThread(input.thread.id)) {
          if (
            Option.isNone(expertBindings) ||
            Option.isNone(expertSnapshots) ||
            Option.isNone(expertSkills)
          ) {
            return yield* new StandaloneExpertRefused({
              message: "The standalone Expert policy is unavailable.",
            });
          }
          const standalone = yield* resolveStandaloneExpertPolicy(
            providerInstances,
            input.thread,
            input.modelSelection,
            base,
          ).pipe(
            Effect.provideService(ThreadBindingRepository, expertBindings.value),
            Effect.provideService(ExpertSnapshotService, expertSnapshots.value),
            Effect.provideService(SkillPackageService, expertSkills.value),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
          if (instance?.driverKind === "codex" && standalone.expertNativeExecution) {
            yield* checkCodexProjectMcp(fileSystem, cwd);
          }
          return standalone;
        }
        if (suiteV2ThreadRole(input.thread.id) !== undefined) {
          if (Option.isNone(suiteV2Policy)) {
            return yield* new SuiteV2ExecutionRefused({
              message: "Suite v2 execution policy is unavailable.",
            });
          }
          const suite = yield* suiteV2Policy.value.resolve(
            input.thread,
            input.modelSelection,
            base,
          );
          if (instance?.driverKind === "codex" && suite.cwd)
            yield* checkCodexProjectMcp(fileSystem, suite.cwd);
          return suite;
        }
        return yield* resolveSuitePolicy(suitePolicy, input.thread, input.modelSelection, base);
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy: ProviderAdapter.ProviderAdapterRuntimePolicy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
