// @effect-diagnostics nodeBuiltinImport:off - deterministic Suite entry command and thread IDs.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  MessageId,
  ModelSelection,
  ThreadId,
  type LinxFailure,
  type LinxOpenSuiteMemberInput,
  type LinxOpenSuiteMemberResult,
  type LinxThreadBinding,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { assertStandaloneExpertProvider } from "../thread/StandaloneExpertPolicy.ts";
import { ThreadBindingRepository } from "../thread/ThreadBindingRepository.ts";
import { ThreadLauncher } from "../thread/ThreadLauncher.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { SuiteContextService, type SuiteContextActor } from "./SuiteContextService.ts";
import { SuiteV2ExecutionPolicy } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2LaunchAuthority } from "./SuiteV2LaunchAuthority.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { suiteWorktreeStrategy } from "./SuiteWorktree.ts";

interface FrontstageSlot {
  readonly generation: number;
  readonly thread_id: string;
  readonly launch_model_json: string;
  readonly initial_message_key: string | null;
  readonly initial_message_text: string | null;
}

const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalExpertV2Json(value)).digest("hex");
const decodePreferredModel = Schema.decodeEffect(ModelSelection);
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const storage = failure("launch_failed", "The Suite seat could not be opened.");
const missing = failure("not_found", "This Suite seat is unavailable.");

export class SuiteMemberService extends Context.Service<
  SuiteMemberService,
  {
    readonly open: (
      input: LinxOpenSuiteMemberInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxOpenSuiteMemberResult, LinxFailure>;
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
    const bindings = yield* ThreadBindingRepository;
    const projects = yield* ProjectionStoreV2;
    const launches = yield* ThreadLaunchService;
    const threads = yield* ThreadManagementService;
    const modelResolver = yield* ThreadLauncher;
    const instances = yield* ProviderInstanceRegistry;
    const executionPolicy = yield* SuiteV2ExecutionPolicy;

    const readShell = (id: string) =>
      projects.getThreadShell(ThreadId.make(id)).pipe(Effect.mapError(() => storage));
    const open = Effect.fn("SuiteMember.open")(function* (
      input: LinxOpenSuiteMemberInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(missing);
      const context = yield* contexts.authorizeOpenMember(input.suiteContextId, actor);
      const config = context.snapshot.configuration;
      const seat = [config.coordinator, ...config.specialists].find(
        (candidate) => candidate.enabled && candidate.memberKey === input.memberKey,
      );
      const frozen = context.snapshot.resolvedSeats.find(
        (candidate) => candidate.memberKey === input.memberKey,
      );
      if (seat === undefined || frozen === undefined) return yield* Effect.fail(missing);
      const verifyActive = suites.assertActive(context.snapshot.suiteId).pipe(
        Effect.andThen(suites.resolveSeats(config, true)),
        Effect.mapError(() =>
          failure("dependency_missing", "The Suite or an enabled Expert revision is unavailable."),
        ),
        Effect.flatMap((current) =>
          current.some(
            (entry) =>
              entry.memberKey === frozen.memberKey &&
              entry.snapshotId === frozen.snapshotId &&
              entry.contentHash === frozen.contentHash &&
              entry.assemblyHash === frozen.assemblyHash,
          )
            ? Effect.void
            : Effect.fail(missing),
        ),
      );
      yield* verifyActive;
      const dedicatedWorktree =
        config.policy.sandbox === "workspace-write" &&
        config.policy.workspaceIsolation === "worktree";
      if (
        !dedicatedWorktree &&
        (config.policy.sandbox !== "read-only" || config.policy.workspaceIsolation !== "shared")
      ) {
        return yield* Effect.fail(
          failure(
            "incompatible",
            "The Suite workspace isolation does not match its sandbox policy.",
          ),
        );
      }
      if (dedicatedWorktree && actor.canWriteProjectFiles !== true) {
        return yield* Effect.fail(
          failure("forbidden", "Opening a writable Suite seat requires project write access."),
        );
      }

      const select = sql<FrontstageSlot>`
      SELECT generation, thread_id, launch_model_json, initial_message_key, initial_message_text
      FROM suite_frontstage_slots
      WHERE environment_id = ${actor.environmentId} AND suite_context_id = ${input.suiteContextId}
        AND actor = ${actor.actor} AND member_key = ${input.memberKey} AND released_at IS NULL
    `;
      const existing = (yield* select.pipe(Effect.mapError(() => storage)))[0];
      const shell = existing === undefined ? null : yield* readShell(existing.thread_id);
      let selection: ModelSelection | undefined;
      if (
        existing === undefined ||
        (shell !== null && (shell.deletedAt !== null || shell.archivedAt !== null))
      ) {
        const expert = yield* experts
          .getById(frozen.snapshotId)
          .pipe(Effect.mapError(() => missing));
        if (expert?.schemaVersion !== 2 || modelResolver.resolveExpertModel === undefined) {
          return yield* Effect.fail(missing);
        }
        const preferred = expert.configuration.preferredModel;
        const defaultModel =
          seat.modelSelection ??
          context.modelSelection ??
          (preferred === null
            ? null
            : yield* decodePreferredModel(preferred).pipe(Effect.mapError(() => missing)));
        const resolverInput = {
          clientRequestId: input.initialMessage?.clientRequestId ?? "suite-member",
          snapshotId: frozen.snapshotId,
          projectId: context.projectId,
          title: seat.title,
          runtimeMode: "approval-required",
          interactionMode: seat.interactionMode ?? "default",
          workspaceStrategy: { type: "root" },
          initialMessage: { text: input.initialMessage?.text ?? "" },
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        } as const;
        selection = yield* modelResolver.resolveExpertModel(resolverInput, defaultModel);
        yield* assertStandaloneExpertProvider(instances, selection).pipe(
          Effect.mapError((error) => failure("incompatible", error.message)),
        );
      }

      const claim = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const liveContext = yield* contexts.authorizeOpenMember(context.suiteContextId, actor);
            if (liveContext.suiteSnapshotId !== context.suiteSnapshotId)
              return yield* Effect.fail(missing);
            yield* verifyActive;
            const prior = (yield* select)[0];
            if (
              prior !== undefined &&
              (prior.thread_id !== existing?.thread_id ||
                shell === null ||
                (shell.deletedAt === null && shell.archivedAt === null))
            ) {
              if (
                prior.initial_message_key === input.initialMessage?.clientRequestId &&
                prior.initial_message_text !== input.initialMessage?.text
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
              initial_message_text = ${input.initialMessage.text}
            WHERE thread_id = ${prior.thread_id} AND initial_message_key IS NULL
          `;
                return {
                  slot: {
                    ...prior,
                    initial_message_key: input.initialMessage.clientRequestId,
                    initial_message_text: input.initialMessage.text,
                  },
                  reused: true,
                };
              }
              return { slot: prior, reused: true };
            }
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
              launchModelJson: launchModel,
            });
            const messageKey = input.initialMessage?.clientRequestId ?? null;
            const messageText = input.initialMessage?.text ?? null;
            yield* sql`
        INSERT INTO suite_frontstage_slots (suite_context_id, environment_id, actor, member_key, generation,
          thread_id, can_read_project_files, launch_model_json, initial_message_key, initial_message_text)
        VALUES (${context.suiteContextId}, ${actor.environmentId}, ${actor.actor}, ${seat.memberKey}, ${generation},
          ${threadId}, ${actor.canReadProjectFiles ? 1 : 0}, ${launchModel}, ${messageKey}, ${messageText})
      `;
            return {
              slot: {
                generation,
                thread_id: threadId,
                launch_model_json: launchModel,
                initial_message_key: messageKey,
                initial_message_text: messageText,
              },
              reused: false,
            };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));

      const { slot, reused } = claim;
      const threadId = ThreadId.make(slot.thread_id);
      const commandId = CommandId.make(slot.thread_id);
      const model = decodeModel(slot.launch_model_json);
      if (Option.isNone(model)) return yield* Effect.fail(storage);
      const outbox = yield* bindings.getOutbox(slot.thread_id).pipe(Effect.mapError(() => storage));
      if (outbox === null) return yield* Effect.fail(storage);
      const initialText =
        input.initialMessage?.clientRequestId === slot.initial_message_key
          ? slot.initial_message_text
          : null;
      let native = yield* readShell(slot.thread_id);
      if (outbox.state !== "sent") {
        if (native === null || (dedicatedWorktree && native.worktreePath === null)) {
          // Keep the launch payload identical for a 0-Run open and a racing first-message open.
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
              workspaceStrategy: dedicatedWorktree
                ? suiteWorktreeStrategy(threadId)
                : { type: "root" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.provideService(SuiteV2LaunchAuthority, { threadId, commandId }),
              Effect.mapError(() => storage),
            );
          native = yield* readShell(slot.thread_id);
        }
      }
      if (native === null) return yield* Effect.fail(storage);
      if (dedicatedWorktree) {
        yield* executionPolicy
          .validateWorkspace(threadId)
          .pipe(Effect.mapError((error) => failure("incompatible", error.message)));
      }
      if (outbox.state !== "sent") {
        yield* bindings
          .markSent(slot.thread_id, native.latestRunId)
          .pipe(Effect.mapError(() => storage));
      }
      if (initialText !== null) {
        const current = yield* readShell(slot.thread_id);
        if (current === null) return yield* Effect.fail(storage);
        if (current.latestRunId === null) {
          yield* contexts.assertRequiredReferencesAvailable(context, seat.memberKey, actor);
          yield* threads
            .dispatch({
              type: "message.dispatch",
              threadId,
              commandId: CommandId.make(slot.thread_id + ":first"),
              messageId: MessageId.make(slot.thread_id + ":first"),
              text: initialText,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            })
            .pipe(Effect.mapError(() => storage));
        }
      }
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
      }>`
      SELECT suite_context_id, member_key, actor, environment_id, NULL AS parent_thread_id
      FROM suite_frontstage_slots WHERE thread_id = ${threadId}
      UNION ALL
      SELECT suite_context_id, member_key, actor, environment_id, parent_thread_id
      FROM suite_v2_delegations WHERE child_thread_id = ${threadId} AND state <> 'failed'
    `.pipe(Effect.mapError(() => storage));
      if (
        slot === undefined ||
        actor?.actor !== slot.actor ||
        actor.environmentId !== slot.environment_id
      ) {
        return yield* Effect.fail(missing);
      }
      const context = yield* contexts.authorizeOpenMember(slot.suite_context_id, actor);
      const config = context.snapshot.configuration;
      const seat = [config.coordinator, ...config.specialists].find(
        (member) => member.memberKey === slot.member_key,
      );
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
        binding.projectId !== context.projectId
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
        entryKind:
          slot.parent_thread_id !== null
            ? "delegated-child"
            : seat.roleType === "coordinator"
              ? "coordinator-root"
              : "direct-member-root",
      } satisfies NonNullable<LinxThreadBinding["suite"]>;
    });
    return SuiteMemberService.of({ open, getBinding });
  }),
);
