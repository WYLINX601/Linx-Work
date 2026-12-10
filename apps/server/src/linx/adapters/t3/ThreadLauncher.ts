import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Schema from "effect/Schema";

import {
  CommandId,
  type LinxFailure,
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
import * as ServerSettings from "../../../serverSettings.ts";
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
          const requested = input.modelSelection ?? preferred ?? configured;
          if (requested !== null && requested !== undefined) {
            const provider = candidates.find(
              (candidate) => candidate.instanceId === requested.instanceId,
            );
            if (
              provider?.models.some(
                (model) =>
                  model.slug === requested.model || model.aliases?.includes(requested.model),
              )
            )
              return requested;
            if (input.modelSelection !== undefined || preferred !== null) {
              return yield* Effect.fail({
                code: "provider_unavailable",
                message:
                  input.modelSelection !== undefined
                    ? "The explicitly selected model is unavailable for this project."
                    : "The Expert's preferred model is unavailable for this project.",
              } satisfies LinxFailure);
            }
          }
          for (const provider of candidates) {
            const model = provider.models.find((entry) => entry.isDefault) ?? provider.models[0];
            if (model !== undefined) return { instanceId: provider.instanceId, model: model.slug };
          }
          return yield* Effect.fail({
            code: "provider_unavailable",
            message: "No enabled model is available for this project.",
          } satisfies LinxFailure);
        },
      ),
      // The generic provider launch API cannot confine native Skill discovery.
      isolatedSkillEnvironment: Effect.fn("LinxT3ThreadLauncher.isolatedSkillEnvironment")(() =>
        Effect.succeed(null),
      ),
      launch: Effect.fn("LinxT3ThreadLauncher.launch")(function* (
        request: LinxThreadLaunchRequest,
      ): Effect.fn.Return<LinxThreadLaunchOutcome, LinxFailure> {
        if (request.skillAccess !== undefined) {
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
