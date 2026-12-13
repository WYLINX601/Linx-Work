// @effect-diagnostics nodeBuiltinImport:off - publication receipts use server-generated identifiers.
import * as NodeCrypto from "node:crypto";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type LinxConfirmSuiteDecisionInput,
  type LinxFailure,
  type LinxDraftReviewInput,
  type LinxDraftReview,
  type LinxPublishSuiteArtifactInput,
  type LinxSuiteArtifact,
  type LinxSuiteDecisionConfirmation,
  type LinxSuiteProjectIndex,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SessionStore } from "../../auth/SessionStore.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import {
  SuiteContextService,
  type ResolvedSuiteContext,
  type SuiteContextActor,
} from "./SuiteContextService.ts";
import { SuiteDraftStore, type SuiteDraft } from "./SuiteDraftStore.ts";
import { SuiteGateStore, type SuiteGateReviewer, type SuiteGateTarget } from "./SuiteGateStore.ts";
import { SuiteProjectIndexRefresh } from "./SuiteProjectIndexRefresh.ts";

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const unavailable = failure("not_found", "The Suite artifact is unavailable.");
const forbidden = failure("forbidden", "Current project publishing authorization is required.");
const storage = failure("launch_failed", "The Suite publication could not be read or saved.");
const conflict = failure("idempotency_conflict", "The publication request key was reused.");
const stale = failure("revision_conflict", "The Suite Context revision changed.");

export const draftGateTarget = (draft: SuiteDraft): SuiteGateTarget => ({
  refId: draft.draftId,
  version: draft.draftId,
  sha256: draft.sha256,
  producerMemberKey: draft.producerMemberKey,
  producerExpertId: draft.producerExpertId,
  producerThreadId: draft.producerThreadId,
});

export class SuiteArtifactService extends Context.Service<
  SuiteArtifactService,
  {
    readonly reviewDraft: (
      input: LinxDraftReviewInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxDraftReview, LinxFailure>;
    readonly listProjectIndex: (
      projectId: ProjectId,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxSuiteProjectIndex, LinxFailure>;
    readonly canReview: (
      context: ResolvedSuiteContext,
      reviewer: SuiteGateReviewer,
    ) => Effect.Effect<boolean>;
    readonly confirmDecision: (
      input: LinxConfirmSuiteDecisionInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxSuiteDecisionConfirmation, LinxFailure>;
    readonly publish: (
      input: LinxPublishSuiteArtifactInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxSuiteArtifact, LinxFailure>;
  }
>()("t3/linx/suite/SuiteArtifactService") {}

interface ConfirmationRow {
  readonly confirmation_id: string;
  readonly actor: string;
  readonly draft_id: string;
  readonly sha256: string;
  readonly document_path: string;
  readonly fact_scope: string;
}

interface VersionRow {
  readonly ref_id: string;
  readonly version: number;
  readonly context_revision: number;
  readonly request_hash: string;
  readonly sha256: string;
  readonly confirmation_id: string | null;
}

const artifact = (row: VersionRow) => ({
  refId: row.ref_id,
  version: String(row.version),
  sha256: row.sha256,
  contextRevision: row.context_revision,
});

const decodeReaders = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(Schema.Array(Schema.String))),
);

export const layer = Layer.effect(
  SuiteArtifactService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const contexts = yield* SuiteContextService;
    const drafts = yield* SuiteDraftStore;
    const gates = yield* SuiteGateStore;
    const sessions = yield* SessionStore;
    const index = yield* SuiteProjectIndexRefresh;

    const activeReader = Effect.fn("SuiteArtifact.activeReader")(function* (
      environmentId: string,
      actor: string,
    ) {
      const session = (yield* sessions.listActive().pipe(Effect.mapError(() => storage))).find(
        (entry) => entry.sessionId === actor,
      );
      const permissions = session?.permissions ?? session?.scopes;
      return {
        environmentId,
        actor,
        canReadProjectFiles:
          permissions?.includes(AuthOrchestrationOperateScope) === true &&
          permissions.includes(AuthFilesystemReadScope),
      };
    });

    const canReview = (context: ResolvedSuiteContext, reviewer: SuiteGateReviewer) =>
      activeReader(context.environmentId, reviewer.actor).pipe(
        Effect.flatMap((reader) => contexts.canReview(context, reader, reviewer.memberKey)),
        Effect.orElseSucceed(() => false),
      );

    const reviewDraft = Effect.fn("SuiteArtifact.reviewDraft")(function* (
      input: LinxDraftReviewInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(unavailable);
      const context = yield* contexts.authorizeOpenMember(input.suiteContextId, actor);
      if (context.scope.kind !== "scratch" && actor.canReadProjectFiles !== true) {
        return yield* Effect.fail(unavailable);
      }
      const canPublish = yield* contexts.canPublish(context, actor);
      const canConfirm =
        input.decision !== undefined &&
        (yield* contexts.isDecisionOwner(context, actor, input.decision));
      // Discovery is private to the producer and thread. Owners and publishers can open a shared ID.
      const rows = yield* sql<{ draftId: string; title: string; publishedVersion: number | null }>`
        SELECT draft_id AS draftId, title, (
          SELECT max(v.version) FROM suite_artifact_versions v WHERE v.draft_id = suite_drafts.draft_id
          AND v.publisher_actor = ${actor.actor} AND v.suite_context_id = suite_drafts.suite_context_id
        ) AS publishedVersion FROM suite_drafts
        WHERE environment_id = ${actor.environmentId} AND project_id = ${context.projectId}
        AND suite_context_id = ${context.suiteContextId} AND suite_snapshot_id = ${context.suiteSnapshotId}
        AND producer_thread_id = ${input.threadId} AND producer_actor = ${actor.actor}
        ORDER BY created_at DESC, rowid DESC LIMIT 50`.pipe(Effect.mapError(() => storage));
      const base = {
        contextRevision: context.contextRevision,
        canPublish,
        canConfirm,
        drafts: rows,
      };
      if (input.draftId === undefined) return { ...base, selected: null, confirmationId: null };
      const draft = yield* drafts.read(input.draftId, {
        context,
        actor,
        access: canPublish
          ? { kind: "publish", canWriteProjectFiles: true }
          : canConfirm
            ? { kind: "decision-owner", allowed: true }
            : { kind: "producer", threadId: input.threadId },
      });
      const gateList = yield* gates.reviewDraft(context, draftGateTarget(draft), (reviewer) =>
        canReview(context, reviewer),
      );
      let confirmationId: string | null = null;
      if (
        input.decision !== undefined &&
        (canConfirm ||
          (canPublish &&
            (yield* contexts.canReadDecisionDocument(context, actor, input.decision.documentPath))))
      ) {
        const confirmations = yield* sql<ConfirmationRow>`
          SELECT * FROM suite_decision_confirmations WHERE suite_context_id = ${context.suiteContextId}
          AND draft_id = ${draft.draftId} AND sha256 = ${draft.sha256} AND document_path = ${input.decision.documentPath}
          AND fact_scope = ${input.decision.factScope} ORDER BY created_at DESC`.pipe(
          Effect.mapError(() => storage),
        );
        for (const row of confirmations) {
          if (
            yield* contexts.isDecisionOwner(
              context,
              yield* activeReader(context.environmentId, row.actor),
              input.decision,
            )
          ) {
            confirmationId = row.confirmation_id;
            break;
          }
        }
      }
      return {
        ...base,
        confirmationId,
        selected: {
          draftId: draft.draftId,
          title: draft.title,
          producerMemberKey: draft.producerMemberKey,
          kind: draft.kind,
          content: draft.content,
          gates: gateList,
        },
      };
    });

    const confirmDecision = Effect.fn("SuiteArtifact.confirmDecision")(function* (
      input: LinxConfirmSuiteDecisionInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(unavailable);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const context = yield* contexts.authorizeOpenMember(input.suiteContextId, actor);
            const owner = yield* contexts.isDecisionOwner(context, actor, input.target);
            if (!owner) return yield* Effect.fail(unavailable);
            const draft = yield* drafts.read(input.draftId, {
              context,
              actor,
              access: { kind: "decision-owner", allowed: owner },
            });
            const [prior] = yield* sql<ConfirmationRow>`
        SELECT * FROM suite_decision_confirmations WHERE suite_context_id = ${input.suiteContextId}
          AND actor = ${actor.actor} AND client_request_id = ${input.clientRequestId}
      `;
            if (prior !== undefined) {
              if (
                prior.draft_id !== input.draftId ||
                prior.sha256 !== draft.sha256 ||
                prior.document_path !== input.target.documentPath ||
                prior.fact_scope !== input.target.factScope
              )
                return yield* Effect.fail(conflict);
              return { confirmationId: prior.confirmation_id };
            }
            const confirmationId = "sowner_" + NodeCrypto.randomUUID().replaceAll("-", "");
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
        INSERT INTO suite_decision_confirmations
          (confirmation_id, suite_context_id, actor, client_request_id, draft_id, sha256, document_path, fact_scope, created_at)
        VALUES (${confirmationId}, ${context.suiteContextId}, ${actor.actor}, ${input.clientRequestId},
          ${draft.draftId}, ${draft.sha256}, ${input.target.documentPath}, ${input.target.factScope}, ${now})
      `;
            return { confirmationId };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
    });

    const publish = Effect.fn("SuiteArtifact.publish")(function* (
      input: LinxPublishSuiteArtifactInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(forbidden);
      const requestHash = NodeCrypto.createHash("sha256")
        .update(canonicalExpertV2Json(input))
        .digest("hex");
      const published = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const context = yield* contexts.authorizeOpenMember(input.suiteContextId, actor);
            const canWriteProjectFiles = yield* contexts.canPublish(context, actor);
            if (!canWriteProjectFiles) return yield* Effect.fail(forbidden);
            const [prior] = yield* sql<VersionRow>`
        SELECT * FROM suite_artifact_versions
        WHERE suite_context_id = ${context.suiteContextId}
          AND publisher_actor = ${actor.actor} AND client_request_id = ${input.clientRequestId}
      `;
            if (prior !== undefined) {
              if (prior.request_hash !== requestHash) return yield* Effect.fail(conflict);
              return { artifact: artifact(prior), context };
            }
            if (input.expectedContextRevision !== context.contextRevision)
              return yield* Effect.fail(stale);
            const draft = yield* drafts.read(input.draftId, {
              context,
              actor,
              access: { kind: "publish", canWriteProjectFiles },
            });
            yield* gates.assertApproved({
              context,
              action: "publish",
              targets: [draftGateTarget(draft)],
              receiptIds: input.gateReceiptIds,
              canReview: (reviewer) => canReview(context, reviewer),
            });

            const [last] = yield* sql<VersionRow>`
        SELECT * FROM suite_artifact_versions
        WHERE suite_context_id = ${context.suiteContextId} AND ref_id = ${input.refId}
        ORDER BY version DESC LIMIT 1
      `;
            const decision = input.target.kind === "decision" ? input.target : null;
            const confirmationId = decision?.confirmationId ?? null;
            if (
              last !== undefined &&
              (last.confirmation_id === null) !== (confirmationId === null)
            ) {
              return yield* Effect.fail(stale);
            }
            if (decision !== null) {
              const [confirmation] = yield* sql<ConfirmationRow>`
          SELECT * FROM suite_decision_confirmations
          WHERE confirmation_id = ${decision.confirmationId} AND suite_context_id = ${context.suiteContextId}
        `;
              if (
                confirmation === undefined ||
                confirmation.draft_id !== draft.draftId ||
                confirmation.sha256 !== draft.sha256 ||
                confirmation.document_path !== decision.documentPath ||
                confirmation.fact_scope !== decision.factScope
              )
                return yield* Effect.fail(unavailable);
              const owner = yield* activeReader(context.environmentId, confirmation.actor);
              if (!(yield* contexts.isDecisionOwner(context, owner, decision)))
                return yield* Effect.fail(unavailable);
              const documentKey = decision.documentPath.normalize("NFC").toLowerCase();
              yield* sql`
                INSERT INTO suite_authoritative_decisions
                  (environment_id, project_id, document_key, fact_scope, suite_context_id, ref_id)
                VALUES (${context.environmentId}, ${context.projectId}, ${documentKey}, ${decision.factScope},
                  ${context.suiteContextId}, ${input.refId})
                ON CONFLICT (environment_id, project_id, document_key, fact_scope) DO NOTHING
              `;
              const [authority] = yield* sql<{ suite_context_id: string; ref_id: string }>`
                SELECT suite_context_id, ref_id FROM suite_authoritative_decisions
                WHERE environment_id = ${context.environmentId} AND project_id = ${context.projectId}
                  AND document_key = ${documentKey} AND fact_scope = ${decision.factScope}
              `;
              if (
                authority?.suite_context_id !== context.suiteContextId ||
                authority.ref_id !== input.refId
              ) {
                return yield* Effect.fail(stale);
              }
              if (last?.confirmation_id != null) {
                const [original] = yield* sql<ConfirmationRow>`
            SELECT * FROM suite_decision_confirmations WHERE confirmation_id = ${last.confirmation_id}
          `;
                if (
                  original?.document_path !== decision.documentPath ||
                  original.fact_scope !== decision.factScope
                ) {
                  return yield* Effect.fail(stale);
                }
              }
            }
            const version = (last?.version ?? 0) + 1;
            const now = DateTime.formatIso(yield* DateTime.now);
            const updated = yield* sql`
        UPDATE suite_contexts SET context_revision = context_revision + 1
        WHERE suite_context_id = ${context.suiteContextId}
          AND context_revision = ${input.expectedContextRevision} AND closed_at IS NULL
        RETURNING context_revision
      `;
            if (updated.length !== 1) return yield* Effect.fail(stale);
            if (last === undefined) {
              const registered = yield* sql`
          INSERT INTO suite_context_references
            (suite_context_id, selector_key, relative_path, version_policy, required_for_json, available)
          VALUES (${context.suiteContextId}, ${input.refId}, '', 'follow', '[]', 1)
          ON CONFLICT (suite_context_id, selector_key) DO NOTHING
          RETURNING selector_key
        `;
              if (registered.length !== 1) return yield* Effect.fail(stale);
            }
            const contextRevision = input.expectedContextRevision + 1;
            yield* sql`
        INSERT INTO suite_artifact_versions
          (suite_context_id, ref_id, version, context_revision, draft_id, sha256, resource_path,
           producer_member_key, producer_expert_id, producer_thread_id, publisher_actor, client_request_id,
           request_hash, gate_receipt_ids_json, readers_json, confirmation_id, created_at)
        VALUES (${context.suiteContextId}, ${input.refId}, ${version}, ${contextRevision}, ${draft.draftId},
          ${draft.sha256}, ${draft.resourcePath}, ${draft.producerMemberKey}, ${draft.producerExpertId},
          ${draft.producerThreadId}, ${actor.actor}, ${input.clientRequestId}, ${requestHash},
          ${canonicalExpertV2Json(input.gateReceiptIds)}, ${canonicalExpertV2Json(input.readers)},
          ${confirmationId}, ${now})
      `;
            yield* index.enqueue(context.environmentId, context.projectId);
            return {
              artifact: {
                refId: input.refId,
                version: String(version),
                sha256: draft.sha256,
                contextRevision,
              },
              context,
            };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
      yield* index.refreshProject(published.context.environmentId, published.context.projectId);
      return published.artifact;
    });

    // The project index is a live projection over the durable publication records.
    // Only the latest version per Context reference participates in discovery.
    const listProjectIndex = Effect.fn("SuiteArtifact.listProjectIndex")(function* (
      projectId: ProjectId,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor?.canReadProjectFiles !== true) return yield* Effect.fail(unavailable);
      const rows = yield* sql<
        VersionRow & {
          suite_context_id: string;
          title: string;
          readers_json: string;
          document_path: string | null;
        }
      >`
        SELECT version.*, draft.title, owner.document_path FROM suite_artifact_versions AS version
        JOIN suite_contexts AS context ON context.suite_context_id = version.suite_context_id
        JOIN suite_drafts AS draft ON draft.draft_id = version.draft_id
        LEFT JOIN suite_decision_confirmations AS owner ON owner.confirmation_id = version.confirmation_id
        WHERE context.environment_id = ${actor.environmentId}
          AND context.project_id = ${projectId} AND context.closed_at IS NULL
          AND version.version = (
            SELECT MAX(latest.version) FROM suite_artifact_versions AS latest
            WHERE latest.suite_context_id = version.suite_context_id AND latest.ref_id = version.ref_id
          )
        ORDER BY version.created_at DESC, version.suite_context_id, version.ref_id
      `.pipe(Effect.mapError(() => storage));
      const visibleContexts = new Map<string, ResolvedSuiteContext>();
      for (const id of new Set(rows.map(({ suite_context_id }) => suite_context_id))) {
        const context = yield* contexts.authorizeOpenMember(id, actor).pipe(Effect.option);
        if (Option.isSome(context)) visibleContexts.set(id, context.value);
      }
      const entries = [];
      for (const row of rows) {
        const context = visibleContexts.get(row.suite_context_id);
        const readers = decodeReaders(row.readers_json);
        if (
          context === undefined ||
          Option.isNone(readers) ||
          (readers.value !== null && !readers.value.includes(actor.actor))
        )
          continue;
        if (
          row.confirmation_id !== null &&
          (row.document_path === null ||
            !(yield* contexts
              .canReadDecisionDocument(context, actor, row.document_path)
              .pipe(Effect.orElseSucceed(() => false))))
        )
          continue;
        entries.push({
          ...artifact(row),
          suiteContextId: row.suite_context_id,
          title: row.title,
          kind: row.confirmation_id === null ? ("artifact" as const) : ("decision" as const),
        });
      }
      return { entries };
    });

    return SuiteArtifactService.of({
      reviewDraft,
      listProjectIndex,
      canReview,
      confirmDecision,
      publish,
    });
  }),
);
