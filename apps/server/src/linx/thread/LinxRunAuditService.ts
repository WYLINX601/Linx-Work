import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  ModelSelection,
  type LinxAuditRunInput,
  type LinxFailure,
  type LinxResolvedTaskPermission,
  type LinxReplayRunResult,
  type LinxRunAudit,
  type LinxSuiteV2Configuration,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import {
  suiteReplayAttachmentsValid,
  suiteReplayAttachmentsDigest,
  suiteReplayProviderText,
  suiteReplayTextHash,
  verifySuiteReplayBranch,
} from "../suite/SuiteReplayInput.ts";
import { linxMessageInputDigest } from "./LinxInputDigest.ts";
import { validateLinxInput } from "./LinxInputPolicy.ts";
import { ServerConfig } from "../../config.ts";
import { toSafeThreadAttachmentSegment } from "../../attachmentStore.ts";
import { deriveSuiteArtifactEvidence } from "../suite/SuiteArtifactEvidenceAudit.ts";
import { isMalformedStoredTaskPermission } from "../suite/SuiteTaskPermission.ts";
import { SuiteV2LaunchAuthority } from "../suite/SuiteV2LaunchAuthority.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SuiteContextService, type SuiteContextActor } from "../suite/SuiteContextService.ts";
import { SuiteMemberService } from "../suite/SuiteMemberService.ts";
import {
  isSuiteIsolatedReplay,
  suiteV2MemberPrefix,
  suiteV2ThreadRole,
} from "../suite/SuiteV2ExecutionPolicy.ts";
import { isStandaloneExpertThread } from "./StandaloneExpertPolicy.ts";
import {
  ThreadBindingRepository,
  workflowBindingRef,
  type LinxThreadBinding,
} from "./ThreadBindingRepository.ts";

export function auditWorkflow(
  binding: Pick<LinxThreadBinding, "workflowId" | "workflowSkillRefJson" | "workflowAssemblyHash">,
  slotId: string | undefined,
  receipt: { workflow_id: string | null; workflow_assembly_hash: string | null } | undefined,
  workflows: readonly (import("@t3tools/contracts").LinxSkillRef & {
    workflowId: string;
    assemblyHash: string;
  })[],
) {
  const { workflowId, workflowAssemblyHash, workflowSkillRefJson } = binding;
  if (
    workflowId === null &&
    workflowAssemblyHash === null &&
    workflowSkillRefJson === null &&
    slotId == null &&
    receipt?.workflow_id == null &&
    receipt?.workflow_assembly_hash == null
  )
    return {};
  const matches = workflows.filter((entry) => entry.workflowId === workflowId);
  const frozen = matches[0];
  const workflowSkillRef = workflowBindingRef(workflowSkillRefJson);
  if (
    !workflowId ||
    !workflowAssemblyHash ||
    slotId !== workflowId ||
    receipt?.workflow_id !== workflowId ||
    receipt.workflow_assembly_hash !== workflowAssemblyHash ||
    matches.length !== 1 ||
    !frozen ||
    frozen.assemblyHash !== workflowAssemblyHash ||
    !workflowSkillRef ||
    frozen.packageId !== workflowSkillRef.packageId ||
    frozen.revision !== workflowSkillRef.revision ||
    frozen.contentHash !== workflowSkillRef.contentHash
  )
    return null;
  return { workflowId, workflowAssemblyHash, workflowSkillRef };
}

const unavailable: LinxFailure = {
  code: "not_found",
  message: "This historical run is unavailable.",
};
const encodeReplayKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

export const taskPermissionAllowsReplay = (
  permission: LinxResolvedTaskPermission | null | undefined,
) =>
  permission == null ||
  (permission.chat !== false &&
    !permission.projectWrite &&
    !permission.scratchWrite &&
    permission.delegate !== true &&
    permission.worktree !== true &&
    permission.nativeTools.length === 0 &&
    permission.mcpTools.length === 0);

export const suitePolicyAllowsReplay = (policy: LinxSuiteV2Configuration["policy"] | undefined) =>
  policy === undefined ||
  ((policy.sandbox ?? "read-only") === "read-only" &&
    (policy.workspaceIsolation ?? "shared") === "shared");

export class LinxRunAuditService extends Context.Service<
  LinxRunAuditService,
  {
    readonly audit: (
      input: LinxAuditRunInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxRunAudit, LinxFailure>;
    readonly replay: (
      input: LinxAuditRunInput & { readonly clientRequestId?: string | undefined },
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxReplayRunResult, LinxFailure>;
  }
>()("t3/linx/thread/LinxRunAuditService") {}

export const layer = Layer.effect(
  LinxRunAuditService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const serverConfig = yield* Effect.serviceOption(ServerConfig);
    const environment = yield* ServerEnvironmentIdentity;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const native = yield* ProjectionStoreV2;
    const projects = yield* ProjectStoreV2;
    const members = yield* SuiteMemberService;
    const bindings = yield* ThreadBindingRepository;
    const experts = yield* ExpertSnapshotService;
    const contexts = yield* SuiteContextService;
    const launches = yield* ThreadLaunchService;
    const threads = yield* ThreadManagementService;

    const inspect = Effect.fn("LinxRunAudit.audit")(function* (
      { threadId, runId }: LinxAuditRunInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined || actor.environmentId !== (yield* environment.getEnvironmentId)) {
        return yield* Effect.fail(unavailable);
      }
      const suite =
        suiteV2ThreadRole(threadId) !== undefined
          ? yield* members.getBinding(threadId, actor)
          : null;
      if (
        suite === null &&
        (!isStandaloneExpertThread(threadId) ||
          actor.canManageSuiteProjectAccess !== true ||
          !actor.canReadProjectFiles)
      ) {
        return yield* Effect.fail(unavailable);
      }
      const binding = yield* bindings.getBinding(threadId).pipe(Effect.mapError(() => unavailable));
      if (binding === null) return yield* Effect.fail(unavailable);
      if (isMalformedStoredTaskPermission(binding.taskPermissionJson)) {
        return yield* Effect.fail(unavailable);
      }
      const [thread, run] = yield* Effect.all([
        native.getThreadShell(threadId),
        native.getRun(threadId, runId),
      ]).pipe(Effect.mapError(() => unavailable));
      if (
        thread === null ||
        thread.deletedAt !== null ||
        thread.projectId !== binding.projectId ||
        run == null ||
        run.threadId !== threadId
      ) {
        return yield* Effect.fail(unavailable);
      }

      const frozen = yield* experts.getById(binding.snapshotId).pipe(Effect.option);
      const contextId = suite?.suiteContextId;
      const memberKey = suite?.memberKey;
      if (suite !== null && (contextId === undefined || memberKey === undefined)) {
        return yield* Effect.fail(unavailable);
      }
      const context =
        contextId === undefined ? null : yield* contexts.authorizeHistory(contextId, actor);
      const [receipt] =
        suite === null
          ? yield* sql<{
              thread_id: string;
              model_selection_json: string;
              driver_kind: string | null;
              provider_version: null;
              continuation_of_run_id: string | null;
            }>`
            SELECT assembly.t3_thread_id AS thread_id, identity.model_selection_json,
              engine.driver_kind, NULL AS provider_version, assembly.continuation_of_run_id
            FROM expert_run_identities AS identity
            JOIN run_skill_assemblies AS assembly ON assembly.t3_run_id = identity.run_id
            LEFT JOIN standalone_expert_engines AS engine ON engine.thread_id=assembly.t3_thread_id
            WHERE identity.environment_id = ${actor.environmentId} AND identity.run_id = ${runId}
          `.pipe(Effect.mapError(() => unavailable))
          : yield* sql<{
              thread_id: string;
              model_selection_json: string;
              driver_kind: string | null;
              workflow_id: string | null;
              workflow_assembly_hash: string | null;
              provider_version: string;
              continuation_of_run_id: string | null;
            }>`
            SELECT thread_id, workflow_id, workflow_assembly_hash, model_selection_json, driver_kind, provider_version, continuation_of_run_id
            FROM suite_v2_run_receipts WHERE environment_id = ${actor.environmentId} AND run_id = ${runId}
          `.pipe(Effect.mapError(() => unavailable));
      const continuationOfRunId = run.restartContinuationOfRunId ?? null;
      const modelSelection =
        receipt === undefined ? null : Option.getOrNull(decodeModel(receipt.model_selection_json));
      const workflow = auditWorkflow(
        binding,
        suite?.workflowId,
        receipt && "workflow_id" in receipt ? receipt : undefined,
        context?.snapshot.resolvedWorkflows ?? [],
      );
      const receiptConflict =
        workflow === null ||
        (suite != null &&
          (binding.suiteSnapshotId !== context?.suiteSnapshotId ||
            binding.suiteContextId !== contextId ||
            binding.memberKey !== memberKey ||
            (suite.lockedProviderInstanceId != null &&
              modelSelection !== null &&
              suite.lockedProviderInstanceId !== modelSelection.instanceId) ||
            (suite.lockedDriver != null &&
              receipt?.driver_kind != null &&
              suite.lockedDriver !== receipt.driver_kind))) ||
        (receipt !== undefined &&
          (receipt.thread_id !== threadId ||
            modelSelection === null ||
            !modelSelectionsEqual(modelSelection, run.modelSelection) ||
            (receipt.continuation_of_run_id !== null &&
              receipt.continuation_of_run_id !== continuationOfRunId)));
      const [{ attempts, turnItems, providerThreads }, message] = yield* Effect.all([
        native.getThreadRecords(threadId, ["attempts", "turnItems", "providerThreads"], {
          runIds: [runId],
          turnItemRunIds: [runId],
        }),
        native.getRunMessage(threadId, runId),
      ]).pipe(Effect.mapError(() => unavailable));
      const attemptIds = attempts
        .filter((attempt) => attempt.runId === runId)
        .map((attempt) => attempt.id);
      const nativeTurns =
        attemptIds.length === 0
          ? []
          : (yield* native
              .getThreadRecords(threadId, ["providerTurns"], { providerTurnAttemptIds: attemptIds })
              .pipe(Effect.mapError(() => unavailable))).providerTurns;
      const instances = new Map(providerThreads.map((provider) => [provider.id, provider]));
      const turns = nativeTurns.flatMap((turn) => {
        const provider = instances.get(turn.providerThreadId);
        return provider === undefined || turn.model === undefined
          ? []
          : [
              {
                turnId: turn.id,
                instanceId: provider.providerInstanceId,
                driver: provider.driver,
                model: turn.model,
                status: turn.status,
              },
            ];
      });
      const identityConflict =
        receiptConflict ||
        nativeTurns.some((turn) => {
          const provider = instances.get(turn.providerThreadId);
          return (
            provider !== undefined &&
            ((receipt?.driver_kind != null && provider.driver !== receipt.driver_kind) ||
              (modelSelection !== null &&
                provider.providerInstanceId !== modelSelection.instanceId))
          );
        });
      const references =
        context === null || memberKey === undefined || identityConflict
          ? { references: [], withheld: false }
          : yield* contexts.auditRunReferences(context, memberKey, actor, { threadId, runId });
      const snapshot = Option.getOrNull(frozen);
      const nativeTurnIds = new Set<string>(nativeTurns.map(({ id }) => id));
      const evidence =
        suite === null || identityConflict || references.withheld
          ? []
          : yield* sql<{
              provider_turn_id: string;
              invocations: number;
              last_ordinal: number;
              native_session_id: string;
              cutoff_entry_id: string | null;
              ancestor_entry_ids_json: string;
              single_branch_sha256: string | null;
              single_user_text_sha256: string | null;
              message_attachments_sha256: string | null;
              conflicted: number;
            }>`
            SELECT provider_turn_id, COUNT(*) AS invocations, MAX(invocation_ordinal) AS last_ordinal,
              MAX(native_session_id) AS native_session_id, MAX(cutoff_entry_id) AS cutoff_entry_id, MAX(ancestor_entry_ids_json) AS ancestor_entry_ids_json, MAX(single_branch_sha256) AS single_branch_sha256, MAX(conflicted) AS conflicted, MAX(single_user_text_sha256) AS single_user_text_sha256, MAX(message_attachments_sha256) AS message_attachments_sha256
            FROM suite_provider_input_evidence
            WHERE environment_id = ${actor.environmentId} AND run_id = ${runId}
            GROUP BY provider_turn_id
          `.pipe(Effect.mapError(() => unavailable));
      const matchedEvidence = evidence.filter(({ provider_turn_id }) =>
        nativeTurnIds.has(provider_turn_id),
      );
      const turnRef = nativeTurns[0]?.nativeThreadRef;
      const sourcePath =
        turnRef?.driver === "pi" && turnRef.strength === "strong" ? turnRef.nativeId : null;
      const row = matchedEvidence[0];
      const verification =
        sourcePath !== null &&
        row?.single_branch_sha256 != null &&
        row.cutoff_entry_id !== null &&
        matchedEvidence.length === 1 &&
        row.invocations === 1
          ? yield* verifySuiteReplayBranch(sourcePath, row)
          : "missing";
      const inputConflict =
        verification === "conflict" ||
        matchedEvidence.length !== evidence.length ||
        matchedEvidence.some(({ conflicted }) => conflicted === 1);
      const replaySource = isSuiteIsolatedReplay(threadId)
        ? (yield* sql<{ source_thread_id: string; source_run_id: string }>`
        SELECT source_thread_id, source_run_id FROM suite_isolated_replays
        WHERE environment_id = ${actor.environmentId} AND actor = ${actor.actor} AND thread_id = ${threadId}
      `.pipe(Effect.mapError(() => unavailable)))[0]
        : undefined;
      const seal = matchedEvidence[0]?.single_user_text_sha256;
      const sealedAttachmentsSha = matchedEvidence[0]?.message_attachments_sha256 ?? null;
      const attachmentsDir = Option.isSome(serverConfig) ? serverConfig.value.attachmentsDir : "";
      const messageInputDigest = message === undefined ? null : linxMessageInputDigest(message);
      const attachmentSegments = new Set<string>();
      const attachmentSegment = toSafeThreadAttachmentSegment(threadId);
      if (attachmentSegment !== null) attachmentSegments.add(attachmentSegment);
      if (replaySource !== undefined) {
        const sourceSegment = toSafeThreadAttachmentSegment(replaySource.source_thread_id);
        if (sourceSegment !== null) attachmentSegments.add(sourceSegment);
      }
      const attachmentsPresent =
        message === undefined
          ? false
          : message.attachments.length === 0
            ? true
            : Option.isSome(serverConfig) && attachmentSegments.size > 0
              ? yield* suiteReplayAttachmentsValid({
                  attachments: message.attachments,
                  attachmentsDir: attachmentsDir,
                  fileSystem: fs,
                  attachmentSegments,
                })
              : false;
      const attachmentDigest =
        message === undefined || message.attachments.length === 0
          ? null
          : yield* suiteReplayAttachmentsDigest({
              attachments: message.attachments,
              attachmentsDir,
              fileSystem: fs,
              attachmentSegments,
            }).pipe(Effect.orElseSucceed(() => null));
      const attachmentsValid =
        attachmentsPresent &&
        (message === undefined ||
          message.attachments.length === 0 ||
          (attachmentDigest !== null && attachmentDigest === sealedAttachmentsSha));
      const providerText =
        message === undefined
          ? null
          : yield* suiteReplayProviderText({
              message,
              attachmentsDir,
              fileSystem: fs,
              outputSchema: run.outputSchema,
            }).pipe(Effect.orElseSucceed(() => null));
      const textMatches =
        message !== undefined &&
        seal != null &&
        providerText !== null &&
        suiteReplayTextHash(providerText) === seal;
      const providerTextConflict = message !== undefined && seal != null && !textMatches;
      const effectiveInputConflict = inputConflict || providerTextConflict;
      const taskPermission = binding.taskPermission;
      const taskAllowsReplay = taskPermissionAllowsReplay(taskPermission);
      const replayable =
        verification === "verified" &&
        suite?.entryKind === "direct-member-root" &&
        !isSuiteIsolatedReplay(threadId) &&
        suitePolicyAllowsReplay(context?.snapshot.configuration.policy) &&
        taskAllowsReplay &&
        thread.worktreePath === null &&
        run.ordinal === 1 &&
        run.status === "completed" &&
        continuationOfRunId === null &&
        message?.role === "user" &&
        attachmentsValid &&
        !message.notification &&
        !message.senderThreadId &&
        !message.linkedSender &&
        !message.workflowScript &&
        !message.delegatedCompletion &&
        !message.scheduledTaskId &&
        !references.withheld &&
        references.references.length === 0 &&
        receipt?.driver_kind === "pi" &&
        turns[0]?.driver === "pi" &&
        receipt.provider_version === "1.5.2" &&
        snapshot?.schemaVersion === 2 &&
        nativeTurns.length === 1 &&
        turns.length === 1 &&
        turns[0]?.status === "completed" &&
        turns[0]?.instanceId === modelSelection?.instanceId &&
        turns[0]?.model === modelSelection?.model &&
        attemptIds.length === 1 &&
        matchedEvidence.length === 1 &&
        matchedEvidence[0]?.invocations === 1 &&
        matchedEvidence[0]?.last_ordinal === 1 &&
        textMatches &&
        !identityConflict &&
        !effectiveInputConflict;
      const integrityFailure =
        identityConflict || effectiveInputConflict || snapshot?.schemaVersion !== 2;
      const gaps = [
        ...(modelSelection !== null && turns.some((turn) => turn.model !== modelSelection.model)
          ? ["actual_model_mismatch"]
          : []),
        ...(!identityConflict && receipt === undefined ? ["run_receipt_missing"] : []),
        ...(identityConflict || snapshot?.schemaVersion !== 2
          ? ["frozen_identity_unverified"]
          : []),
        ...(effectiveInputConflict ? ["provider_input_receipt_conflict"] : []),
        ...(message !== undefined && !attachmentsValid ? ["attachment_input_unavailable"] : []),
        ...(message !== undefined && seal != null && !textMatches
          ? ["user_input_digest_mismatch"]
          : []),
        ...(row?.single_branch_sha256 && verification === "missing"
          ? ["native_branch_unavailable"]
          : []),
        ...(matchedEvidence.some((row) => row.invocations !== row.last_ordinal)
          ? ["provider_input_receipts_gap"]
          : []),
        ...(turns.length === 0 || turns.length !== nativeTurns.length
          ? ["actual_provider_turn_unverified"]
          : []),
        ...(receipt?.provider_version == null ? ["provider_version_unavailable"] : []),
        ...(message === undefined ? ["native_message_missing"] : []),
        ...(references.withheld ||
        references.references.some((ref) => ref.verification === "unavailable")
          ? ["reference_evidence_unavailable"]
          : []),
        ...(replayable ? [] : ["ordered_provider_input_unavailable"]),
      ];
      const standaloneWorkspaceRoot =
        suite === null
          ? Option.match(
              yield* projects
                .get(ProjectId.make(binding.projectId))
                .pipe(Effect.mapError(() => unavailable)),
              {
                onNone: () => null,
                onSome: (project) => project.workspaceRoot,
              },
            )
          : null;
      const artifactEvidence =
        identityConflict || references.withheld
          ? undefined
          : yield* deriveSuiteArtifactEvidence({
              threadId,
              runId,
              worktreePath: thread.worktreePath,
              workspaceRoot: context?.workspaceRoot ?? standaloneWorkspaceRoot,
              turnItems,
              turns,
              expected: {
                driver: receipt?.driver_kind ?? null,
                providerInstanceId: modelSelection?.instanceId ?? null,
                model: modelSelection?.model ?? null,
              },
              replay: isSuiteIsolatedReplay(threadId),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            );
      const finalGaps = [
        ...gaps,
        ...(artifactEvidence !== undefined &&
        artifactEvidence.deliveryClassification !== "frozenSkillDelivery" &&
        (artifactEvidence.calls.length > 0 || artifactEvidence.artifacts.length > 0)
          ? ["frozen_skill_delivery_unproven"]
          : []),
      ];
      return {
        sourcePath,
        outputSchema: run.outputSchema,
        suiteScope:
          context?.scope.kind === "scratch"
            ? ({ kind: "scratch" } as const)
            : ({ kind: "project" } as const),
        audit: {
          threadId,
          runId,
          ...(identityConflict ? {} : workflow),
          runStatus: run.status,
          conclusion: integrityFailure
            ? "integrity_failure"
            : replayable
              ? "reconstructible"
              : "partial",
          snapshotId: binding.snapshotId,
          assemblyHash: snapshot?.schemaVersion === 2 ? snapshot.assemblyHash : null,
          suiteContextId: context?.suiteContextId ?? null,
          suiteSnapshotId: context?.suiteSnapshotId ?? null,
          memberKey: suite?.memberKey ?? null,
          sandbox:
            taskPermission === null
              ? context?.scope.kind === "scratch"
                ? "read-only"
                : (context?.snapshot.configuration.policy.sandbox ??
                  (suite === null ? "read-only" : null))
              : taskPermission.projectWrite && !taskPermission.scratchWrite
                ? "workspace-write"
                : "read-only",
          providerVersion: identityConflict ? null : (receipt?.provider_version ?? null),
          modelSelection: identityConflict ? null : modelSelection,
          continuationOfRunId,
          ...(messageInputDigest === null ? {} : { inputDigest: messageInputDigest }),
          ...(replaySource === undefined
            ? {}
            : {
                replayOf: {
                  threadId: ThreadId.make(replaySource.source_thread_id),
                  runId: RunId.make(replaySource.source_run_id),
                },
              }),
          turns: integrityFailure ? [] : turns,
          items:
            integrityFailure || references.withheld
              ? []
              : turnItems
                  .filter((item) => item.runId === runId)
                  .map(({ type, status }) => ({ type, status })),
          references: integrityFailure ? [] : references.references,
          ...(!integrityFailure && matchedEvidence.length > 0
            ? {
                providerInputEvidence: {
                  invocations: matchedEvidence.reduce((total, row) => total + row.invocations, 0),
                  turns: matchedEvidence.length,
                },
              }
            : {}),
          ...(artifactEvidence === undefined ? {} : { artifactEvidence }),
          gaps: finalGaps,
        } satisfies LinxRunAudit,
      };
    });

    const audit = (input: LinxAuditRunInput, actor: SuiteContextActor | undefined) =>
      inspect(input, actor).pipe(Effect.map((result) => result.audit));
    const replay = Effect.fn("LinxRunAudit.replay")(function* (
      input: LinxAuditRunInput & { readonly clientRequestId?: string | undefined },
      actor: SuiteContextActor | undefined,
    ) {
      const { audit: source, sourcePath, outputSchema, suiteScope } = yield* inspect(input, actor);
      const denied = { status: "not_available", audit: source } as const;
      if (
        sourcePath === null ||
        source.conclusion !== "reconstructible" ||
        source.modelSelection === null ||
        actor === undefined ||
        source.suiteContextId === null ||
        source.memberKey === null
      )
        return denied;
      const message = yield* native
        .getRunMessage(input.threadId, input.runId)
        .pipe(Effect.mapError(() => unavailable));
      const binding = yield* bindings
        .getBinding(input.threadId)
        .pipe(Effect.mapError(() => unavailable));
      if (message === undefined || binding === null) return denied;
      const validated = yield* Effect.result(
        validateLinxInput({
          threadId: input.threadId,
          projectId: ProjectId.make(binding.projectId),
          scope: suiteScope,
          snapshotId: binding.snapshotId,
          suiteContextId: source.suiteContextId,
          memberKey: source.memberKey,
          actor,
          taskPermission: binding.taskPermission,
          message,
        }),
      );
      if (validated._tag === "Failure") return denied;
      const attachmentsDir = Option.isSome(serverConfig) ? serverConfig.value.attachmentsDir : "";
      const providerText = yield* suiteReplayProviderText({
        message,
        attachmentsDir,
        fileSystem: fs,
        outputSchema,
      }).pipe(Effect.orElseSucceed(() => null));
      if (providerText === null) return denied;
      const textSha = suiteReplayTextHash(providerText);
      const messageInputSha = linxMessageInputDigest(message).inputSha256;
      if (source.inputDigest?.inputSha256 !== messageInputSha) return denied;
      const commandKey = yield* encodeReplayKey([
        actor.environmentId,
        actor.actor,
        input.threadId,
        input.runId,
        input.clientRequestId ?? "",
      ]).pipe(Effect.mapError(() => unavailable));
      const key = suiteReplayTextHash(commandKey);
      const threadId = ThreadId.make(suiteV2MemberPrefix + "replay:" + key);
      const reserved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ input_sha256: string }>`
          INSERT INTO suite_isolated_replays
            (thread_id, environment_id, source_thread_id, source_run_id, suite_context_id, member_key, actor, model_json, provider_version, input_sha256, user_text_sha256, source_session_path, message_input_sha256)
          SELECT ${threadId}, r.environment_id, r.thread_id, r.run_id, ${source.suiteContextId}, ${source.memberKey}, ${actor.actor},
            r.model_selection_json, r.provider_version, e.input_sha256, e.single_user_text_sha256, ${sourcePath}, ${messageInputSha}
          FROM suite_v2_run_receipts AS r JOIN suite_provider_input_evidence AS e
            ON e.environment_id = r.environment_id AND e.run_id = r.run_id
          WHERE r.environment_id = ${actor.environmentId} AND r.thread_id = ${input.threadId} AND r.run_id = ${input.runId}
            AND e.provider_turn_id = ${source.turns[0]?.turnId ?? ""} AND e.single_user_text_sha256 = ${textSha}
            AND e.invocation_ordinal = 1 AND e.conflicted = 0 AND e.cutoff_entry_id IS NOT NULL
          ON CONFLICT(thread_id) DO UPDATE SET thread_id = excluded.thread_id, message_input_sha256 = excluded.message_input_sha256
            WHERE source_run_id = excluded.source_run_id AND actor = excluded.actor AND input_sha256 = excluded.input_sha256
              AND (message_input_sha256 IS NULL OR message_input_sha256 = excluded.message_input_sha256)
          RETURNING input_sha256
        `;
            if (rows.length !== 1) return false;
            yield* sql`
          INSERT INTO thread_expert_bindings
            (t3_thread_id, snapshot_id, t3_project_id, parent_thread_id, suite_snapshot_id, suite_context_id, member_key, created_at)
          VALUES (${threadId}, ${binding.snapshotId}, ${binding.projectId}, NULL, ${source.suiteSnapshotId}, ${source.suiteContextId}, ${source.memberKey}, CURRENT_TIMESTAMP)
          ON CONFLICT(t3_thread_id) DO NOTHING
        `;
            return true;
          }),
        )
        .pipe(Effect.mapError(() => unavailable));
      if (!reserved) return denied;
      const commandId = CommandId.make(threadId + ":create");
      yield* launches
        .launch({
          threadId,
          commandId,
          projectId: ProjectId.make(binding.projectId),
          title: "Historical replay",
          titleRenamed: true,
          modelSelection: source.modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(
          Effect.provideService(SuiteV2LaunchAuthority, { threadId, commandId }),
          Effect.mapError(() => unavailable),
        );
      const first = CommandId.make(threadId + ":first");
      const messageId = MessageId.make(first);
      yield* threads
        .dispatch({
          type: "message.dispatch",
          threadId,
          commandId: first,
          messageId,
          text: message.text,
          attachments: message.attachments,
          ...(message.context === undefined ? {} : { context: message.context }),
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(
          Effect.provideService(SuiteV2LaunchAuthority, { threadId, commandId: first }),
          Effect.mapError(() => unavailable),
        );
      const { runs } = yield* native
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.mapError(() => unavailable));
      const result = runs.find((run) => run.ordinal === 1 && run.userMessageId === messageId);
      if (result === undefined || runs.length !== 1) return yield* Effect.fail(unavailable);
      return {
        status: "started",
        replayThreadId: threadId,
        replayRunId: result.id,
        audit: source,
      } satisfies LinxReplayRunResult;
    });
    return LinxRunAuditService.of({ audit, replay });
  }),
);
