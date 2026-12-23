import { seatAccess } from "./SuiteSeatAccess.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- deterministic Suite entry command and thread IDs.
import * as NodeCrypto from "node:crypto";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  MessageId,
  ModelSelection,
  ProviderInstanceId,
  ThreadId,
  type LinxFailure,
  LinxInitialMessage,
  type LinxOpenSuiteMemberInput,
  type LinxOpenSuiteMemberResult,
  type LinxThreadBinding,
  type LinxSuiteV2Seat,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SessionStore } from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { CommandReceiptStoreV2 } from "../../orchestration-v2/CommandReceiptStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { ExpertDefinitionService } from "../expert/ExpertDefinitionService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { ThreadBindingRepository } from "../thread/ThreadBindingRepository.ts";
import { ThreadLauncher } from "../thread/ThreadLauncher.ts";
import {
  serializeLinxInitialMessage,
  validateLinxInput,
  type LinxInputMessage,
} from "../thread/LinxInputPolicy.ts";
import {
  constrainTaskPermissionToExpert,
  decodeStoredTaskPermission,
  encodeTaskPermission,
  expertPermissionCeiling,
  intersectResolvedTaskPermissions,
  isMalformedStoredTaskPermission,
  resolveSuiteTaskPermission,
  taskPermissionDenialReasons,
} from "./SuiteTaskPermission.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import {
  SuiteContextService,
  type ResolvedSuiteContext,
  type SuiteContextActor,
} from "./SuiteContextService.ts";
import { isSuiteIsolatedReplay, SuiteV2ExecutionPolicy } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2LaunchAuthority } from "./SuiteV2LaunchAuthority.ts";
import { SuiteScratchReservations } from "./SuiteScratchReservations.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { suiteWorktreeStrategy } from "./SuiteWorktree.ts";
import { SuiteWorktreeManager } from "./SuiteWorktreeManager.ts";

interface FrontstageSlot {
  readonly generation: number;
  readonly thread_id: string;
  readonly workflow_id: string | null;
  readonly launch_model_json: string;
  readonly initial_message_key: string | null;
  readonly initial_message_text: string | null;
  readonly initial_message_input_json: string | null;
  readonly closing_command_id: string | null;
  readonly restoring_command_id: string | null;
  readonly task_permission_json: string | null;
}

interface RecoverySlot extends FrontstageSlot {
  readonly suite_context_id: string;
  readonly environment_id: string;
  readonly member_key: string;
  readonly actor: string;
  readonly can_read_project_files: 0 | 1;
  readonly context_closed_at: string | null;
  readonly released_at: string | null;
}

const recoveryWindowMs = 5 * 60 * 1_000;

const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalExpertV2Json(value)).digest("hex");
const decodePreferredModel = Schema.decodeEffect(ModelSelection);
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeInitialMessage = Schema.decodeUnknownOption(Schema.fromJsonString(LinxInitialMessage));
const parseSlotInitialMessage = (
  slot: Pick<FrontstageSlot, "initial_message_text" | "initial_message_input_json">,
): LinxInputMessage | null => {
  if (slot.initial_message_input_json !== null) {
    const decoded = decodeInitialMessage(slot.initial_message_input_json);
    if (Option.isSome(decoded)) return decoded.value;
  }
  return slot.initial_message_text === null ? null : { text: slot.initial_message_text };
};
const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const storage = failure("launch_failed", "The Suite seat could not be opened.");
const missing = failure("not_found", "This Suite seat is unavailable.");
const unsettled = failure("launch_failed", "Awaiting native Suite launch evidence.");
const identityLost = failure("launch_failed", "The Suite launch identity could not be verified.");
const unavailableSlot = failure("launch_failed", "The Suite seat is closing or restoring.");

export class SuiteMemberService extends Context.Service<
  SuiteMemberService,
  {
    readonly open: (
      input: LinxOpenSuiteMemberInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxOpenSuiteMemberResult, LinxFailure>;
    readonly reconcile: () => Effect.Effect<void, LinxFailure>;
    readonly getBinding: (
      threadId: ThreadId,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<NonNullable<LinxThreadBinding["suite"]>, LinxFailure>;
  }
>()("t3/linx/suite/SuiteMemberService") {}

export const layer = Layer.effect(
  SuiteMemberService,
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    const sql = yield* LinxSqlClient;
    const suites = yield* SuiteV2Service;
    const experts = yield* ExpertSnapshotService;
    const definitions = yield* ExpertDefinitionService;
    const bindings = yield* ThreadBindingRepository;
    const projects = yield* ProjectionStoreV2;
    const launches = yield* ThreadLaunchService;
    const threads = yield* ThreadManagementService;
    const modelResolver = yield* ThreadLauncher;
    const executionPolicy = yield* SuiteV2ExecutionPolicy;
    const receipts = yield* CommandReceiptStoreV2;
    const scratchReservations = yield* Effect.serviceOption(SuiteScratchReservations);
    const worktreeManager = yield* Effect.serviceOption(SuiteWorktreeManager);
    const sessions = yield* SessionStore;
    const environment = yield* ServerEnvironmentIdentity;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const documents = yield* DocumentText.DocumentText;
    const deliveries = yield* KeyedLock.make<ThreadId>();

    const readShell = (id: string) =>
      projects.getThreadShell(ThreadId.make(id)).pipe(Effect.mapError(() => storage));
    const assertSlotOpen = Effect.fn("SuiteMember.assertSlotOpen")(function* (
      threadId: ThreadId,
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
    ) {
      yield* contexts.authorizeOpenMember(context.suiteContextId, actor);
      const [slot] = yield* sql<{ thread_id: string }>`
        SELECT slot.thread_id FROM suite_frontstage_slots AS slot
        JOIN suite_contexts AS context ON context.suite_context_id = slot.suite_context_id
        WHERE slot.thread_id = ${threadId} AND slot.suite_context_id = ${context.suiteContextId}
          AND slot.environment_id = ${actor.environmentId} AND slot.actor = ${actor.actor}
          AND context.closed_at IS NULL AND slot.released_at IS NULL
          AND slot.closing_command_id IS NULL AND slot.restoring_command_id IS NULL
      `.pipe(Effect.mapError(() => storage));
      if (slot === undefined) return yield* Effect.fail(unavailableSlot);
    });

    const recordFailure = Effect.fn("SuiteMember.recordOutboxFailure")(function* (
      slot: FrontstageSlot,
      reason: string,
      wait: boolean,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(now));
      // The acceptance grace period belongs to the observed gap, not the age of a 0-Run thread.
      yield* sql`
        UPDATE linx_outbox
        SET next_attempt_at = CASE
              WHEN ${wait ? 1 : 0} AND (last_error IS NOT ${reason} OR next_attempt_at IS NULL)
                THEN ${now + recoveryWindowMs}
              ELSE next_attempt_at
            END,
            state = CASE
              WHEN ${wait ? 0 : 1} OR (last_error = ${reason} AND next_attempt_at <= ${now})
                THEN 'failed'
              ELSE state
            END,
            last_error = ${reason}, updated_at = ${updatedAt}
        WHERE idempotency_key = ${slot.thread_id} AND kind = 'suite-member' AND state IN ('pending', 'sent')
          AND EXISTS (
            SELECT 1 FROM suite_frontstage_slots AS slot
            JOIN thread_expert_bindings AS binding ON binding.t3_thread_id = slot.thread_id
            WHERE slot.thread_id = ${slot.thread_id} AND slot.released_at IS NULL
              AND slot.closing_command_id IS NULL AND slot.restoring_command_id IS NULL
              AND binding.t3_run_id IS NULL
          )
      `.pipe(Effect.mapError(() => storage));
      const outbox = yield* bindings.getOutbox(slot.thread_id).pipe(Effect.mapError(() => storage));
      return yield* Effect.fail(outbox?.state === "failed" ? identityLost : unsettled);
    });

    const readReceipt = (commandId: CommandId) =>
      receipts.getByCommandId(commandId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.mapError(() => storage),
      );

    const recordAccepted = Effect.fn("SuiteMember.recordAccepted")(function* (
      threadId: ThreadId,
      runId: string | null,
    ) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const binding = yield* bindings.getBinding(threadId);
            const outbox = yield* bindings.getOutbox(threadId);
            if (
              binding === null ||
              outbox === null ||
              outbox.state === "failed" ||
              (runId !== null && binding.runId !== null && binding.runId !== runId)
            )
              return yield* Effect.fail(identityLost);
            if (outbox.state === "sent" && (runId === null || binding.runId === runId)) return;
            yield* bindings.markSent(threadId, runId);
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
    });

    const deliverSlot = Effect.fn("SuiteMember.deliverSlot")(function* (
      slot: FrontstageSlot,
      context: ResolvedSuiteContext,
      seat: LinxSuiteV2Seat,
      actor: SuiteContextActor,
      initialMessage: LinxInputMessage | null,
      canSubmit = true,
    ) {
      const threadId = ThreadId.make(slot.thread_id);
      const commandId = CommandId.make(threadId);
      yield* deliveries.withLock(
        threadId,
        Effect.gen(function* () {
          if (canSubmit) yield* assertSlotOpen(threadId, context, actor);
          const model = decodeModel(slot.launch_model_json);
          const outbox = yield* bindings.getOutbox(threadId).pipe(Effect.mapError(() => storage));
          const binding = yield* bindings.getBinding(threadId).pipe(Effect.mapError(() => storage));
          const frozenSeat = context.snapshot.resolvedSeats.find(
            ({ memberKey }) => memberKey === seat.memberKey,
          );
          const expert = yield* experts
            .getById(frozenSeat?.snapshotId ?? binding?.snapshotId ?? "")
            .pipe(Effect.mapError(() => storage));
          const expertCeiling = expertPermissionCeiling(expert);
          if (
            Option.isNone(model) ||
            outbox?.kind !== "suite-member" ||
            outbox.commandId !== commandId ||
            outbox.threadId !== threadId ||
            outbox.projectId !== context.projectId ||
            outbox.launchModelJson !== slot.launch_model_json ||
            binding?.projectId !== context.projectId ||
            binding.threadId !== threadId ||
            binding.suiteContextId !== context.suiteContextId ||
            binding.suiteSnapshotId !== context.suiteSnapshotId ||
            binding.parentThreadId !== null ||
            binding.memberKey !== seat.memberKey ||
            frozenSeat === undefined ||
            binding.snapshotId !== frozenSeat.snapshotId ||
            expert === null ||
            expert.schemaVersion !== 2 ||
            isMalformedStoredTaskPermission(slot.task_permission_json) ||
            isMalformedStoredTaskPermission(binding.taskPermissionJson)
          )
            return yield* Effect.fail(identityLost);

          const contextPermission =
            context.taskPermission === null
              ? null
              : intersectResolvedTaskPermissions(
                  context.taskPermission,
                  constrainTaskPermissionToExpert(context.taskPermission, expertCeiling),
                );
          const storedPermission = decodeStoredTaskPermission(slot.task_permission_json);
          const bindingPermission = binding?.taskPermission ?? null;
          const legacyTask =
            slot.task_permission_json === null &&
            bindingPermission === null &&
            context.taskPermission === null;
          const permissionLayers = [contextPermission, bindingPermission, storedPermission].filter(
            (value): value is NonNullable<typeof value> => value != null,
          );
          const taskPermission =
            permissionLayers.length === 0
              ? null
              : permissionLayers.reduce((left, right) =>
                  intersectResolvedTaskPermissions(left, right),
                );
          const legacyAccess = legacyTask
            ? seatAccess(
                context.snapshot.configuration.policy,
                seat,
                context.scope.kind,
                actor.canWriteProjectFiles,
              )
            : null;
          if (canSubmit && legacyTask && legacyAccess === null)
            return yield* Effect.fail(identityLost);
          const access = legacyTask ? legacyAccess : null;
          const dedicatedWorktree =
            context.scope.kind === "project" &&
            (taskPermission?.projectWrite === true || access === "worktree");
          const needsWorkspace =
            context.scope.kind === "scratch" &&
            (taskPermission?.scratchWrite === true || (legacyTask && access === "managed-scratch"));
          let launchReceipt = yield* readReceipt(commandId);
          let native = yield* readShell(threadId);
          if (
            outbox.state === "sent" &&
            initialMessage === null &&
            native?.projectId === context.projectId &&
            native.archivedAt === null &&
            native.deletedAt === null
          ) {
            if (canSubmit && (dedicatedWorktree || needsWorkspace))
              yield* executionPolicy
                .validateWorkspace(threadId)
                .pipe(Effect.mapError(() => identityLost));
            return;
          }
          if (outbox.state === "failed") return yield* Effect.fail(identityLost);
          // Root acceptance precedes preparation for a writable seat. Replaying
          // that exact native launch finishes the checkout without creating a new root.
          const worktreePreparationPending =
            dedicatedWorktree &&
            launchReceipt?.commandType === "thread.create" &&
            launchReceipt.threadId === threadId &&
            launchReceipt.status === "accepted" &&
            native?.projectId === context.projectId &&
            native.archivedAt === null &&
            native.deletedAt === null &&
            native.latestRunId === null &&
            native.worktreePath === null &&
            binding.runId === null;
          if (
            canSubmit &&
            outbox.state === "pending" &&
            ((launchReceipt === undefined && native === null) || worktreePreparationPending)
          ) {
            yield* suites
              .assertActiveSeat(context.snapshot.suiteId, seat)
              .pipe(Effect.mapError(() => missing));
            yield* assertSlotOpen(threadId, context, actor);
            yield* executionPolicy
              .validateModel(
                context.projectId,
                model.value,
                seat.roleType === "coordinator" ? "coordinator-root" : "direct-member-root",
              )
              .pipe(Effect.mapError((error) => failure("incompatible", error.message)));
            let scratchFolder: Option.Option<string> = Option.none();
            if (needsWorkspace) {
              if (Option.isNone(scratchReservations)) {
                return yield* Effect.fail(
                  failure("incompatible", "The Suite Scratch reservation service is unavailable."),
                );
              }
              const prepared = yield* scratchReservations.value
                .prepare({
                  environmentId: context.environmentId,
                  projectId: context.projectId,
                  suiteContextId: context.suiteContextId,
                  actor: actor.actor,
                  memberKey: seat.memberKey,
                  threadId,
                  commandId,
                  kind: "foreground",
                  taskPermissionJson:
                    taskPermission === null ? null : encodeTaskPermission(taskPermission),
                })
                .pipe(Effect.mapError((error) => failure("incompatible", error.message)));
              scratchFolder = Option.some(prepared.folder);
            }
            if (needsWorkspace && Option.isNone(scratchFolder)) {
              return yield* Effect.fail(
                failure("incompatible", "The Suite Scratch folder is unavailable."),
              );
            }
            let workspaceStrategy:
              | { type: "existing_worktree"; worktreePath: string; branch?: string }
              | { type: "root" }
              | ReturnType<typeof suiteWorktreeStrategy>;
            if (!dedicatedWorktree) {
              workspaceStrategy = Option.isSome(scratchFolder)
                ? ({ type: "existing_worktree", worktreePath: scratchFolder.value } as const)
                : ({ type: "root" } as const);
            } else if (Option.isSome(worktreeManager) && context.workspaceRoot !== null) {
              const ctxWt = yield* worktreeManager.value
                .ensureContextWorktree({
                  suiteContextId: context.suiteContextId,
                  projectRoot: context.workspaceRoot,
                })
                .pipe(Effect.mapError((error) => failure("incompatible", error.message)));
              workspaceStrategy = {
                type: "existing_worktree",
                worktreePath: ctxWt.worktreePath,
                branch: ctxWt.branch,
              };
            } else {
              workspaceStrategy = suiteWorktreeStrategy(threadId);
            }
            yield* launches
              .launch({
                threadId,
                commandId,
                projectId: context.projectId,
                title: seat.title,
                titleRenamed: true,
                modelSelection: model.value,
                runtimeMode: "approval-required",
                interactionMode: seat.interactionMode ?? "default",
                workspaceStrategy,
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(
                Effect.provideService(SuiteV2LaunchAuthority, { threadId, commandId }),
                Effect.ignore,
              );
            launchReceipt = yield* readReceipt(commandId);
            native = yield* readShell(threadId);
          }
          if (launchReceipt === undefined) {
            if (canSubmit) return yield* recordFailure(slot, "native_launch_receipt_missing", true);
            return;
          }
          if (
            launchReceipt.commandType !== "thread.create" ||
            launchReceipt.threadId !== threadId ||
            launchReceipt.status !== "accepted"
          )
            return yield* recordFailure(slot, "native_launch_receipt_conflict", false);
          if (native === null)
            return yield* recordFailure(slot, "native_launch_projection_missing", true);
          if (
            native.projectId !== context.projectId ||
            (canSubmit && native.archivedAt !== null) ||
            native.deletedAt !== null
          ) {
            return yield* recordFailure(slot, "native_launch_projection_conflict", false);
          }
          if (canSubmit && dedicatedWorktree) {
            if (native.worktreePath === null) {
              return yield* recordFailure(slot, "native_launch_worktree_missing", true);
            }
            yield* executionPolicy
              .validateWorkspace(threadId)
              .pipe(Effect.mapError((error) => failure("incompatible", error.message)));
          }
          if (initialMessage === null) return yield* recordAccepted(threadId, null);

          const initialCommandId = CommandId.make(`${threadId}:first`);
          const messageId = MessageId.make(initialCommandId);
          let firstReceipt = yield* readReceipt(initialCommandId);
          if (firstReceipt === undefined) {
            if (!canSubmit) return;
            if (binding.runId !== null || native.latestRunId !== null) {
              return yield* recordFailure(slot, "native_initial_run_conflict", false);
            }
            yield* assertSlotOpen(threadId, context, actor);
            yield* contexts.assertRequiredReferencesAvailable(context, seat.memberKey, actor);
            yield* validateLinxInput({
              threadId,
              projectId: context.projectId,
              scope: context.scope.kind === "scratch" ? { kind: "scratch" } : { kind: "project" },
              snapshotId: frozenSeat.snapshotId,
              suiteContextId: context.suiteContextId,
              memberKey: seat.memberKey,
              actor,
              taskPermission,
              message: initialMessage,
            });
            const dispatched = yield* ThreadMessageIntake.dispatchCommand(
              {
                type: "message.dispatch",
                threadId,
                commandId: initialCommandId,
                messageId,
                text: initialMessage.text,
                attachments: initialMessage.attachments ?? [],
                ...(initialMessage.context === undefined
                  ? {}
                  : { context: initialMessage.context }),
                createdBy: "user",
                creationSource: "web",
                dispatchMode: { type: "start_immediately" },
              },
              { managesProviders: false, actor },
            ).pipe(
              Effect.provideService(SuiteV2LaunchAuthority, {
                threadId,
                commandId: initialCommandId,
              }),
              Effect.provideService(ThreadManagementService, threads),
              Effect.provideService(ServerConfig.ServerConfig, serverConfig),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(DocumentText.DocumentText, documents),
              Effect.result,
            );
            if (dispatched._tag === "Failure") {
              const message =
                "message" in dispatched.failure && typeof dispatched.failure.message === "string"
                  ? dispatched.failure.message
                  : "The initial Suite message could not be sent.";
              yield* recordFailure(slot, "native_initial_dispatch_failed", true).pipe(
                Effect.ignore,
              );
              return yield* Effect.fail(failure("launch_failed", message));
            }
            firstReceipt = yield* readReceipt(initialCommandId);
          }
          if (firstReceipt === undefined)
            return yield* recordFailure(slot, "native_initial_receipt_missing", true);
          if (
            firstReceipt.threadId !== threadId ||
            firstReceipt.commandType !== "message.dispatch" ||
            firstReceipt.status !== "accepted"
          )
            return yield* recordFailure(slot, "native_initial_receipt_conflict", false);
          const { runs } = yield* projects
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.mapError(() => storage));
          const matching = runs.filter(({ userMessageId }) => userMessageId === messageId);
          if (matching.length > 1 || (matching[0] !== undefined && matching[0].ordinal !== 1)) {
            return yield* recordFailure(slot, "native_initial_run_conflict", false);
          }
          if (matching[0] === undefined)
            return yield* recordFailure(slot, "native_initial_projection_missing", true);
          const messages = yield* projects
            .getMessagesById(threadId, [messageId])
            .pipe(Effect.mapError(() => storage));
          const initial = messages.get(messageId);
          if (initial === undefined)
            return yield* recordFailure(slot, "native_initial_projection_missing", true);
          const expectedAttachments = initialMessage.attachments ?? [];
          const normalizedContext = (
            contextValue: typeof initial.context | undefined,
            attachments: ReadonlyArray<{ readonly id: string }>,
          ) =>
            contextValue === undefined
              ? null
              : {
                  ...contextValue,
                  records: contextValue.records.map((record) =>
                    (record.kind === "image" || record.kind === "file") && "attachmentId" in record
                      ? {
                          ...record,
                          attachmentId: `#${attachments.findIndex(
                            (attachment) => attachment.id === record.attachmentId,
                          )}`,
                        }
                      : record,
                  ),
                };
          if (
            initial.threadId !== threadId ||
            initial.runId !== matching[0].id ||
            initial.text !== initialMessage.text ||
            initial.role !== "user" ||
            initial.attachments.length !== expectedAttachments.length ||
            initial.attachments.some((attachment, index) => {
              const expected = expectedAttachments[index];
              return (
                expected === undefined ||
                attachment.type !== expected.type ||
                attachment.name !== expected.name ||
                attachment.mimeType !== expected.mimeType ||
                attachment.sizeBytes !== expected.sizeBytes
              );
            }) ||
            canonicalExpertV2Json(normalizedContext(initial.context, initial.attachments)) !==
              canonicalExpertV2Json(normalizedContext(initialMessage.context, expectedAttachments))
          ) {
            return yield* recordFailure(slot, "native_initial_message_conflict", false);
          }
          yield* recordAccepted(threadId, matching[0].id);
        }),
      );
    });

    const reconcile = Effect.fn("SuiteMember.reconcile")(function* () {
      if (Option.isSome(scratchReservations)) {
        yield* scratchReservations.value.reconcile().pipe(Effect.ignore);
        yield* scratchReservations.value.releaseTerminal().pipe(Effect.ignore);
        yield* scratchReservations.value.reclaimReleased().pipe(Effect.ignore);
      }
      const environmentId = yield* environment.getEnvironmentId;
      const pending = yield* sql<RecoverySlot>`
        SELECT slot.*, context.closed_at AS context_closed_at FROM suite_frontstage_slots AS slot
        JOIN suite_contexts AS context ON context.suite_context_id = slot.suite_context_id
        JOIN thread_expert_bindings AS binding ON binding.t3_thread_id = slot.thread_id
        JOIN linx_outbox AS outbox ON outbox.idempotency_key = slot.thread_id
        WHERE slot.environment_id = ${environmentId} AND outbox.kind = 'suite-member'
          AND binding.t3_run_id IS NULL AND (
            outbox.state = 'pending' OR (
              outbox.state = 'sent' AND slot.initial_message_key IS NOT NULL
            )
          )
      `.pipe(Effect.mapError(() => storage));
      if (pending.length === 0) return;
      const activeSessions = yield* sessions.listActive().pipe(Effect.mapError(() => storage));
      const active = new Map(
        activeSessions.map((session) => [session.sessionId, session] as const),
      );
      yield* Effect.forEach(
        pending,
        (slot) =>
          Effect.gen(function* () {
            const session = active.get(AuthSessionId.make(slot.actor));
            const permissions = session?.permissions ?? session?.scopes;
            if (!permissions?.includes(AuthOrchestrationOperateScope)) return;
            const actor = {
              environmentId,
              actor: slot.actor,
              canReadProjectFiles:
                slot.can_read_project_files === 1 && permissions.includes(AuthFilesystemReadScope),
              canWriteProjectFiles: permissions.includes(AuthFilesystemWriteScope),
            };
            const context = yield* contexts.authorizeHistory(slot.suite_context_id, actor);
            const canSubmit =
              slot.context_closed_at === null &&
              slot.released_at === null &&
              slot.closing_command_id === null &&
              slot.restoring_command_id === null;
            const { coordinator, specialists } = context.snapshot.configuration;
            const seat = [...(coordinator === undefined ? [] : [coordinator]), ...specialists].find(
              ({ enabled, memberKey }) => enabled && memberKey === slot.member_key,
            );
            if (seat !== undefined)
              yield* deliverSlot(
                slot,
                context,
                seat,
                actor,
                parseSlotInitialMessage(slot),
                canSubmit,
              );
          }).pipe(Effect.ignore),
        { concurrency: 2, discard: true },
      );
    });

    const open = Effect.fn("SuiteMember.open")(function* (
      input: LinxOpenSuiteMemberInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(missing);
      if (input.taskPermission?.chat === false) {
        return yield* Effect.fail(failure("forbidden", "A Suite member requires chat capability."));
      }
      const nextProtocol = input.sessionProtocol === 1;
      if (nextProtocol && input.clientRequestId === undefined) {
        return yield* Effect.fail(
          failure("invalid_request", "A Suite member request id is required."),
        );
      }
      if (nextProtocol && input.initialMessage !== undefined) {
        return yield* Effect.fail(
          failure(
            "invalid_request",
            "The initial message must be dispatched through the native thread turn.",
          ),
        );
      }
      const context = yield* contexts.authorizeOpenMember(input.suiteContextId, actor);
      if (context.scope.kind === "scratch" && !nextProtocol) {
        return yield* Effect.fail(
          failure("incompatible", "Scratch Suite members require the new session protocol."),
        );
      }
      const config = context.snapshot.configuration;
      const seat = [
        ...(config.coordinator === undefined ? [] : [config.coordinator]),
        ...config.specialists,
      ].find((candidate) => candidate.enabled && candidate.memberKey === input.memberKey);
      const frozen = context.snapshot.resolvedSeats.find(
        (candidate) => candidate.memberKey === input.memberKey,
      );
      if (seat === undefined || frozen === undefined) return yield* Effect.fail(missing);
      const expertSnapshot = yield* experts
        .getById(frozen.snapshotId)
        .pipe(Effect.mapError(() => missing));
      const expertCeiling = expertPermissionCeiling(expertSnapshot);
      const legacyContext = context.taskPermission === null;
      if (legacyContext && input.taskPermission !== undefined) {
        return yield* Effect.fail(
          failure(
            "revision_conflict",
            "This Suite Context uses legacy permissions. Start a new Suite Context for task permissions.",
          ),
        );
      }
      const taskPermission =
        context.taskPermission === null
          ? null
          : intersectResolvedTaskPermissions(
              constrainTaskPermissionToExpert(context.taskPermission, expertCeiling),
              resolveSuiteTaskPermission(input.taskPermission, {
                scope: context.scope.kind === "scratch" ? "scratch" : "project",
                canReadProjectFiles: actor.canReadProjectFiles,
                canWriteProjectFiles: actor.canWriteProjectFiles === true,
                policy: config.policy,
                seat,
                expert: {
                  ...expertCeiling,
                },
              }),
            );
      if (taskPermission !== null && input.taskPermission !== undefined) {
        const reasons = taskPermissionDenialReasons(input.taskPermission, taskPermission);
        if (reasons.length > 0) {
          return yield* Effect.fail(
            failure(
              "forbidden",
              `Requested task capabilities are unavailable: ${reasons.join(", ")}.`,
            ),
          );
        }
      }
      const taskPermissionJson =
        taskPermission === null ? null : encodeTaskPermission(taskPermission);
      const memberRequestHash = digest({
        suiteContextId: input.suiteContextId,
        memberKey: input.memberKey,
        workflowId: input.workflowId ?? null,
        modelSelection: input.modelSelection ?? null,
        taskPermission: taskPermissionJson,
        initialMessage: input.initialMessage ?? null,
      });
      if (nextProtocol && input.clientRequestId !== undefined) {
        const [prior] = yield* sql<{
          request_hash: string;
          suite_context_id: string;
          member_key: string;
          generation: number;
          thread_id: string;
        }>`
          SELECT request_hash, suite_context_id, member_key, generation, thread_id
          FROM suite_member_open_receipts
          WHERE environment_id = ${actor.environmentId} AND actor = ${actor.actor}
            AND client_request_id = ${input.clientRequestId}
        `.pipe(Effect.mapError(() => storage));
        if (prior !== undefined) {
          if (
            prior.request_hash !== memberRequestHash ||
            prior.suite_context_id !== input.suiteContextId ||
            prior.member_key !== input.memberKey
          ) {
            return yield* Effect.fail(
              failure("idempotency_conflict", "The Suite member request key was reused."),
            );
          }
          if (
            input.expectedGeneration !== undefined &&
            prior.generation !== input.expectedGeneration
          ) {
            return yield* Effect.fail(
              failure("revision_conflict", "The Suite seat generation changed."),
            );
          }
          const [active] = yield* sql<{ generation: number; thread_id: string }>`
            SELECT generation, thread_id FROM suite_frontstage_slots
            WHERE environment_id = ${actor.environmentId}
              AND suite_context_id = ${input.suiteContextId}
              AND actor = ${actor.actor} AND member_key = ${input.memberKey}
              AND released_at IS NULL
          `.pipe(Effect.mapError(() => storage));
          if (
            active === undefined ||
            active.generation !== prior.generation ||
            active.thread_id !== prior.thread_id
          ) {
            return yield* Effect.fail(
              failure(
                "revision_conflict",
                "The Suite seat is no longer active. Start a new request.",
              ),
            );
          }
          return {
            threadId: ThreadId.make(prior.thread_id),
            memberKey: input.memberKey,
            generation: prior.generation,
            reused: true,
          };
        }
        if (input.expectedGeneration !== undefined) {
          return yield* Effect.fail(
            failure("revision_conflict", "The Suite seat request expired. Start a new request."),
          );
        }
      }
      const workflow =
        input.workflowId === undefined
          ? undefined
          : context.snapshot.resolvedWorkflows.find(
              (candidate) => candidate.workflowId === input.workflowId,
            );
      if (input.workflowId !== undefined && workflow === undefined) {
        return yield* Effect.fail(
          failure(
            "dependency_missing",
            "The selected Workflow Skill is not frozen in this Suite Context.",
          ),
        );
      }
      const verifyActive = suites
        .assertActiveSeat(context.snapshot.suiteId, seat)
        .pipe(
          Effect.mapError(() =>
            failure("dependency_missing", "The Suite or this Expert is unavailable."),
          ),
        );
      if (
        input.taskPermission?.projectWrite === true &&
        context.scope.kind === "project" &&
        actor.canWriteProjectFiles !== true
      ) {
        return yield* Effect.fail(
          failure("forbidden", "Opening a writable Suite seat requires project write access."),
        );
      }
      if (
        input.taskPermission?.scratchWrite === true &&
        context.scope.kind === "scratch" &&
        actor.canWriteProjectFiles !== true
      ) {
        return yield* Effect.fail(
          failure("forbidden", "Opening a writable Suite seat requires write access."),
        );
      }

      const select = sql<FrontstageSlot>`
      SELECT generation, thread_id, workflow_id, launch_model_json, initial_message_key, initial_message_text,
             initial_message_input_json, closing_command_id, restoring_command_id, task_permission_json
      FROM suite_frontstage_slots
      WHERE environment_id = ${actor.environmentId} AND suite_context_id = ${input.suiteContextId}
        AND actor = ${actor.actor} AND member_key = ${input.memberKey} AND released_at IS NULL
    `;
      const recordOpenReceipt = Effect.fn("SuiteMember.recordOpenReceipt")(function* (
        slot: Pick<FrontstageSlot, "generation" | "thread_id">,
      ) {
        if (!nextProtocol || input.clientRequestId === undefined) return;
        const [prior] = yield* sql<{
          request_hash: string;
          suite_context_id: string;
          member_key: string;
          generation: number;
          thread_id: string;
        }>`
          SELECT request_hash, suite_context_id, member_key, generation, thread_id
          FROM suite_member_open_receipts
          WHERE environment_id = ${actor.environmentId} AND actor = ${actor.actor}
            AND client_request_id = ${input.clientRequestId}
        `;
        if (prior !== undefined) {
          if (
            prior.request_hash !== memberRequestHash ||
            prior.suite_context_id !== input.suiteContextId ||
            prior.member_key !== input.memberKey ||
            prior.generation !== slot.generation ||
            prior.thread_id !== slot.thread_id
          ) {
            return yield* Effect.fail(
              failure("idempotency_conflict", "The Suite member request key was reused."),
            );
          }
          return;
        }
        yield* sql`
          INSERT INTO suite_member_open_receipts
            (environment_id, actor, client_request_id, request_hash, suite_context_id,
             member_key, generation, thread_id)
          VALUES (${actor.environmentId}, ${actor.actor}, ${input.clientRequestId},
            ${memberRequestHash}, ${input.suiteContextId}, ${input.memberKey},
            ${slot.generation}, ${slot.thread_id})
        `;
      });
      const existing = (yield* select.pipe(Effect.mapError(() => storage)))[0];
      if (existing?.closing_command_id != null || existing?.restoring_command_id != null) {
        return yield* Effect.fail(unavailableSlot);
      }
      if (existing !== undefined && (existing.workflow_id ?? null) !== (input.workflowId ?? null)) {
        return yield* Effect.fail(
          failure(
            "revision_conflict",
            "This Suite seat already has a different active workflow. Start a new request.",
          ),
        );
      }
      if (
        existing !== undefined &&
        (isMalformedStoredTaskPermission(existing.task_permission_json) ||
          existing.task_permission_json !== taskPermissionJson)
      ) {
        return yield* Effect.fail(
          failure(
            "revision_conflict",
            "This Suite seat already has a different active task permission. Start a new request.",
          ),
        );
      }
      if (input.initialMessage !== undefined) {
        let initialThreadId = existing?.thread_id;
        if (initialThreadId === undefined) {
          const [max] = yield* sql<{ generation: number }>`
            SELECT COALESCE(MAX(generation), 0) AS generation FROM suite_frontstage_slots
            WHERE suite_context_id = ${input.suiteContextId} AND actor = ${actor.actor}
              AND member_key = ${input.memberKey}
          `.pipe(Effect.mapError(() => storage));
          const generation = (max?.generation ?? 0) + 1;
          const key = digest([
            actor.environmentId,
            context.suiteContextId,
            actor.actor,
            seat.memberKey,
            generation,
          ]);
          const role = seat.roleType === "coordinator" ? "coordinator" : "member";
          initialThreadId = `linx:suite:v2:${role}:${key}`;
        }
        yield* validateLinxInput({
          threadId: initialThreadId,
          projectId: context.projectId,
          scope: context.scope.kind === "scratch" ? { kind: "scratch" } : { kind: "project" },
          snapshotId: frozen.snapshotId,
          suiteContextId: context.suiteContextId,
          memberKey: seat.memberKey,
          actor,
          taskPermission,
          message: input.initialMessage,
        });
      }
      const shell = existing === undefined ? null : yield* readShell(existing.thread_id);
      let selection: ModelSelection | undefined;
      if (
        existing === undefined ||
        (shell !== null && (shell.deletedAt !== null || shell.archivedAt !== null))
      ) {
        yield* verifyActive;
        const expert = yield* experts
          .getById(frozen.snapshotId)
          .pipe(Effect.mapError(() => missing));
        if (expert?.schemaVersion !== 2 || modelResolver.resolveExpertModel === undefined) {
          return yield* Effect.fail(missing);
        }
        const definition = yield* definitions
          .identity(expert.expertId)
          .pipe(Effect.mapError(() => missing));
        const preferred = definition?.preferredModel ?? null;
        const defaultModel =
          seat.modelSelection ??
          context.modelSelection ??
          (preferred === null
            ? null
            : yield* decodePreferredModel(preferred).pipe(Effect.mapError(() => missing)));
        const requested = input.modelSelection ?? defaultModel;
        const resolverInput = {
          clientRequestId: input.initialMessage?.clientRequestId ?? "suite-member",
          snapshotId: frozen.snapshotId,
          projectId: context.projectId,
          title: seat.title,
          runtimeMode: "approval-required",
          interactionMode: seat.interactionMode ?? "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: input.initialMessage?.text ?? "" },
          ...(requested === null ? {} : { modelSelection: requested }),
        } as const;
        selection = yield* modelResolver.resolveExpertModel(resolverInput, defaultModel);
        yield* executionPolicy
          .validateModel(
            context.projectId,
            selection,
            seat.roleType === "coordinator" ? "coordinator-root" : "direct-member-root",
          )
          .pipe(Effect.mapError((error) => failure("incompatible", error.message)));
      }

      const claim = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const liveContext = yield* contexts.authorizeOpenMember(context.suiteContextId, actor);
            if (liveContext.suiteSnapshotId !== context.suiteSnapshotId)
              return yield* Effect.fail(missing);
            const prior = (yield* select)[0];
            if (prior?.closing_command_id != null || prior?.restoring_command_id != null) {
              return yield* Effect.fail(unavailableSlot);
            }
            if (prior !== undefined && (prior.workflow_id ?? null) !== (input.workflowId ?? null)) {
              return yield* Effect.fail(
                failure(
                  "revision_conflict",
                  "This Suite seat already has a different active workflow. Start a new request.",
                ),
              );
            }
            if (
              prior !== undefined &&
              (isMalformedStoredTaskPermission(prior.task_permission_json) ||
                prior.task_permission_json !== taskPermissionJson)
            ) {
              return yield* Effect.fail(
                failure(
                  "revision_conflict",
                  "This Suite seat already has a different active task permission. Start a new request.",
                ),
              );
            }
            if (
              prior !== undefined &&
              (prior.thread_id !== existing?.thread_id ||
                prior.generation !== existing?.generation ||
                shell === null ||
                (shell.deletedAt === null && shell.archivedAt === null))
            ) {
              if (
                prior.initial_message_key === input.initialMessage?.clientRequestId &&
                (input.initialMessage === undefined ||
                  parseSlotInitialMessage(prior) === null ||
                  serializeLinxInitialMessage(parseSlotInitialMessage(prior)!) !==
                    serializeLinxInitialMessage(input.initialMessage))
              ) {
                return yield* Effect.fail(
                  failure("idempotency_conflict", "The initial message key was reused."),
                );
              }
              if (
                prior.initial_message_key === null &&
                input.initialMessage !== undefined &&
                (shell === null || shell.latestRunId === null)
              ) {
                yield* contexts.assertRequiredReferencesAvailable(
                  liveContext,
                  seat.memberKey,
                  actor,
                );
                yield* sql`
            UPDATE suite_frontstage_slots SET initial_message_key = ${input.initialMessage.clientRequestId},
              initial_message_text = ${input.initialMessage.text},
              initial_message_input_json = ${serializeLinxInitialMessage(input.initialMessage)}
            WHERE thread_id = ${prior.thread_id} AND initial_message_key IS NULL
          `;
                const slot = {
                  ...prior,
                  initial_message_key: input.initialMessage.clientRequestId,
                  initial_message_text: input.initialMessage.text,
                  initial_message_input_json: serializeLinxInitialMessage(input.initialMessage),
                };
                yield* recordOpenReceipt(slot);
                return { slot, reused: true, releasedPriorThreadId: null };
              }
              yield* recordOpenReceipt(prior);
              return { slot: prior, reused: true, releasedPriorThreadId: null };
            }
            yield* verifyActive;
            if (selection === undefined) return yield* Effect.fail(storage);
            if (input.initialMessage !== undefined) {
              yield* contexts.assertRequiredReferencesAvailable(liveContext, seat.memberKey, actor);
            }
            if (prior !== undefined) {
              yield* sql`UPDATE suite_frontstage_slots SET released_at = CURRENT_TIMESTAMP WHERE thread_id = ${prior.thread_id}`;
            }
            const [max] = yield* sql<{ generation: number }>`
        SELECT COALESCE(MAX(generation), 0) AS generation FROM suite_frontstage_slots
        WHERE suite_context_id = ${input.suiteContextId} AND actor = ${actor.actor} AND member_key = ${input.memberKey}
      `;
            const generation = (max?.generation ?? 0) + 1;
            const key = digest([
              actor.environmentId,
              context.suiteContextId,
              actor.actor,
              seat.memberKey,
              generation,
            ]);
            const role = seat.roleType === "coordinator" ? "coordinator" : "member";
            const threadId = `linx:suite:v2:${role}:${key}`;
            const launchModel = canonicalExpertV2Json(selection);
            yield* bindings.bindAndEnqueue({
              idempotencyKey: threadId,
              kind: "suite-member",
              requestHash: key,
              commandId: threadId,
              threadId,
              projectId: context.projectId,
              snapshotId: frozen.snapshotId,
              suiteSnapshotId: context.suiteSnapshotId,
              suiteContextId: context.suiteContextId,
              memberKey: seat.memberKey,
              workflowId: workflow?.workflowId ?? null,
              workflowSkillRefJson:
                workflow === undefined
                  ? null
                  : canonicalExpertV2Json({
                      packageId: workflow.packageId,
                      revision: workflow.revision,
                      contentHash: workflow.contentHash,
                    }),
              workflowAssemblyHash: workflow?.assemblyHash ?? null,
              launchModelJson: launchModel,
              taskPermissionJson,
            });
            const messageKey = input.initialMessage?.clientRequestId ?? null;
            const messageText = input.initialMessage?.text ?? null;
            const messageInputJson =
              input.initialMessage === undefined
                ? null
                : serializeLinxInitialMessage(input.initialMessage);
            yield* sql`
        INSERT INTO suite_frontstage_slots (suite_context_id, environment_id, actor, member_key, generation,
          thread_id, workflow_id, can_read_project_files, launch_model_json, initial_message_key, initial_message_text,
          initial_message_input_json, task_permission_json)
        VALUES (${context.suiteContextId}, ${actor.environmentId}, ${actor.actor}, ${seat.memberKey}, ${generation},
          ${threadId}, ${workflow?.workflowId ?? null}, ${actor.canReadProjectFiles ? 1 : 0}, ${launchModel}, ${messageKey}, ${messageText},
          ${messageInputJson}, ${taskPermissionJson})
      `;
            const slot = {
              generation,
              thread_id: threadId,
              workflow_id: workflow?.workflowId ?? null,
              launch_model_json: launchModel,
              initial_message_key: messageKey,
              initial_message_text: messageText,
              initial_message_input_json: messageInputJson,
              closing_command_id: null,
              restoring_command_id: null,
              task_permission_json: taskPermissionJson,
            };
            yield* recordOpenReceipt(slot);
            return {
              slot,
              reused: false,
              releasedPriorThreadId: prior === undefined ? null : ThreadId.make(prior.thread_id),
            };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));

      const { slot, reused, releasedPriorThreadId } = claim;
      if (releasedPriorThreadId !== null && Option.isSome(scratchReservations)) {
        yield* scratchReservations.value.release(releasedPriorThreadId).pipe(Effect.ignore);
      }
      const threadId = ThreadId.make(slot.thread_id);
      const initialMessage =
        input.initialMessage !== undefined &&
        input.initialMessage.clientRequestId === slot.initial_message_key
          ? (parseSlotInitialMessage(slot) ?? input.initialMessage)
          : null;
      yield* deliverSlot(slot, context, seat, actor, initialMessage);
      return { threadId, memberKey: seat.memberKey, generation: slot.generation, reused };
    });
    const getBinding = Effect.fn("SuiteMember.getBinding")(function* (
      threadId: ThreadId,
      actor: SuiteContextActor | undefined,
    ) {
      const [slot] = yield* sql<{
        suite_context_id: string;
        member_key: string;
        actor: string;
        environment_id: string;
        parent_thread_id: string | null;
        instance_id: string | null;
        driver_kind: string | null;
        workflow_id: string | null;
        task_permission_json: string | null;
      }>`
      SELECT suite_context_id, member_key, actor, environment_id, NULL AS parent_thread_id,
        instance_id, driver_kind, workflow_id, task_permission_json
      FROM suite_frontstage_slots WHERE thread_id = ${threadId}
      UNION ALL
      SELECT suite_context_id, member_key, actor, environment_id, NULL AS parent_thread_id,
        json_extract(model_json, '$.instanceId') AS instance_id, 'pi' AS driver_kind, NULL AS workflow_id,
        NULL AS task_permission_json
      FROM suite_isolated_replays WHERE thread_id = ${threadId}
      UNION ALL
      SELECT suite_context_id, member_key, actor, environment_id, parent_thread_id,
        instance_id, driver_kind, NULL AS workflow_id, task_permission_json
      FROM suite_v2_delegations WHERE child_thread_id = ${threadId} AND state <> 'failed'
    `.pipe(Effect.mapError(() => storage));
      if (
        slot === undefined ||
        actor?.actor !== slot.actor ||
        actor.environmentId !== slot.environment_id
      ) {
        return yield* Effect.fail(missing);
      }
      const context = yield* contexts.authorizeHistory(slot.suite_context_id, actor);
      const config = context.snapshot.configuration;
      const seat = [
        ...(config.coordinator === undefined ? [] : [config.coordinator]),
        ...config.specialists,
      ].find((member) => member.memberKey === slot.member_key);
      const binding = yield* bindings.getBinding(threadId).pipe(Effect.mapError(() => storage));
      const resolved = context.snapshot.resolvedSeats.find(
        (entry) => entry.memberKey === slot.member_key,
      );
      if (
        seat === undefined ||
        resolved === undefined ||
        binding?.snapshotId !== resolved.snapshotId ||
        binding.suiteSnapshotId !== context.suiteSnapshotId ||
        binding.suiteContextId !== context.suiteContextId ||
        binding.memberKey !== slot.member_key ||
        binding.parentThreadId !== slot.parent_thread_id ||
        binding.projectId !== context.projectId ||
        (binding.workflowId ?? null) !== (slot.workflow_id ?? null)
      ) {
        return yield* Effect.fail(missing);
      }
      return {
        suiteId: context.snapshot.suiteId,
        name: config.name,
        revision: context.snapshot.suiteRevision,
        role: seat.roleType === "coordinator" ? "lead" : "member",
        memberTitle: seat.title,
        suiteContextId: context.suiteContextId,
        suiteSnapshotId: context.suiteSnapshotId,
        memberKey: seat.memberKey,
        ...(slot.parent_thread_id === null
          ? {
              lockedProviderInstanceId:
                slot.instance_id === null ? null : ProviderInstanceId.make(slot.instance_id),
            }
          : {}),
        lockedDriver: slot.driver_kind,
        ...(slot.workflow_id === null ? {} : { workflowId: slot.workflow_id }),
        entryKind: isSuiteIsolatedReplay(threadId)
          ? "isolated-replay"
          : slot.parent_thread_id !== null
            ? "delegated-child"
            : seat.roleType === "coordinator"
              ? "coordinator-root"
              : "direct-member-root",
      } satisfies NonNullable<LinxThreadBinding["suite"]>;
    });
    return SuiteMemberService.of({ open, reconcile, getBinding });
  }),
);
