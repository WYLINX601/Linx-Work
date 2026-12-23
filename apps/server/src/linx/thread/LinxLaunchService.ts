// oxlint-disable-next-line effecttsgo/node-builtin-import -- request ids are hashed with node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  type LinxFailure,
  LinxFailureCode,
  type LinxLaunchThreadInput,
  type LinxLaunchThreadResult,
  MessageId,
  ModelSelection,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";

import { ExpertDefinitionService } from "../expert/ExpertDefinitionService.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import {
  SkillPackageService,
  frozenSkillIsolationMessage,
  frozenSkillPreparationMessage,
} from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "./ThreadBindingRepository.ts";
import { standaloneExpertThreadId } from "./StandaloneExpertPolicy.ts";
import { ThreadLauncher } from "./ThreadLauncher.ts";
import { normalizeLinxInputMessage } from "./LinxInputDigest.ts";
import { validateLinxInput } from "./LinxInputPolicy.ts";
import {
  encodeTaskPermission,
  resolveSuiteTaskPermission,
  taskPermissionDenialReasons,
} from "../suite/SuiteTaskPermission.ts";

const sha256 = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const stableJson = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, nested]) => [key, normalize(nested)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value));
};

const commandIdFor = (clientRequestId: string): string => `linx:launch:${sha256(clientRequestId)}`;

const requestHashFor = (input: LinxLaunchThreadInput): string =>
  sha256(
    stableJson({
      snapshotId: input.snapshotId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      workspaceStrategy: input.workspaceStrategy,
      taskPermission: input.taskPermission ?? null,
      initialMessage: normalizeLinxInputMessage(input.initialMessage),
    }),
  );

const failure = (code: LinxFailure["code"], message: string, threadId?: string): LinxFailure => ({
  code,
  message,
  ...(threadId === undefined ? {} : { threadId: ThreadId.make(threadId) }),
});

const retryable = (code: LinxFailure["code"]): boolean =>
  code === "provider_unavailable" || code === "launch_failed";

const decodeStoredModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

interface LaunchPrincipal {
  readonly environmentId: string;
  readonly actor: string;
  readonly canReadProjectFiles?: boolean;
  readonly canWriteProjectFiles?: boolean;
}

const isFailureCode = Schema.is(LinxFailureCode);
const terminalFailure = (code: LinxFailure["code"], threadId: string) =>
  failure(code, "The thread launch was rejected.", threadId);

export class LinxLaunchService extends Context.Service<
  LinxLaunchService,
  {
    readonly launch: (
      input: LinxLaunchThreadInput,
      principal?: LaunchPrincipal,
    ) => Effect.Effect<LinxLaunchThreadResult, LinxFailure>;
  }
>()("t3/linx/thread/LinxLaunchService") {}

export const layer = Layer.effect(
  LinxLaunchService,
  Effect.gen(function* () {
    const snapshots = yield* ExpertSnapshotService;
    const definitions = yield* ExpertDefinitionService;
    const skills = yield* SkillPackageService;
    const bindings = yield* ThreadBindingRepository;
    const launcher = yield* ThreadLauncher;

    const launch = Effect.fn("LinxLaunchService.launch")(function* (
      input: LinxLaunchThreadInput,
      principal?: LaunchPrincipal,
    ) {
      const snapshot = yield* snapshots
        .getById(input.snapshotId)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "LinxSnapshotIntegrityError"
              ? failure("snapshot_integrity", "The expert snapshot failed its integrity check.")
              : failure("launch_failed", "The expert snapshot could not be read."),
          ),
        );
      if (snapshot === null) {
        return yield* Effect.fail(
          failure("snapshot_missing", "The expert snapshot does not exist."),
        );
      }
      yield* definitions
        .assertSelectable(snapshot.expertId)
        .pipe(
          Effect.mapError(() =>
            failure("snapshot_missing", "The selected expert is archived or no longer exists."),
          ),
        );
      const authority = snapshot.schemaVersion === 2 ? principal : undefined;
      if (snapshot.schemaVersion === 2) {
        if (
          authority === undefined ||
          launcher.assertProjectAccess === undefined ||
          launcher.resolveExpertModel === undefined
        ) {
          return yield* Effect.fail(
            failure("forbidden", "An authenticated Expert launch context is required."),
          );
        }
        yield* launcher.assertProjectAccess(input);
      }
      const idempotencyKey =
        authority === undefined
          ? input.clientRequestId
          : `expert-v2:${sha256(stableJson([authority.environmentId, authority.actor, input.clientRequestId]))}`;
      const commandId = commandIdFor(idempotencyKey);
      const threadId = authority === undefined ? commandId : standaloneExpertThreadId(commandId);
      const messageId = commandId;
      const requestHash = requestHashFor(input);
      let taskPermission: ReturnType<typeof resolveSuiteTaskPermission> | null = null;
      if (snapshot.schemaVersion === 2) {
        const resolved = resolveSuiteTaskPermission(input.taskPermission, {
          scope: "project",
          canReadProjectFiles: principal?.canReadProjectFiles === true,
          canWriteProjectFiles: principal?.canWriteProjectFiles === true,
          policy: { maxActiveDelegations: 1 },
          seat: {},
          expert: {
            nativeTools: snapshot.configuration.nativeTools,
            mcpGrants: snapshot.configuration.mcpGrants,
          },
        });
        const reasons = taskPermissionDenialReasons(input.taskPermission, resolved);
        if (reasons.length > 0) {
          return yield* Effect.fail(
            failure(
              "forbidden",
              `Requested task capabilities are unavailable: ${reasons.join(", ")}.`,
            ),
          );
        }
        taskPermission = resolved;
      }
      const taskPermissionJson =
        taskPermission === null ? undefined : encodeTaskPermission(taskPermission);
      let lockedModel: ModelSelection | undefined;

      if (snapshot.assemblyHash !== undefined) {
        const previous = yield* bindings
          .getOutbox(idempotencyKey)
          .pipe(
            Effect.mapError(() =>
              failure("launch_failed", "The launch receipt could not be read.", threadId),
            ),
          );
        if (previous !== null && previous.requestHash !== requestHash) {
          return yield* Effect.fail(
            failure(
              "idempotency_conflict",
              "This client request id was already used with a different payload.",
              threadId,
            ),
          );
        }
        if (previous?.state === "sent") {
          const binding = yield* bindings
            .getBinding(threadId)
            .pipe(
              Effect.mapError(() =>
                failure("launch_failed", "The launch identity could not be read.", threadId),
              ),
            );
          if (
            binding?.snapshotId !== snapshot.snapshotId ||
            binding.projectId !== input.projectId
          ) {
            return yield* Effect.fail(
              failure("binding_missing", "The launch receipt has no matching binding.", threadId),
            );
          }
          return {
            threadId: ThreadId.make(threadId),
            snapshotId: snapshot.snapshotId,
            resumed: true,
          };
        }
        if (previous?.launchModelJson != null) {
          const locked = decodeStoredModel(previous.launchModelJson);
          if (locked._tag === "None")
            return yield* Effect.fail(
              failure("launch_failed", "The stored Expert model selection is invalid."),
            );
          lockedModel = locked.value;
        }
        if (previous?.state === "failed") {
          return yield* Effect.fail(
            terminalFailure(
              isFailureCode(previous.lastError) ? previous.lastError : "launch_failed",
              threadId,
            ),
          );
        }
      }
      yield* validateLinxInput({
        threadId,
        projectId: input.projectId,
        scope: { kind: "project" },
        snapshotId: snapshot.snapshotId,
        actor: principal,
        taskPermission,
        message: input.initialMessage,
      });
      const preferredModel =
        snapshot.schemaVersion === 2
          ? yield* definitions
              .identity(snapshot.expertId)
              .pipe(
                Effect.mapError(() =>
                  failure("launch_failed", "The Expert metadata could not be read."),
                ),
              )
          : null;
      const preferred =
        preferredModel?.preferredModel != null
          ? {
              ...preferredModel.preferredModel,
              instanceId: ProviderInstanceId.make(preferredModel.preferredModel.instanceId),
            }
          : null;
      const modelSelection =
        snapshot.schemaVersion === 2 && launcher.resolveExpertModel !== undefined
          ? yield* launcher.resolveExpertModel(
              lockedModel === undefined ? input : { ...input, modelSelection: lockedModel },
              preferred,
            )
          : input.modelSelection;
      if (modelSelection === undefined) {
        return yield* Effect.fail(
          failure("invalid_request", "This legacy Expert launch requires an explicit model."),
        );
      }
      const resolvedInput = { ...input, modelSelection };
      const launchModelJson = authority === undefined ? undefined : stableJson(modelSelection);

      const assembly = yield* Effect.gen(function* () {
        if (snapshot.assemblyHash === undefined) {
          const legacy = yield* skills.resolveAssembly(snapshot.skillSelection);
          return { ...legacy, access: undefined };
        }
        const environment = yield* launcher.isolatedSkillEnvironment(
          resolvedInput,
          snapshot.schemaVersion === 2,
        );
        if (snapshot.schemaVersion === 2 && environment?.expertPolicyEnforced !== true) {
          return yield* Effect.fail(
            failure("incompatible", "This harness cannot enforce the standalone Expert policy."),
          );
        }
        const frozen = yield* skills.prepareFrozenRuntime(snapshot.assemblyHash, environment);
        if (frozen === null || (snapshot.schemaVersion === 2 && frozen.access.mode !== "toolkit")) {
          return yield* Effect.fail(failure("incompatible", frozenSkillIsolationMessage));
        }
        return frozen;
      }).pipe(
        Effect.mapError((error) => {
          if (!("_tag" in error)) return error;
          if (
            error._tag === "LinxDependencyMissingError" ||
            error._tag === "LinxSkillIntegrityError"
          ) {
            return failure("dependency_missing", frozenSkillPreparationMessage(error));
          }
          return failure("launch_failed", frozenSkillPreparationMessage(error));
        }),
      );

      const bound = yield* bindings
        .bindAndEnqueue({
          idempotencyKey,
          ...(launchModelJson === undefined ? {} : { launchModelJson }),
          kind: "launch",
          requestHash,
          commandId,
          threadId,
          projectId: input.projectId,
          snapshotId: snapshot.snapshotId,
          ...(taskPermissionJson === undefined ? {} : { taskPermissionJson }),
          // A binding created under the native-command policy may execute once its host and
          // driver are admitted. Pre-upgrade rows keep the migration default of 1.
          ...(snapshot.schemaVersion === 2 ? { commandPolicyVersion: 2 } : {}),
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "LinxIdempotencyConflictError"
              ? failure(
                  "idempotency_conflict",
                  "This client request id was already used with a different payload.",
                  threadId,
                )
              : failure("launch_failed", "The launch could not be persisted.", threadId),
          ),
        );

      if (bound.outbox.state === "sent") {
        return {
          threadId: ThreadId.make(threadId),
          snapshotId: snapshot.snapshotId,
          resumed: true,
        } satisfies LinxLaunchThreadResult;
      }
      if (bound.outbox.state === "failed") {
        return yield* Effect.fail(
          terminalFailure(
            isFailureCode(bound.outbox.lastError) ? bound.outbox.lastError : "launch_failed",
            threadId,
          ),
        );
      }
      if (launchModelJson !== undefined && bound.outbox.launchModelJson !== launchModelJson) {
        return yield* Effect.fail(
          failure(
            "launch_failed",
            "The selected model changed during launch. Retry using the same request id.",
            threadId,
          ),
        );
      }
      const recordError = Effect.mapError(() =>
        failure("launch_failed", "The launch outcome could not be persisted.", threadId),
      );

      const outcome = yield* launcher
        .launch({
          commandId,
          threadId,
          messageId: MessageId.make(messageId),
          input: resolvedInput,
          ...(assembly.access === undefined ? {} : { skillAccess: assembly.access }),
        })
        .pipe(Effect.result);

      if (outcome._tag === "Failure") {
        const launchFailure = outcome.failure;
        if (retryable(launchFailure.code)) {
          yield* bindings.markPending(idempotencyKey, launchFailure.code).pipe(recordError);
          return yield* Effect.fail(launchFailure);
        }
        yield* bindings.markFailed(idempotencyKey, launchFailure.code).pipe(recordError);
        return yield* Effect.fail(terminalFailure(launchFailure.code, threadId));
      }

      if (assembly.access !== undefined && outcome.success.runId === null) {
        yield* bindings.markPending(idempotencyKey, "launch_failed").pipe(recordError);
        return yield* Effect.fail(
          failure(
            "launch_failed",
            "The frozen Skill launch did not return a run identity.",
            threadId,
          ),
        );
      }

      yield* bindings
        .markSent(idempotencyKey, outcome.success.runId, {
          snapshotId: snapshot.snapshotId,
          assemblyJson: assembly.assemblyJson,
          assemblyHash: assembly.assemblyHash,
          ...(authority === undefined ? {} : { environmentId: authority.environmentId }),
        })
        .pipe(recordError);
      return {
        threadId: ThreadId.make(threadId),
        snapshotId: snapshot.snapshotId,
        resumed: bound.resumed || outcome.success.resumed,
      } satisfies LinxLaunchThreadResult;
    });

    return LinxLaunchService.of({ launch });
  }),
);
