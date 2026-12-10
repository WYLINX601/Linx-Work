import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Schema from "effect/Schema";

import {
  CommandId,
  type LinxFailure,
  type ModelSelection,
  MessageId,
  ThreadId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";

import * as ServerConfig from "../../../config.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProjectStoreV2 } from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { ProviderInstanceRegistry } from "../../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  assertStandaloneExpertProvider,
  isStandaloneExpertThread,
  standaloneSkillEnvironment,
} from "../../thread/StandaloneExpertPolicy.ts";
import {
  ThreadLauncher,
  type LinxThreadLaunchOutcome,
  type LinxThreadLaunchRequest,
} from "../../thread/ThreadLauncher.ts";

const isThreadLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const isProviderDisabled = Schema.is(
  ThreadManagement.ThreadManagementProviderInstanceDisabledError,
);

const failure = (code: LinxFailure["code"], message: string, threadId: string): LinxFailure => ({
  code,
  message,
  threadId: ThreadId.make(threadId),
});

export const layer = Layer.effect(
  ThreadLauncher,
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const documents = yield* DocumentText.DocumentText;
    const fileSystem = yield* FileSystem.FileSystem;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const projects = yield* Effect.serviceOption(ProjectStoreV2);
    const providers = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providerInstances = yield* ProviderInstanceRegistry;
    const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const projectFor = Effect.fn("LinxT3ThreadLauncher.projectFor")(function* (
      projectId: LinxThreadLaunchRequest["input"]["projectId"],
    ) {
      const missing: LinxFailure = {
        code: "not_found",
        message: "The selected project is unavailable.",
      };
      if (Option.isNone(projects)) return yield* Effect.fail(missing);
      const project = yield* projects.value.get(projectId).pipe(Effect.mapError(() => missing));
      if (Option.isNone(project) || project.value.archivedAt !== null)
        return yield* Effect.fail(missing);
      return project.value;
    });
    return ThreadLauncher.of({
      assertProjectAccess: Effect.fn("LinxT3ThreadLauncher.assertProjectAccess")((input) =>
        projectFor(input.projectId).pipe(Effect.asVoid),
      ),
      resolveExpertModel: Effect.fn("LinxT3ThreadLauncher.resolveExpertModel")(
        function* (input, preferred) {
          const project = yield* projectFor(input.projectId);
          if (Option.isNone(providers) || Option.isNone(settings)) {
            return yield* Effect.fail({
              code: "provider_unavailable",
              message: "The host model catalog is unavailable.",
            } satisfies LinxFailure);
          }
          const current = yield* settings.value.getSettings.pipe(
            Effect.mapError(
              () =>
                ({
                  code: "provider_unavailable",
                  message: "Project model settings are unavailable.",
                }) satisfies LinxFailure,
            ),
          );
          const candidates = (yield* providers.value.getProviders).filter(
            (provider) =>
              provider.enabled &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.availability !== "unavailable" &&
              resolveProjectProviderInstanceEnabled(current, input.projectId, provider.instanceId),
          );
          const configured = resolveProjectSettings(current, input.projectId, project).settings
            .defaultModelSelection;
          const resolveSelection = (requested: ModelSelection | null) => {
            if (requested === null) return undefined;
            const provider = candidates.find(
              (candidate) => candidate.instanceId === requested.instanceId,
            );
            const model = provider?.models.find(
              (entry) =>
                (provider.driver !== "pi" || entry.slug !== "default") &&
                (entry.slug === requested.model || entry.aliases?.includes(requested.model)),
            );
            return model === undefined ? undefined : { ...requested, model: model.slug };
          };
          if (input.modelSelection !== undefined) {
            const explicit = resolveSelection(input.modelSelection);
            if (explicit !== undefined) return explicit;
            return yield* Effect.fail({
              code: "provider_unavailable",
              message: "The explicitly selected model is unavailable for this project.",
            } satisfies LinxFailure);
          }
          const selection = resolveSelection(preferred) ?? resolveSelection(configured ?? null);
          if (selection !== undefined) return selection;
          for (const provider of candidates) {
            if (provider.driver !== "pi") continue;
            const models = provider.models.filter((entry) => entry.slug !== "default");
            const model = models.find((entry) => entry.isDefault) ?? models[0];
            if (model === undefined) continue;
            const selection = { instanceId: provider.instanceId, model: model.slug };
            if (
              yield* assertStandaloneExpertProvider(providerInstances, selection).pipe(
                Effect.isSuccess,
              )
            ) {
              return selection;
            }
          }
          return yield* Effect.fail({
            code: candidates.length === 0 ? "provider_unavailable" : "incompatible",
            message: "No enabled model supports isolated Expert execution for this project.",
          } satisfies LinxFailure);
        },
      ),
      isolatedSkillEnvironment: Effect.fn("LinxT3ThreadLauncher.isolatedSkillEnvironment")(
        function* (input, expertV2) {
          if (!expertV2) return null;
          return yield* assertStandaloneExpertProvider(
            providerInstances,
            input.modelSelection,
          ).pipe(
            Effect.as(standaloneSkillEnvironment),
            Effect.mapError(
              (error) =>
                ({
                  code: "incompatible",
                  message: error.message,
                }) satisfies LinxFailure,
            ),
          );
        },
      ),
      launch: Effect.fn("LinxT3ThreadLauncher.launch")(function* (
        request: LinxThreadLaunchRequest,
      ): Effect.fn.Return<LinxThreadLaunchOutcome, LinxFailure> {
        const standalone = isStandaloneExpertThread(ThreadId.make(request.threadId));
        if (
          standalone ? request.skillAccess?.mode !== "toolkit" : request.skillAccess !== undefined
        ) {
          return yield* Effect.fail(
            failure(
              "incompatible",
              "This harness cannot isolate Skill discovery.",
              request.threadId,
            ),
          );
        }
        const result = yield* ThreadMessageIntake.launchThread({
          commandId: CommandId.make(request.commandId),
          threadId: ThreadId.make(request.threadId),
          projectId: request.input.projectId,
          title: request.input.title,
          generateTitle: false,
          titleRenamed: true,
          modelSelection: request.input.modelSelection,
          runtimeMode: request.input.runtimeMode,
          interactionMode: request.input.interactionMode,
          workspaceStrategy: request.input.workspaceStrategy,
          initialMessage: {
            messageId: MessageId.make(request.messageId),
            text: request.input.initialMessage.text,
            attachments: [],
          },
          createdBy: "user",
          creationSource: "web",
        }).pipe(
          Effect.mapError((error) =>
            failure(
              isProviderDisabled(error)
                ? "provider_unavailable"
                : isThreadLaunchError(error) && error.operation === "resolve-project"
                  ? "invalid_request"
                  : "launch_failed",
              isProviderDisabled(error)
                ? "The selected provider is unavailable."
                : isThreadLaunchError(error)
                  ? `T3 launch failed during ${error.operation}.`
                  : "T3 launch failed.",
              request.threadId,
            ),
          ),
          Effect.provideService(ThreadLaunch.ThreadLaunchService, launches),
          Effect.provideService(DocumentText.DocumentText, documents),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        );
        return {
          resumed: result.resumed,
          runId:
            result.projection.runs.find((run) => run.userMessageId === request.messageId)?.id ??
            null,
        };
      }),
    });
  }),
);
