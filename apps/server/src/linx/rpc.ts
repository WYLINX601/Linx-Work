// oxlint-disable-next-line effecttsgo/node-builtin-import -- preview batch revisions hash canonical JSON.
import * as NodeCrypto from "node:crypto";

import { studioCommand, studioError } from "./sync/StudioCommand.ts";
import {
  LINX_AVATAR_MAX_BYTES,
  ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  type ExpertModelAvailabilityReason,
  LinxWsRpcGroup,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type LinxFailure,
  type LinxExpertSkillFailure,
  type LinxWorkspaceImportAttachmentFailure,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RpcSerialization } from "effect/rpc";

import { WorkspaceAssetImport } from "../assets/WorkspaceAssetImport.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import {
  ExpertDefinitionService,
  type ExpertMutationActor,
} from "./expert/ExpertDefinitionService.ts";
import { pinExpertReference } from "./expert/ExpertReference.ts";
import { previewExpertRoleImport } from "./expert/ExpertRoleImport.ts";
import { canonicalExpertV2Json } from "./expert/ExpertV2Fingerprint.ts";
import { LinxSkillInputError } from "./persistence/Errors.ts";
import { ExpertSnapshotService } from "./expert/ExpertSnapshotService.ts";
import { McpConnectionService } from "./mcp/McpConnectionService.ts";
import { sniffAvatarImage } from "./persistence/IdentityIcon.ts";
import { invalidJsonToken } from "./persistence/JsonValidation.ts";
import { LinxResourceStore } from "./persistence/LinxResourceStore.ts";
import { SkillPackageService } from "./skill/SkillPackageService.ts";
import { suiteLaunchEnabled } from "./suite/SuiteFeature.ts";
import { SuiteLaunchService } from "./suite/SuiteLaunchService.ts";
import { SuiteService } from "./suite/SuiteService.ts";
import { SuiteV2Service } from "./suite/SuiteV2Service.ts";
import { SuiteContextService } from "./suite/SuiteContextService.ts";
import { SuiteMemberService } from "./suite/SuiteMemberService.ts";
import { SuiteWorktreeManager } from "./suite/SuiteWorktreeManager.ts";
import {
  admitsSuiteSessionScope,
  noSuiteSessionAdmission,
  SuiteSessionAdmission,
  type SuiteSessionScope,
} from "./suite/SuiteSessionAdmission.ts";
import { SuiteV2ExecutionPolicy, suiteV2ThreadRole } from "./suite/SuiteV2ExecutionPolicy.ts";
import { resolveExpertNativeExecution } from "./thread/ExpertNativeExecution.ts";
import { LinxLaunchService } from "./thread/LinxLaunchService.ts";
import { LinxRunAuditService } from "./thread/LinxRunAuditService.ts";
import {
  type LinxThreadBinding,
  ThreadBindingRepository,
} from "./thread/ThreadBindingRepository.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** Set by the authenticated server connection, never by an RPC payload. */
export const ExpertRpcActor = Context.Reference<ExpertMutationActor | undefined>(
  "t3/linx/rpc/ExpertRpcActor",
  { defaultValue: () => undefined },
);

const isExpertV2Write = (
  value: unknown,
): value is { readonly tag: string; readonly payload: unknown } =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "Request" &&
  "tag" in value &&
  "payload" in value &&
  (value.tag === WS_METHODS.linxExpertsPublishV2 ||
    value.tag === WS_METHODS.linxExpertsUpdateMetadata ||
    value.tag === WS_METHODS.linxExpertsArchiveV2 ||
    value.tag === WS_METHODS.linxExpertsPreviewRoleImport ||
    value.tag === WS_METHODS.linxExpertsPinReference ||
    value.tag === WS_METHODS.linxSuitesPreviewSuiteManuals ||
    value.tag === WS_METHODS.linxSuitesPublishSuiteManuals ||
    value.tag === WS_METHODS.linxSuitesPublishV2 ||
    value.tag === WS_METHODS.linxSuitesArchiveV2 ||
    value.tag === WS_METHODS.linxSuitesSetProjectRegistry ||
    value.tag === WS_METHODS.linxSuitesOpenContext ||
    value.tag === WS_METHODS.linxSuitesCloseContext ||
    value.tag === WS_METHODS.linxSuitesMergeContextToMain ||
    value.tag === WS_METHODS.linxSuitesOpenMember ||
    value.tag === WS_METHODS.linxThreadsReplayRun ||
    value.tag === WS_METHODS.linxSuitesLaunch);

export const socketSerialization = Layer.succeed(RpcSerialization.RpcSerialization, {
  ...RpcSerialization.json,
  makeUnsafe: () => {
    const parser = RpcSerialization.json.makeUnsafe();
    const decoder = new TextDecoder();
    const strictDecoder = new TextDecoder("utf-8", { fatal: true });
    return {
      ...parser,
      decode: (data) => {
        const text = typeof data === "string" ? data : decoder.decode(data);
        const messages = parser.decode(text).map((message) => {
          if (
            typeof message !== "object" ||
            message === null ||
            !("_tag" in message) ||
            message._tag !== "Request" ||
            !("tag" in message) ||
            !("payload" in message) ||
            (message.tag !== ORCHESTRATION_V2_WS_METHODS.launchThread &&
              (message.tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand ||
                typeof message.payload !== "object" ||
                message.payload === null ||
                Reflect.get(message.payload, "type") !== "delegated_task.request"))
          )
            return message;
          const payload = message.payload;
          return typeof payload === "object" &&
            payload !== null &&
            (Object.hasOwn(payload, "memberKey") || Object.hasOwn(payload, "suiteContextId"))
            ? { ...message, payload: null }
            : message;
        });
        if (!messages.some(isExpertV2Write)) return messages;
        try {
          const source = typeof data === "string" ? text : strictDecoder.decode(data);
          if (invalidJsonToken(source) === null) return messages;
        } catch {
          // Malformed byte sequences must not be silently replaced in a publication.
        }
        // A null payload uses the ordinary RPC validation failure, with the original request ID.
        return messages.map((message) =>
          isExpertV2Write(message) ? { ...message, payload: null } : message,
        );
      },
    };
  },
});

const isSkillInputError = Schema.is(LinxSkillInputError);

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });

const mapError = (error: { readonly _tag: string }): LinxFailure => {
  switch (error._tag) {
    case "LinxRevisionConflictError":
      return failure("revision_conflict", "The item was changed by another save.");
    case "LinxDefinitionMissingError":
      return failure("not_found", "The requested Linx item does not exist.");
    case "LinxDefinitionArchivedError":
      return failure("revision_conflict", "The item is archived and cannot be changed.");
    case "LinxDependencyMissingError":
      return "category" in error && error.category === "saved-bearer-required-for-endpoint"
        ? failure(
            "dependency_missing",
            "Use the saved endpoint or enter a bearer token for the new endpoint.",
          )
        : failure("dependency_missing", "A referenced Linx item is missing or does not match.");
    case "LinxLimitExceededError":
      return failure("limit_exceeded", "The skill package exceeds an import limit.");
    case "LinxMcpTransportError":
      return failure("provider_unavailable", "The external MCP endpoint could not be used.");
    case "LinxSnapshotConflictError":
      return failure("idempotency_conflict", "This expert revision already has different content.");
    case "LinxSnapshotIntegrityError":
      return failure("snapshot_integrity", "A Linx snapshot failed its integrity check.");
    case "LinxSkillInputError":
      return failure(
        isSkillInputError(error) && error.location === "expert schemaVersion"
          ? "incompatible"
          : "invalid_request",
        "message" in error && typeof error.message === "string"
          ? error.message
          : "The Expert configuration is invalid.",
      );
    case "LinxExpertWriteForbiddenError":
      return failure(
        "forbidden",
        "Current credentials do not permit Expert configuration changes.",
      );
    case "LinxSkillIntegrityError":
      return failure(
        "invalid_request",
        "A registered skill package failed its content integrity check.",
      );
    case "LinxResourcePathError":
      return failure("invalid_request", "A Linx resource path was rejected.");
    case "LinxSuitePolicyError":
      return failure("invalid_request", "The suite execution policy is not supported.");
    case "LinxVersionIncompatibleError":
      return failure(
        "incompatible",
        "The selected entity is incompatible with this legacy entry point.",
      );
    case "LinxIdempotencyConflictError":
      return failure("idempotency_conflict", "This request was already used with different input.");
    default:
      return failure("launch_failed", "The Linx request could not be completed.");
  }
};

const decodePreviewModel = Schema.decodeEffect(ModelSelection);

const mapped = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError(mapError));

const mapSkillRegistrationError = (
  error: Effect.Error<ReturnType<SkillPackageService["Service"]["importDirectory" | "archive"]>>,
): LinxFailure => {
  switch (error._tag) {
    case "LinxSkillInputError":
      return failure(
        error.location === "expert schemaVersion" ? "incompatible" : "invalid_request",
        error.message,
      );
    case "LinxSkillPreviewChangedError":
      return failure("revision_conflict", error.message);
    case "LinxLimitExceededError":
      return failure("limit_exceeded", error.message);
    case "LinxDependencyMissingError": {
      const code = error.category.startsWith("dependency-")
        ? "dependency_missing"
        : "invalid_request";
      return failure(
        code,
        `Skill package ${JSON.stringify(error.id)} failed validation (${error.category}).`,
      );
    }
    default:
      return mapError(error);
  }
};

const mapExpertSkillError = (
  error: Effect.Error<
    ReturnType<ExpertDefinitionService["Service"]["publishSkills" | "previewSkills" | "publishV2"]>
  >,
): LinxExpertSkillFailure => {
  switch (error._tag) {
    case "LinxExpertSkillApprovalError":
      return { ...failure("revision_conflict", error.message), preview: error.preview };
    case "LinxRevisionConflictError":
      return failure(
        "revision_conflict",
        "The Expert changed. Review the current revision and preview again.",
      );
    case "LinxDefinitionArchivedError":
      return failure(
        "revision_conflict",
        "The Expert is archived. Choose an active Expert and preview again.",
      );
    case "LinxSkillInputError":
      return failure(
        error.location === "expert schemaVersion" ? "incompatible" : "invalid_request",
        error.message,
      );
    case "LinxSkillResolutionError": {
      const { reason, path, conflictingPath, limit, rootIndex } = error;
      const code =
        reason === "limit"
          ? "limit_exceeded"
          : reason === "invalid-ref"
            ? "invalid_request"
            : "dependency_missing";
      return {
        ...failure(code, error.message),
        resolution: {
          reason,
          path,
          ...(conflictingPath === undefined ? {} : { conflictingPath }),
          ...(limit === undefined ? {} : { limit }),
          ...(rootIndex === undefined ? {} : { rootIndex }),
        },
      };
    }
    default:
      return mapError(error);
  }
};

const importFailureCode = (failure: LinxWorkspaceImportAttachmentFailure): LinxFailure["code"] => {
  switch (failure) {
    case "attachment_not_found":
    case "attachment_not_pending":
      return "not_found";
    case "attachment_too_large":
    case "unsupported_mime_type":
      return "invalid_request";
    case "workspace_path_outside_root":
    case "resolved_path_outside_root":
      return "forbidden";
    case "file_exists":
      return "revision_conflict";
    default:
      return "launch_failed";
  }
};

const batchExpertRevision = (prefix: string, values: ReadonlyArray<string>): string | undefined => {
  const unique = [...new Set(values)].sort();
  if (unique.length === 0) return undefined;
  if (unique.length === 1) return unique[0];
  return `${prefix}_${NodeCrypto.createHash("sha256")
    .update(canonicalExpertV2Json(unique))
    .digest("hex")}`;
};

// JSON RPC omits absent optional fields, including those inside matrix rows.
function publicStudioValue(value: unknown): any {
  if (Array.isArray(value)) return value.map(publicStudioValue);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([key, v]) => [key, publicStudioValue(v)]),
    );
  return value;
}
type StudioDependencies = Effect.Services<ReturnType<typeof studioCommand>>;
const makeLayer = (studioContext?: Context.Context<StudioDependencies>) =>
  LinxWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const snapshots = yield* ExpertSnapshotService;
      const definitions = yield* ExpertDefinitionService;
      const bindings = yield* ThreadBindingRepository;
      const resources = yield* LinxResourceStore;
      const skills = yield* SkillPackageService;
      const suites = yield* SuiteService;
      const suitesV2 = yield* Effect.serviceOption(SuiteV2Service);
      const providers = yield* Effect.serviceOption(ProviderInstanceRegistry);
      const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
      const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
      const execution = yield* Effect.serviceOption(SuiteV2ExecutionPolicy);
      const suiteContexts = yield* Effect.serviceOption(SuiteContextService);
      const suiteMembers = yield* Effect.serviceOption(SuiteMemberService);
      const suiteWorktrees = yield* Effect.serviceOption(SuiteWorktreeManager);
      const suiteSessionAdmission = yield* Effect.serviceOption(SuiteSessionAdmission);
      const admittedSession = Option.match(suiteSessionAdmission, {
        onNone: () => noSuiteSessionAdmission,
        onSome: (admission) => admission.snapshot,
      });
      const admitsSuiteScope = (scope: SuiteSessionScope) =>
        admitsSuiteSessionScope(admittedSession, scope);
      const suiteUnavailable = failure("incompatible", "The Suite v2 service is unavailable.");
      const suiteDisabled = failure("unsupported", "Suite execution is disabled on this server.");
      const suiteNotAdmitted = failure(
        "unsupported",
        "Suite sessions are not admitted for this scope on this server.",
      );
      const legacySuiteExecutionEnabled = yield* suiteLaunchEnabled;
      const runAudits = yield* Effect.serviceOption(LinxRunAuditService);
      const auditUnavailable = failure(
        "incompatible",
        "The Linx run audit service is unavailable.",
      );
      const suiteActor = Effect.map(ExpertRpcActor, (actor) =>
        actor === undefined
          ? undefined
          : {
              ...actor,
              canReadProjectFiles: actor.canReadProjectFiles === true,
            },
      );
      const suiteLaunches = yield* SuiteLaunchService;
      const connections = yield* McpConnectionService;
      const platform = yield* HostProcess.Platform;
      const mapConnectionError = (error: { readonly _tag: string }) =>
        error._tag !== "LinxSecretStoreError"
          ? mapError(error)
          : failure(
              "unsupported",
              platform === "linux"
                ? "Linux Secret Service is unavailable. Start a D-Bus user session and unlock the keyring for the server account, then retry."
                : platform === "win32"
                  ? "Windows Credential Manager is unavailable. Check access for the server account and retry."
                  : platform === "darwin"
                    ? "macOS Keychain is unavailable. Unlock the server account's login keychain and retry."
                    : "This server does not support system credential storage.",
            );
      const launches = yield* LinxLaunchService;
      const assetImports = yield* WorkspaceAssetImport;

      const expertExecution = Effect.fnUntraced(function* (
        threadId: string,
        binding: LinxThreadBinding,
      ) {
        if (Option.isNone(projections)) return undefined;
        const projection = yield* projections.value
          .getThreadProjection(ThreadId.make(threadId))
          .pipe(Effect.option);
        if (Option.isNone(projection)) return undefined;
        const decision = yield* resolveExpertNativeExecution({
          binding,
          policy: {
            runtimeMode: projection.value.thread.runtimeMode,
            interactionMode: projection.value.thread.interactionMode,
            cwd: projection.value.thread.worktreePath,
          },
        });
        return {
          mode: decision.mode,
          requestedRuntimeMode: projection.value.thread.runtimeMode,
          effectiveRuntimeMode:
            decision.mode === "native" ? projection.value.thread.runtimeMode : "approval-required",
          ...(decision.mode === "toolkit" ? { reason: decision.reason } : {}),
        } as const;
      });

      const readFrozenSkills = Effect.fnUntraced(function* (assemblyHash: string) {
        const refs = yield* mapped(skills.frozenNodes(assemblyHash));
        const catalog = yield* Effect.forEach(refs, (ref) => mapped(skills.getByRef(ref)));
        return {
          frozenSkills: catalog.flatMap((entry) =>
            entry === null
              ? []
              : [
                  {
                    packageId: entry.ref.packageId,
                    name: entry.name,
                    ...(entry.category !== undefined ? { category: entry.category } : {}),
                    ...(entry.description !== undefined ? { description: entry.description } : {}),
                  },
                ],
          ),
        };
      });

      const studio = Effect.fn("LinxRpc.studio")(function* (
        method: string,
        input: Record<string, unknown>,
        write: boolean,
      ) {
        const actor = yield* ExpertRpcActor;
        if (
          !studioContext ||
          !actor ||
          actor.environmentId !== input.environmentId ||
          (write && !actor.canManageExperts)
        )
          return yield* Effect.fail(failure("invalid_request", "Studio access denied"));
        return yield* studioCommand(method, input, actor, write).pipe(
          Effect.provide(studioContext),
          Effect.map((result: unknown) => publicStudioValue(result)),
          Effect.mapError((error) => failure("invalid_request", studioError(error))),
        );
      });
      return LinxWsRpcGroup.of({
        [WS_METHODS.linxExpertsCreateSnapshot]: Effect.fn("LinxRpc.createSnapshot")(
          function* (input) {
            for (const reference of input.references) {
              const filename = reference.relativePath.split("/").at(-1);
              const invalid = failure(
                "invalid_request",
                "An expert resource is missing or its hash does not match.",
              );
              if (filename?.split(".", 1)[0] !== reference.sha256)
                return yield* Effect.fail(invalid);
              yield* resources.read(reference.relativePath).pipe(Effect.mapError(() => invalid));
            }
            for (const skill of input.skillSelection) {
              const installed = yield* mapped(skills.get(skill.packageId, skill.revision));
              if (installed?.revisions[0]?.schemaVersion === 2) {
                return yield* Effect.fail(
                  failure("invalid_request", "Skill v2 requires an approved v2 assembly."),
                );
              }
            }
            return yield* snapshots.create(input).pipe(
              Effect.mapError((error) => {
                switch (error._tag) {
                  case "LinxSnapshotConflictError":
                    return failure(
                      "idempotency_conflict",
                      "This expert revision already has different content.",
                    );
                  case "LinxSnapshotIntegrityError":
                    return failure(
                      "snapshot_integrity",
                      "The expert snapshot failed its integrity check.",
                    );
                  case "LinxSkillInputError":
                    return failure("incompatible", error.message);
                  default:
                    return failure("launch_failed", "The expert snapshot could not be created.");
                }
              }),
            );
          },
        ),
        [WS_METHODS.linxExpertsList]: ({ includeV2 }) =>
          snapshots
            .listLatest(includeV2)
            .pipe(
              Effect.mapError((error) =>
                error._tag === "LinxSnapshotIntegrityError"
                  ? failure("snapshot_integrity", "An expert snapshot failed its integrity check.")
                  : failure("launch_failed", "The expert list could not be read."),
              ),
            ),
        [WS_METHODS.linxExpertsListDefinitions]: () => mapped(definitions.list()),
        [WS_METHODS.linxExpertsGetDefinition]: ({ expertId }) => mapped(definitions.get(expertId)),
        [WS_METHODS.linxExpertsSave]: (input) => mapped(definitions.save(input)),
        [WS_METHODS.linxExpertsPreviewSkills]: (input) =>
          definitions.previewSkills(input).pipe(Effect.mapError(mapExpertSkillError)),
        [WS_METHODS.linxExpertsPublishSkills]: (input) =>
          definitions.publishSkills(input).pipe(Effect.mapError(mapExpertSkillError)),
        [WS_METHODS.linxExpertsPublishV2]: Effect.fn("LinxRpc.publishExpertV2")(function* (input) {
          const actor = yield* ExpertRpcActor;
          return yield* definitions
            .publishV2(input, actor)
            .pipe(Effect.mapError(mapExpertSkillError));
        }),
        [WS_METHODS.linxExpertsUpdateMetadata]: Effect.fn("LinxRpc.updateExpertMetadata")(
          function* (input) {
            const actor = yield* ExpertRpcActor;
            return yield* definitions.updateMetadata(input, actor).pipe(Effect.mapError(mapError));
          },
        ),
        [WS_METHODS.linxExpertsGetV2]: ({ expertId }) => mapped(definitions.getV2(expertId)),
        [WS_METHODS.linxExpertsGetRevisionV2]: ({ expertId, revision }) =>
          mapped(definitions.getRevisionV2(expertId, revision)),
        [WS_METHODS.linxExpertsArchiveV2]: Effect.fn("LinxRpc.archiveExpertV2")(function* ({
          expertId,
          expectedRevision,
          ...transition
        }) {
          const actor = yield* ExpertRpcActor;
          return yield* definitions
            .archiveV2(expertId, expectedRevision, actor, transition)
            .pipe(Effect.mapError(mapExpertSkillError));
        }),
        [WS_METHODS.linxExpertsPreviewRoleImport]: Effect.fn("LinxRpc.previewRoleImport")(
          function* (input) {
            const previous =
              input.expertId === undefined
                ? null
                : yield* mapped(definitions.getV2(input.expertId));
            if (input.expertId !== undefined && previous === null) {
              return yield* Effect.fail(
                failure("not_found", "The Expert v2 configuration does not exist."),
              );
            }
            return yield* Effect.try({
              try: () => previewExpertRoleImport(input, previous?.configuration),
              catch: (error) =>
                failure(
                  "invalid_request",
                  isSkillInputError(error) ? error.message : "Invalid role source.",
                ),
            });
          },
        ),
        [WS_METHODS.linxExpertsPinReference]: (input) =>
          mapped(pinExpertReference(resources, input)),
        [WS_METHODS.linxExpertsArchive]: ({ expertId, expectedRevision }) =>
          mapped(definitions.archive(expertId, expectedRevision)),
        [WS_METHODS.linxAvatarsUpload]: Effect.fn("LinxRpc.uploadAvatar")(function* ({ base64 }) {
          const bytes = new Uint8Array(Buffer.from(base64, "base64"));
          if (bytes.byteLength > LINX_AVATAR_MAX_BYTES) {
            return yield* Effect.fail(
              failure("limit_exceeded", "The avatar image is larger than 512 KiB."),
            );
          }
          const format = sniffAvatarImage(bytes);
          if (format === null) {
            return yield* Effect.fail(
              failure("invalid_request", "The avatar is not a PNG, JPEG, or WebP image."),
            );
          }
          const stored = yield* resources
            .put({ kind: "avatars", bytes, extension: format.extension })
            .pipe(
              Effect.mapError(() => failure("launch_failed", "The avatar could not be stored.")),
            );
          return {
            assetPath: stored.relativePath,
            sha256: stored.sha256,
            mimeType: format.mimeType,
            bytes: bytes.byteLength,
          };
        }),
        [WS_METHODS.linxSkillsPreview]: ({ path }) =>
          skills.previewDirectory(path).pipe(Effect.mapError(mapSkillRegistrationError)),
        [WS_METHODS.linxSkillsImport]: ({ path, expectedContentHash }) =>
          skills
            .importDirectory(path, expectedContentHash)
            .pipe(Effect.mapError(mapSkillRegistrationError)),
        [WS_METHODS.linxSkillsExportBundle]: ({ packageId, revision }) =>
          skills.exportBundle(packageId, revision).pipe(Effect.mapError(mapSkillRegistrationError)),
        [WS_METHODS.linxSkillsPreviewBundle]: ({ base64 }) =>
          skills.previewBundle(base64).pipe(Effect.mapError(mapSkillRegistrationError)),
        [WS_METHODS.linxSkillsImportBundle]: ({ base64 }) =>
          skills.importBundle(base64).pipe(Effect.mapError(mapSkillRegistrationError)),
        [WS_METHODS.linxWorkspaceImportAttachment]: (input) =>
          assetImports
            .importAttachment(input)
            .pipe(
              Effect.mapError((error) => failure(importFailureCode(error.failure), error.message)),
            ),
        [WS_METHODS.linxSkillsDiscoverLocal]: (input) =>
          studio("linx.skills.discoverLocal", input, false),
        [WS_METHODS.linxSkillsImportBatch]: (input) =>
          studio("linx.skills.importBatch", input, true),
        [WS_METHODS.linxSkillsSyncMatrix]: (input) =>
          studio("linx.skills.syncMatrix", input, false),
        [WS_METHODS.linxSkillsGetDetail]: (input) => studio("linx.skills.getDetail", input, false),
        [WS_METHODS.linxSkillsCreate]: (input) => studio("linx.skills.create", input, true),
        [WS_METHODS.linxSkillsUpdate]: (input) => studio("linx.skills.update", input, true),
        [WS_METHODS.linxSkillsArchiveActive]: (input) =>
          studio("linx.skills.archiveActive", input, true),
        [WS_METHODS.linxSkillsGroupsList]: (input) =>
          studio("linx.skills.groups.list", input, false),
        [WS_METHODS.linxSkillsGroupsCreate]: (input) =>
          studio("linx.skills.groups.create", input, true),
        [WS_METHODS.linxSkillsGroupsUpdate]: (input) =>
          studio("linx.skills.groups.update", input, true),
        [WS_METHODS.linxSkillsGroupsDelete]: (input) =>
          studio("linx.skills.groups.delete", input, true),
        [WS_METHODS.linxSkillsAssignGroup]: (input) =>
          studio("linx.skills.assignGroup", input, true),
        [WS_METHODS.linxSkillsToggleSync]: (input) => studio("linx.skills.toggleSync", input, true),
        [WS_METHODS.linxSkillsBatchToggleSync]: (input) =>
          studio("linx.skills.batchToggleSync", input, true),
        [WS_METHODS.linxSkillsResync]: (input) => studio("linx.skills.resync", input, true),
        [WS_METHODS.linxSkillsRemoteSourcesList]: (input) =>
          studio("linx.skills.remoteSources.list", input, false),
        [WS_METHODS.linxSkillsRemoteSourcesSave]: (input) =>
          studio("linx.skills.remoteSources.save", input, true),
        [WS_METHODS.linxSkillsRemoteSourcesDelete]: (input) =>
          studio("linx.skills.remoteSources.delete", input, true),
        [WS_METHODS.linxSkillsRemoteSearch]: (input) =>
          studio("linx.skills.remoteSearch", input, false),
        [WS_METHODS.linxSkillsRemotePreview]: (input) =>
          studio("linx.skills.remotePreview", input, false),
        [WS_METHODS.linxSkillsRemoteInstall]: (input) =>
          studio("linx.skills.remoteInstall", input, true),
        [WS_METHODS.linxSkillsCheckUpdates]: (input) =>
          studio("linx.skills.checkUpdates", input, true),
        [WS_METHODS.linxSkillsApplyUpdate]: (input) =>
          studio("linx.skills.applyUpdate", input, true),
        [WS_METHODS.linxConnectionsVerify]: (input) =>
          studio("linx.connections.verify", input, true),
        [WS_METHODS.linxConnectionsImportBatch]: (input) =>
          studio("linx.connections.importBatch", input, true),
        [WS_METHODS.linxMcpDiscoverLocal]: (input) =>
          studio("linx.mcp.discoverLocal", input, false),
        [WS_METHODS.linxMcpImportDiscovered]: (input) =>
          studio("linx.mcp.importDiscovered", input, true),
        [WS_METHODS.linxMcpParsePaste]: (input) => studio("linx.mcp.parsePaste", input, false),
        [WS_METHODS.linxMcpSyncMatrix]: (input) => studio("linx.mcp.syncMatrix", input, false),
        [WS_METHODS.linxMcpToggleSync]: (input) => studio("linx.mcp.toggleSync", input, true),
        [WS_METHODS.linxMcpBatchToggleSync]: (input) =>
          studio("linx.mcp.batchToggleSync", input, true),
        [WS_METHODS.linxMcpResync]: (input) => studio("linx.mcp.resync", input, true),
        [WS_METHODS.linxMcpPreviewWriteback]: (input) =>
          studio("linx.mcp.previewWriteback", input, false),
        [WS_METHODS.linxSyncTargetsList]: (input) => studio("linx.sync.targets.list", input, false),
        [WS_METHODS.linxSyncTargetsConfirm]: (input) =>
          studio("linx.sync.targets.confirm", input, true),
        [WS_METHODS.linxSyncGetConflictDiff]: (input) =>
          studio("linx.sync.getConflictDiff", input, false),
        [WS_METHODS.linxSyncBackupsList]: (input) => studio("linx.sync.backups.list", input, false),
        [WS_METHODS.linxSyncBackupsPreview]: (input) =>
          studio("linx.sync.backups.preview", input, false),
        [WS_METHODS.linxSyncBackupsRestore]: (input) =>
          studio("linx.sync.backups.restore", input, true),
        [WS_METHODS.linxSyncBackupsDeleteBaseline]: (input) =>
          studio("linx.sync.backups.deleteBaseline", input, true),
        [WS_METHODS.linxSkillsList]: () => mapped(skills.list()),
        [WS_METHODS.linxSkillsSearch]: (input) => mapped(skills.search(input)),
        [WS_METHODS.linxSkillsGetByRef]: (ref) => mapped(skills.getByRef(ref)),
        [WS_METHODS.linxSkillsGet]: ({ packageId, revision }) =>
          mapped(skills.get(packageId, revision)),
        [WS_METHODS.linxSkillsArchive]: ({ packageId, expectedRevision, schemaVersion }) =>
          skills
            .archive(packageId, expectedRevision, schemaVersion)
            .pipe(Effect.mapError(mapSkillRegistrationError)),
        [WS_METHODS.linxSuitesList]: () => mapped(suites.list()),
        [WS_METHODS.linxSuitesGet]: ({ suiteId }) => mapped(suites.get(suiteId)),
        [WS_METHODS.linxSuitesSave]: (input) => mapped(suites.save(input)),
        [WS_METHODS.linxSuitesPreviewSuiteManuals]: Effect.fn("LinxRpc.previewSuiteManuals")(
          function* (input) {
            if (Option.isNone(suitesV2)) return yield* Effect.fail(suiteUnavailable);
            return yield* suitesV2.value
              .previewSuiteManuals(
                input,
                yield* ExpertRpcActor,
                Option.getOrUndefined(providers)?.getInstance,
              )
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "LinxSuitePolicyError"
                    ? failure("invalid_request", error.message)
                    : mapError(error),
                ),
              );
          },
        ),
        [WS_METHODS.linxSuitesPublishSuiteManuals]: Effect.fn("LinxRpc.publishSuiteManuals")(
          function* (input) {
            if (Option.isNone(suitesV2)) return yield* Effect.fail(suiteUnavailable);
            return yield* suitesV2.value
              .publishSuiteManuals(
                input,
                yield* ExpertRpcActor,
                Option.getOrUndefined(providers)?.getInstance,
              )
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "LinxSuitePolicyError"
                    ? failure("invalid_request", error.message)
                    : mapError(error),
                ),
              );
          },
        ),
        [WS_METHODS.linxSuitesPublishV2]: Effect.fn("LinxRpc.publishSuiteV2")(function* (input) {
          if (Option.isNone(suitesV2)) return yield* Effect.fail(suiteUnavailable);
          return yield* suitesV2.value
            .publish(input, yield* ExpertRpcActor, Option.getOrUndefined(providers)?.getInstance)
            .pipe(
              Effect.mapError((error) =>
                error._tag === "LinxSuitePolicyError"
                  ? failure("invalid_request", error.message)
                  : mapError(error),
              ),
            );
        }),
        [WS_METHODS.linxSuitesArchiveV2]: Effect.fn("LinxRpc.archiveSuiteV2")(function* ({
          suiteId,
          expectedRevision,
          ...transition
        }) {
          if (Option.isNone(suitesV2)) return yield* Effect.fail(suiteUnavailable);
          return yield* mapped(
            suitesV2.value.archive(suiteId, expectedRevision, yield* ExpertRpcActor, transition),
          );
        }),
        [WS_METHODS.linxSuitesListV2]: ({ summaryOnly, affectedExpertId }) => {
          if (Option.isNone(suitesV2)) return Effect.fail(suiteUnavailable);
          if (!affectedExpertId) return mapped(suitesV2.value.list());
          if (summaryOnly) return Effect.fail(failure("forbidden", "Management access required."));
          return mapped(suitesV2.value.listActive()).pipe(
            Effect.map((rows) =>
              rows
                .filter(({ configuration: c }) =>
                  [...(c.coordinator === undefined ? [] : [c.coordinator]), ...c.specialists].some(
                    (seat) => seat.enabled && seat.expertId === affectedExpertId,
                  ),
                )
                .map(({ suiteId, configuration, revision }) => ({
                  suiteId,
                  name: configuration.name,
                  currentRevision: revision,
                  archived: false,
                })),
            ),
          );
        },
        [WS_METHODS.linxSuitesGetRevisionV2]: ({ suiteId, revision, summaryOnly }) => {
          if (Option.isNone(suitesV2)) return Effect.fail(suiteUnavailable);
          return mapped(suitesV2.value.getRevision(suiteId, revision)).pipe(
            Effect.map((value) => {
              if (!summaryOnly || !value) return value;
              // No project paths, archived rule payloads or provider presets in reader history.
              const { legacyGates: _legacy, configuration, ...header } = value;
              const publicSeat = <
                T extends
                  | NonNullable<typeof configuration.coordinator>
                  | (typeof configuration.specialists)[number],
              >(
                seat: T,
              ) => {
                const { modelSelection: _model, ...summary } = seat;
                return summary;
              };
              return {
                ...header,
                configuration: {
                  ...configuration,
                  referenceSelectors: [],
                  ...(configuration.coordinator === undefined
                    ? {}
                    : { coordinator: publicSeat(configuration.coordinator) }),
                  specialists: configuration.specialists.map(publicSeat),
                },
              };
            }),
          );
        },
        [WS_METHODS.linxSuitesGetProjectRegistry]: Effect.fn("LinxRpc.getSuiteProjectRegistry")(
          function* ({ projectId }) {
            if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
            return yield* suiteContexts.value.getProjectRegistry(projectId, yield* suiteActor);
          },
        ),
        [WS_METHODS.linxSuitesSetProjectRegistry]: Effect.fn("LinxRpc.setSuiteProjectRegistry")(
          function* (input) {
            if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
            return yield* suiteContexts.value.setProjectRegistry(input, yield* suiteActor);
          },
        ),
        [WS_METHODS.linxExpertPreviewModels]: Effect.fn("LinxRpc.previewModels")(function* ({
          projectId,
          sessionProtocol,
          scope,
          target,
          explicit,
          candidates,
        }) {
          const denied = failure("invalid_request", "This Expert target cannot be verified.");
          const suiteTargetEnabled = sessionProtocol === 1 || legacySuiteExecutionEnabled;
          const requestedScope = scope ?? { kind: "project" as const };
          if (requestedScope.kind === "scratch" && sessionProtocol !== 1)
            return yield* Effect.fail(denied);
          if (Option.isNone(execution) || Option.isNone(providerRegistry))
            return yield* Effect.fail(denied);
          const policy = execution.value;
          const registry = providerRegistry.value;
          const actor = yield* suiteActor;
          let skillCatalogAllowed = actor?.canReadProjectFiles === true;
          let entry: "standalone" | "direct-member-root" | "coordinator-root" = "standalone";
          let snapshotId: string | undefined;
          let seatModel: ModelSelection | undefined;
          let contextModel: ModelSelection | null = null;
          if (target.kind === "thread") {
            const binding = yield* bindings
              .getBinding(target.threadId)
              .pipe(Effect.mapError(() => denied));
            if (!binding || binding.projectId !== projectId) return yield* Effect.fail(denied);
            if (binding.suiteContextId) {
              if (!suiteTargetEnabled || Option.isNone(suiteContexts))
                return yield* Effect.fail(denied);
              const context = yield* suiteContexts.value
                .authorizeOpenMember(binding.suiteContextId, actor)
                .pipe(Effect.mapError(() => denied));
              if (
                sessionProtocol === 1 &&
                !admitsSuiteScope(context.scope.kind === "scratch" ? "scratch" : "project")
              ) {
                return yield* Effect.fail(suiteNotAdmitted);
              }
            }
          } else if (target.kind === "expert") {
            snapshotId = target.snapshotId;
          } else {
            if (!suiteTargetEnabled || Option.isNone(suiteContexts) || Option.isNone(suitesV2))
              return yield* Effect.fail(denied);
            const contexts = suiteContexts.value;
            const service = suitesV2.value;
            const snapshot = yield* Effect.gen(function* () {
              if (target.kind === "existing") {
                const context = yield* contexts.authorizeOpenMember(target.suiteContextId, actor);
                if (context.projectId !== projectId) return yield* Effect.fail(denied);
                if (
                  sessionProtocol === 1 &&
                  !admitsSuiteScope(context.scope.kind === "scratch" ? "scratch" : "project")
                ) {
                  return yield* Effect.fail(suiteNotAdmitted);
                }
                contextModel = context.modelSelection;
                skillCatalogAllowed = skillCatalogAllowed || context.scope.kind === "scratch";
                return context.snapshot;
              }
              if (
                sessionProtocol === 1 &&
                !admitsSuiteScope(requestedScope.kind === "scratch" ? "scratch" : "project")
              ) {
                return yield* Effect.fail(suiteNotAdmitted);
              }
              const catalog = yield* contexts.workspaceCatalog(projectId, actor, requestedScope);
              skillCatalogAllowed = skillCatalogAllowed || requestedScope.kind === "scratch";
              if (
                !catalog.suites.some(
                  (s) =>
                    s.suiteId === target.suiteId &&
                    s.revision === target.revision &&
                    s.seats.some((m) => m.memberKey === target.memberKey),
                )
              )
                return yield* Effect.fail(denied);
              const revision = yield* service.getRevision(target.suiteId, target.revision);
              if (!revision) return yield* Effect.fail(denied);
              return {
                ...revision,
                resolvedSeats: yield* service.resolveSeats(revision.configuration, true),
              };
            }).pipe(Effect.mapError(() => denied));
            const config = snapshot.configuration;
            const seat = [
              ...(config.coordinator === undefined ? [] : [config.coordinator]),
              ...config.specialists,
            ].find((s) => s.memberKey === target.memberKey);
            snapshotId = snapshot.resolvedSeats.find(
              (s) => s.memberKey === target.memberKey,
            )?.snapshotId;
            if (!seat || !snapshotId) return yield* Effect.fail(denied);
            yield* service
              .assertActiveSeat(snapshot.suiteId, seat)
              .pipe(Effect.mapError(() => denied));
            entry = seat.roleType === "coordinator" ? "coordinator-root" : "direct-member-root";
            seatModel = seat.modelSelection;
          }
          let assemblyHash: string | undefined;
          let preferred: ModelSelection | null = null;
          if (snapshotId) {
            const snapshot = yield* snapshots
              .getById(snapshotId)
              .pipe(Effect.mapError(() => denied));
            if (snapshot?.schemaVersion !== 2) return yield* Effect.fail(denied);
            assemblyHash = snapshot.assemblyHash;
            const definition = yield* definitions
              .identity(snapshot.expertId)
              .pipe(Effect.mapError(() => denied));
            if (definition?.preferredModel)
              preferred = yield* decodePreviewModel(definition.preferredModel).pipe(
                Effect.mapError(() => denied),
              );
          }
          const source = explicit
            ? ("explicit" as const)
            : seatModel
              ? ("seat" as const)
              : contextModel
                ? ("context" as const)
                : preferred
                  ? ("expert" as const)
                  : ("none" as const);
          const selected = explicit ?? seatModel ?? contextModel ?? preferred;
          const availabilitySnapshots = yield* registry.getExpertAvailabilitySnapshots([
            ...new Set(candidates.map(({ selection }) => selection.instanceId)),
          ]);
          const results = yield* Effect.forEach(
            candidates,
            ({ selection, revision, snapshotRevision: expectedSnapshotRevision }) =>
              Effect.gen(function* () {
                const snapshot = availabilitySnapshots.get(selection.instanceId);
                if (snapshot === undefined) {
                  return {
                    revision,
                    selection,
                    allowed: false,
                    status: "blocked" as const,
                    reason: "CATALOG_CHANGED" as const,
                    admissionReason: null,
                    freshness: null,
                    options: "deferred" as const,
                  };
                }
                const revisionMatches =
                  revision === snapshot.admissionRevision ||
                  revision === snapshot.catalogRevision ||
                  revision === snapshot.snapshotRevision;
                if (
                  (expectedSnapshotRevision !== undefined &&
                    expectedSnapshotRevision !== snapshot.snapshotRevision) ||
                  (expectedSnapshotRevision === undefined && !revisionMatches)
                ) {
                  return {
                    revision,
                    selection,
                    allowed: false,
                    status: "blocked" as const,
                    reason: "CATALOG_CHANGED" as const,
                    admissionReason: null,
                    snapshotRevision: snapshot.snapshotRevision,
                    admissionRevision: snapshot.admissionRevision,
                    catalogRevision: snapshot.catalogRevision,
                    freshness: null,
                    options: "deferred" as const,
                  };
                }
                const evaluated = yield* Effect.result(
                  target.kind === "thread"
                    ? policy.evaluateSelection(target.threadId, selection, snapshot)
                    : policy.evaluateModel(projectId, selection, entry, snapshot),
                );
                if (evaluated._tag === "Success") {
                  return {
                    revision,
                    selection,
                    allowed: evaluated.success.allowed,
                    status: evaluated.success.status,
                    reason: evaluated.success.reason,
                    admissionReason: evaluated.success.admissionReason,
                    snapshotRevision: evaluated.success.snapshotRevision,
                    admissionRevision: evaluated.success.admissionRevision,
                    catalogRevision: evaluated.success.catalogRevision,
                    freshness: evaluated.success.freshness,
                    options: evaluated.success.options,
                  };
                }
                const refusal = evaluated.failure;
                const reason: ExpertModelAvailabilityReason =
                  refusal.reason ??
                  (target.kind === "thread" ? "BINDING_LOCKED" : "EXPERT_ADMISSION_BLOCKED");
                return {
                  revision,
                  selection,
                  allowed: false,
                  status: "blocked" as const,
                  reason,
                  admissionReason:
                    refusal.admissionReason ??
                    (reason === "EXPERT_ADMISSION_BLOCKED" ? "CHECK_FAILED" : null),
                  snapshotRevision: snapshot.snapshotRevision,
                  admissionRevision: snapshot.admissionRevision,
                  catalogRevision: snapshot.catalogRevision,
                  freshness: refusal.freshness ?? null,
                  options: refusal.options ?? ("deferred" as const),
                };
              }),
            { concurrency: 4 },
          );
          const catalog =
            assemblyHash && skillCatalogAllowed && results.some((r) => r.allowed)
              ? yield* readFrozenSkills(assemblyHash).pipe(Effect.orElseSucceed(() => ({})))
              : {};
          const snapshotRevisions = [...availabilitySnapshots.values()].map(
            (snapshot) => snapshot.snapshotRevision,
          );
          const admissionRevisions = [...availabilitySnapshots.values()].map(
            (snapshot) => snapshot.admissionRevision,
          );
          const catalogRevisions = [...availabilitySnapshots.values()].map(
            (snapshot) => snapshot.catalogRevision,
          );
          const snapshotRevision = batchExpertRevision("batch", snapshotRevisions);
          const admissionRevision = batchExpertRevision("adm", admissionRevisions);
          const catalogRevision = batchExpertRevision("cat", catalogRevisions);
          return {
            source,
            selected,
            results,
            ...(snapshotRevision === undefined ? {} : { snapshotRevision }),
            ...(admissionRevision === undefined ? {} : { admissionRevision }),
            ...(catalogRevision === undefined ? {} : { catalogRevision }),
            ...catalog,
          };
        }),
        [WS_METHODS.linxSuitesWorkspaceCatalog]: Effect.fn("LinxRpc.workspaceCatalog")(function* ({
          projectId,
          scope,
          sessionProtocol,
        }) {
          const nextProtocol = sessionProtocol === 1;
          if (!nextProtocol && !legacySuiteExecutionEnabled) {
            return { enabled: false, suites: [], contexts: [] };
          }
          if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
          const resolvedScope = scope ?? { kind: "project" as const };
          if (resolvedScope.kind === "scratch" && !nextProtocol) {
            return { enabled: false, suites: [], contexts: [] };
          }
          const catalog = yield* suiteContexts.value.workspaceCatalog(
            projectId,
            yield* suiteActor,
            resolvedScope,
          );
          if (
            nextProtocol &&
            !admitsSuiteScope(resolvedScope.kind === "scratch" ? "scratch" : "project")
          ) {
            return { ...catalog, enabled: false, suites: [] };
          }
          return catalog;
        }),
        [WS_METHODS.linxSuitesOpenContext]: Effect.fn("LinxRpc.openSuiteContext")(
          function* (input) {
            if (input.sessionProtocol !== 1 && !legacySuiteExecutionEnabled) {
              return yield* Effect.fail(suiteDisabled);
            }
            if (
              input.sessionProtocol === 1 &&
              !admitsSuiteScope(input.scope.kind === "scratch" ? "scratch" : "project")
            ) {
              return yield* Effect.fail(suiteNotAdmitted);
            }
            if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
            return yield* suiteContexts.value.open(input, yield* suiteActor);
          },
        ),
        [WS_METHODS.linxSuitesCloseContext]: Effect.fn("LinxRpc.closeSuiteContext")(function* ({
          suiteContextId,
        }) {
          if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
          return yield* suiteContexts.value.close(suiteContextId, yield* suiteActor);
        }),
        [WS_METHODS.linxSuitesGetContextState]: Effect.fn("LinxRpc.getSuiteContextState")(
          function* ({ suiteContextId, includePending, parentThreadId, cursor }) {
            if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
            return yield* suiteContexts.value.getState(
              suiteContextId,
              yield* suiteActor,
              includePending,
              parentThreadId,
              cursor,
            );
          },
        ),
        [WS_METHODS.linxSuitesMergeContextToMain]: Effect.fn("LinxRpc.mergeSuiteContextToMain")(
          function* (input) {
            if (Option.isNone(suiteContexts) || Option.isNone(suiteWorktrees)) {
              return yield* Effect.fail(suiteUnavailable);
            }
            const actor = yield* suiteActor;
            if (actor === undefined) {
              return yield* Effect.fail(failure("forbidden", "Authenticated access is required."));
            }
            const context = yield* suiteContexts.value.authorizeOpenMember(
              input.suiteContextId,
              actor,
            );
            if (context.ownerActor !== actor.actor) {
              return yield* Effect.fail(
                failure("forbidden", "Only the Suite Context owner can merge changes to main."),
              );
            }
            if (!actor.canWriteProjectFiles) {
              return yield* Effect.fail(
                failure("forbidden", "Write access is required to merge Suite changes to main."),
              );
            }
            if (context.workspaceRoot === null) {
              return yield* Effect.fail(
                failure("incompatible", "This Suite Context has no mergeable project workspace."),
              );
            }
            return yield* suiteWorktrees.value.mergeContextToMain({
              suiteContextId: input.suiteContextId,
              projectRoot: context.workspaceRoot,
              ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
            });
          },
        ),
        [WS_METHODS.linxSuitesOpenMember]: Effect.fn("LinxRpc.openSuiteMember")(function* (input) {
          if (input.sessionProtocol !== 1 && !legacySuiteExecutionEnabled) {
            return yield* Effect.fail(suiteDisabled);
          }
          if (Option.isNone(suiteMembers)) return yield* Effect.fail(suiteUnavailable);
          if (input.sessionProtocol === 1) {
            if (!admittedSession.projectLaunch && !admittedSession.scratchLaunch) {
              return yield* Effect.fail(suiteNotAdmitted);
            }
            if (Option.isNone(suiteContexts)) return yield* Effect.fail(suiteUnavailable);
            const context = yield* suiteContexts.value
              .read(input.suiteContextId)
              .pipe(Effect.mapError(() => suiteUnavailable));
            if (!admitsSuiteScope(context.scope.kind === "scratch" ? "scratch" : "project")) {
              return yield* Effect.fail(suiteNotAdmitted);
            }
          }
          return yield* suiteMembers.value.open(input, yield* suiteActor);
        }),
        [WS_METHODS.linxSuitesArchive]: ({ suiteId, expectedRevision }) =>
          mapped(suites.archive(suiteId, expectedRevision)),
        [WS_METHODS.linxSuitesLaunch]: Effect.fn("LinxRpc.launchSuite")(function* (input) {
          return yield* suiteLaunches.launch(input, yield* suiteActor);
        }),
        [WS_METHODS.linxSuitesGetBinding]: ({ threadId }) => suiteLaunches.getBinding(threadId),
        [WS_METHODS.linxConnectionsList]: () => mapped(connections.list()),
        [WS_METHODS.linxConnectionsGet]: ({ connectionId }) =>
          mapped(connections.get(connectionId)),
        [WS_METHODS.linxConnectionsTest]: (input) =>
          "environmentId" in input
            ? studio("linx.connections.test", input, true)
            : connections.test(input).pipe(
                Effect.mapError(mapConnectionError),
                Effect.map((result) => ({ tools: result.tools })),
              ),
        [WS_METHODS.linxConnectionsSave]: (input) =>
          "environmentId" in input
            ? studio("linx.connections.save", input, true)
            : connections.save(input).pipe(Effect.mapError(mapConnectionError)),
        [WS_METHODS.linxConnectionsDisable]: (input) =>
          "environmentId" in input
            ? studio("linx.connections.disable", input, true)
            : mapped(connections.disable(input.connectionId, input.expectedRevision)),
        [WS_METHODS.linxThreadsLaunch]: Effect.fn("LinxRpc.launchExpert")(function* (input) {
          return yield* launches.launch(input, yield* ExpertRpcActor);
        }),
        [WS_METHODS.linxThreadsAuditRun]: Effect.fn("LinxRpc.auditRun")(function* (input) {
          if (Option.isNone(runAudits)) return yield* Effect.fail(auditUnavailable);
          return yield* runAudits.value.audit(input, yield* suiteActor);
        }),
        [WS_METHODS.linxThreadsReplayRun]: Effect.fn("LinxRpc.replayRun")(function* (input) {
          if (!legacySuiteExecutionEnabled) return yield* Effect.fail(suiteDisabled);
          if (Option.isNone(runAudits)) return yield* Effect.fail(auditUnavailable);
          return yield* runAudits.value.replay(input, yield* suiteActor);
        }),
        [WS_METHODS.linxThreadsGetBinding]: Effect.fn("LinxRpc.getBinding")(function* ({
          threadId,
          includeFrozenSkills,
        }) {
          const binding = yield* bindings
            .getBinding(threadId)
            .pipe(
              Effect.mapError(() =>
                failure("launch_failed", "The thread binding could not be read."),
              ),
            );
          if (binding === null) return null;
          const snapshot = yield* snapshots
            .getById(binding.snapshotId)
            .pipe(
              Effect.mapError(() =>
                failure("snapshot_integrity", "The bound expert snapshot could not be read."),
              ),
            );
          if (snapshot === null) {
            return yield* Effect.fail(
              failure("snapshot_missing", "The bound expert snapshot does not exist."),
            );
          }
          const execution = yield* expertExecution(threadId, binding).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const actor = yield* suiteActor;
          const frozenSkills = () =>
            includeFrozenSkills === true &&
            actor?.canReadProjectFiles === true &&
            snapshot.assemblyHash !== undefined
              ? readFrozenSkills(snapshot.assemblyHash)
              : Effect.succeed({});
          if (suiteV2ThreadRole(threadId) !== undefined) {
            if (Option.isNone(suiteMembers)) return yield* Effect.fail(suiteUnavailable);
            const suite = yield* suiteMembers.value.getBinding(threadId, actor);
            if (includeFrozenSkills) {
              if (!suite.suiteContextId || Option.isNone(suiteContexts))
                return yield* Effect.fail(suiteUnavailable);
              yield* suiteContexts.value.authorizeOpenMember(suite.suiteContextId, actor);
            }
            return {
              threadId,
              projectId: ProjectId.make(binding.projectId),
              snapshotId: snapshot.snapshotId,
              expertId: snapshot.expertId,
              revision: snapshot.revision,
              contentHash: snapshot.contentHash,
              ...(yield* frozenSkills()),
              expertTitle: suite.memberTitle ?? snapshot.expertId,
              suite,
              ...(execution === undefined ? {} : { execution }),
              createdAt: binding.createdAt,
            };
          }
          const suite =
            binding.suiteSnapshotId === null
              ? null
              : yield* mapped(suites.getSnapshot(binding.suiteSnapshotId));
          const member =
            binding.memberKey === null
              ? undefined
              : suite?.content.members.find(
                  (candidate) => candidate.memberKey === binding.memberKey,
                );
          if (
            binding.suiteSnapshotId !== null &&
            (suite === null ||
              (binding.memberKey !== null && member?.snapshotId !== binding.snapshotId) ||
              (binding.memberKey === null && suite.content.lead.snapshotId !== binding.snapshotId))
          ) {
            return yield* Effect.fail(
              failure("snapshot_integrity", "The bound suite could not be verified."),
            );
          }
          // Names and icons are current definition metadata, so a rename or new avatar shows
          // immediately; the frozen snapshot still decides what the expert may do. Read the
          // definition row only, so a damaged current revision cannot hide an older binding.
          const identity = yield* mapped(definitions.identity(snapshot.expertId));
          const expertTitle = member?.title ?? identity?.title ?? snapshot.expertId;
          const suiteIcon =
            suite === null ? null : yield* mapped(suites.getIcon(suite.content.suiteId));
          return {
            threadId,
            projectId: ProjectId.make(binding.projectId),
            snapshotId: snapshot.snapshotId,
            expertId: snapshot.expertId,
            revision: snapshot.revision,
            contentHash: snapshot.contentHash,
            ...(yield* frozenSkills()),
            expertTitle,
            expertIcon: identity?.icon ?? null,
            ...(suite === null
              ? {}
              : {
                  suite: {
                    suiteId: suite.content.suiteId,
                    name: suite.content.name ?? suite.content.suiteId,
                    revision: suite.content.suiteRevision,
                    role: binding.memberKey === null ? ("lead" as const) : ("member" as const),
                    ...(member === undefined ? {} : { memberTitle: member.title }),
                    icon: suiteIcon,
                  },
                }),
            ...(execution === undefined ? {} : { execution }),
            createdAt: binding.createdAt,
          };
        }),
      });
    }),
  );

export const layer = makeLayer();
export const studioLayer = Layer.unwrap(
  Effect.map(Effect.context<StudioDependencies>(), makeLayer),
);
