// @effect-diagnostics nodeBuiltinImport:off - immutable review target and request identities use SHA-256.
import * as NodeCrypto from "node:crypto";
import type { LinxFailure, LinxSuiteV2Configuration } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import type { ResolvedSuiteContext } from "./SuiteContextService.ts";

export type SuiteGateAction = "publish" | "handoff";

export interface SuiteGateTarget {
  readonly refId: string;
  readonly version: string;
  readonly sha256: string;
  readonly producerMemberKey: string;
  readonly producerExpertId: string;
  readonly producerThreadId: string;
}

export interface SuiteGateReviewer {
  readonly actor: string;
  readonly memberKey: string;
  readonly expertId: string;
  readonly threadId: string;
  readonly runId: string;
}

export interface SuiteGateReceipt {
  readonly receiptId: string;
  readonly gateId: string;
  readonly action: SuiteGateAction;
  readonly decision: "pass";
  readonly previousReceiptId: string | null;
  readonly issuedAt: string;
  readonly revokedAt: string | null;
}

interface ReceiptRow {
  readonly receipt_id: string;
  readonly suite_context_id: string;
  readonly suite_snapshot_id: string;
  readonly gate_id: string;
  readonly action: SuiteGateAction;
  readonly decision: "pass";
  readonly producer_member_key: string;
  readonly position: number;
  readonly target_json: string;
  readonly evidence_json: string;
  readonly previous_receipt_id: string | null;
  readonly issuer_actor: string;
  readonly issuer_member_key: string;
  readonly issuer_expert_id: string;
  readonly issuer_thread_id: string;
  readonly issuer_run_id: string;
  readonly request_hash: string;
  readonly issued_at: string;
  readonly revoked_at: string | null;
}

type Gate = LinxSuiteV2Configuration["gates"][number];
type CanReview = (reviewer: SuiteGateReviewer) => Effect.Effect<boolean>;

interface IssueInput {
  readonly context: ResolvedSuiteContext;
  readonly reviewer: SuiteGateReviewer;
  readonly canReviewProject: boolean;
  readonly canReview: CanReview;
  readonly gateId: string;
  readonly targets: ReadonlyArray<SuiteGateTarget>;
  readonly evidenceKinds: ReadonlyArray<string>;
  readonly previousReceiptIds: ReadonlyArray<string>;
  readonly clientRequestId: string;
}

interface RevokeInput {
  readonly context: ResolvedSuiteContext;
  readonly reviewer: SuiteGateReviewer;
  readonly canReviewProject: boolean;
  readonly receiptId: string;
}

interface ApprovalInput {
  readonly context: ResolvedSuiteContext;
  readonly action: SuiteGateAction;
  readonly targets: ReadonlyArray<SuiteGateTarget>;
  readonly receiptIds: ReadonlyArray<string>;
  readonly canReview: CanReview;
}

export class SuiteGateStore extends Context.Service<
  SuiteGateStore,
  {
    /** Targets are resolved from immutable, authorized server records by the caller. */
    readonly issue: (input: IssueInput) => Effect.Effect<SuiteGateReceipt, LinxFailure>;
    readonly revoke: (input: RevokeInput) => Effect.Effect<void, LinxFailure>;
    /** Project the longest currently authorized prefix, never a publication grant. */
    readonly reviewDraft: (
      context: ResolvedSuiteContext,
      target: SuiteGateTarget,
      canReview: CanReview,
    ) => Effect.Effect<
      ReadonlyArray<{ gateId: string; reviewerMemberKey: string; receiptId: string | null }>,
      LinxFailure
    >;
    /** Run in the same Linx SQL transaction as the protected action's commit. */
    readonly assertApproved: (input: ApprovalInput) => Effect.Effect<void, LinxFailure>;
  }
>()("t3/linx/suite/SuiteGateStore") {}

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const invalidTargets = failure("invalid_request", "The review targets are invalid.");
const unavailable = failure(
  "dependency_missing",
  "The required Suite gate approval is unavailable.",
);
const forbidden = failure("forbidden", "Current project review authorization is required.");
const storage = failure("launch_failed", "The Suite gate receipt could not be read or saved.");

const reviewerFrom = (row: ReceiptRow): SuiteGateReviewer => ({
  actor: row.issuer_actor,
  memberKey: row.issuer_member_key,
  expertId: row.issuer_expert_id,
  threadId: row.issuer_thread_id,
  runId: row.issuer_run_id,
});

const receiptFrom = (row: ReceiptRow): SuiteGateReceipt => ({
  receiptId: row.receipt_id,
  gateId: row.gate_id,
  action: row.action,
  decision: row.decision,
  previousReceiptId: row.previous_receipt_id,
  issuedAt: row.issued_at,
  revokedAt: row.revoked_at,
});

const scopedGateRows = (
  context: ResolvedSuiteContext,
  action: SuiteGateAction,
  memberKey: string,
) =>
  context.snapshot.configuration.gates.filter(
    (gate) => gate.action === action && gate.producerMemberKey === memberKey,
  );

const frozenExpert = (context: ResolvedSuiteContext, memberKey: string) =>
  context.snapshot.resolvedSeats.find((seat) => seat.memberKey === memberKey)?.expertId;

const canonicalTargetSet = (targets: ReadonlyArray<SuiteGateTarget>) =>
  canonicalExpertV2Json(
    targets
      .map(({ refId, version, sha256, producerMemberKey, producerExpertId, producerThreadId }) =>
        canonicalExpertV2Json([
          refId,
          version,
          sha256,
          producerMemberKey,
          producerExpertId,
          producerThreadId,
        ]),
      )
      .sort(),
  );

const evidenceSet = (kinds: ReadonlyArray<string>) => canonicalExpertV2Json([...kinds].sort());

const targetGroups = Effect.fn("SuiteGate.targetGroups")(function* (
  context: ResolvedSuiteContext,
  targets: ReadonlyArray<SuiteGateTarget>,
) {
  const seen = new Set<string>();
  const byProducer = new Map<string, SuiteGateTarget[]>();
  for (const target of targets) {
    const key = canonicalExpertV2Json([target.refId, target.version]);
    if (
      target.refId.length === 0 ||
      target.version.length === 0 ||
      !/^[0-9a-f]{64}$/u.test(target.sha256) ||
      seen.has(key) ||
      target.producerThreadId.length === 0 ||
      frozenExpert(context, target.producerMemberKey) !== target.producerExpertId
    )
      return yield* Effect.fail(invalidTargets);
    seen.add(key);
    const group = byProducer.get(target.producerMemberKey);
    if (group === undefined) byProducer.set(target.producerMemberKey, [target]);
    else group.push(target);
  }
  return byProducer;
});

const independentReviewer = (
  context: ResolvedSuiteContext,
  gate: Gate,
  reviewer: SuiteGateReviewer,
  targets: ReadonlyArray<SuiteGateTarget>,
) =>
  reviewer.actor.length > 0 &&
  reviewer.threadId.length > 0 &&
  reviewer.runId.length > 0 &&
  reviewer.memberKey === gate.reviewerMemberKey &&
  frozenExpert(context, reviewer.memberKey) === reviewer.expertId &&
  targets.every(
    (target) =>
      target.producerExpertId !== reviewer.expertId &&
      target.producerThreadId !== reviewer.threadId,
  );

export const layer = Layer.effect(
  SuiteGateStore,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const assertContextOpen = Effect.fn("SuiteGate.assertContextOpen")(function* (
      context: ResolvedSuiteContext,
    ) {
      const [row] = yield* sql<{ valid: number }>`
        SELECT 1 AS valid FROM suite_contexts
        WHERE suite_context_id = ${context.suiteContextId}
          AND suite_snapshot_id = ${context.suiteSnapshotId}
          AND environment_id = ${context.environmentId}
          AND project_id = ${context.projectId}
          AND closed_at IS NULL
      `.pipe(Effect.mapError(() => storage));
      if (row === undefined) return yield* Effect.fail(unavailable);
    });

    const receipt = Effect.fn("SuiteGate.receipt")(function* (id: string) {
      const [row] = yield* sql<ReceiptRow>`
        SELECT * FROM suite_gate_receipts WHERE receipt_id = ${id}
      `.pipe(Effect.mapError(() => storage));
      return row;
    });

    const checkChain = Effect.fn("SuiteGate.checkChain")(function* (
      context: ResolvedSuiteContext,
      gates: ReadonlyArray<Gate>,
      targets: ReadonlyArray<SuiteGateTarget>,
      rows: ReadonlyArray<ReceiptRow>,
      canReview: CanReview,
    ) {
      if (gates.length !== rows.length) return yield* Effect.fail(unavailable);
      const targetJson = canonicalTargetSet(targets);
      const rowsByGate = new Map(rows.map((row) => [row.gate_id, row]));
      if (rowsByGate.size !== gates.length) return yield* Effect.fail(unavailable);
      let previousReceiptId: string | null = null;
      for (const [position, gate] of gates.entries()) {
        const row = rowsByGate.get(gate.gateId);
        if (row === undefined) return yield* Effect.fail(unavailable);
        const reviewer = reviewerFrom(row);
        if (
          row.suite_context_id !== context.suiteContextId ||
          row.suite_snapshot_id !== context.suiteSnapshotId ||
          row.action !== gate.action ||
          row.producer_member_key !== gate.producerMemberKey ||
          row.position !== position ||
          row.previous_receipt_id !== previousReceiptId ||
          row.target_json !== targetJson ||
          row.evidence_json !== evidenceSet(gate.evidenceKinds) ||
          row.decision !== "pass" ||
          row.revoked_at !== null ||
          !independentReviewer(context, gate, reviewer, targets) ||
          !(yield* canReview(reviewer))
        )
          return yield* Effect.fail(unavailable);
        previousReceiptId = row.receipt_id;
      }
      return previousReceiptId;
    });

    const readReceipts = Effect.fn("SuiteGate.readReceipts")(function* (
      ids: ReadonlyArray<string>,
      maximum: number,
    ) {
      if (ids.length > maximum || new Set(ids).size !== ids.length) {
        return yield* Effect.fail(unavailable);
      }
      return yield* Effect.forEach(ids, (id) =>
        receipt(id).pipe(
          Effect.filterOrFail(
            (row) => row !== undefined,
            () => unavailable,
          ),
        ),
      );
    });

    const assertApproved = Effect.fn("SuiteGate.assertApproved")(function* ({
      context,
      action,
      targets,
      receiptIds,
      canReview,
    }: ApprovalInput) {
      yield* assertContextOpen(context);
      const groups = yield* targetGroups(context, targets);
      const applicable = context.snapshot.configuration.gates.filter(
        (gate) => gate.action === action && groups.has(gate.producerMemberKey),
      );
      const rows = yield* readReceipts(receiptIds, applicable.length);
      if (rows.length !== applicable.length) return yield* Effect.fail(unavailable);
      for (const [producer, group] of groups) {
        yield* checkChain(
          context,
          scopedGateRows(context, action, producer),
          group,
          rows.filter((row) => row.producer_member_key === producer),
          canReview,
        );
      }
    });

    const issue = Effect.fn("SuiteGate.issue")(function* ({
      context,
      gateId,
      reviewer,
      canReviewProject,
      canReview,
      targets,
      evidenceKinds,
      previousReceiptIds,
      clientRequestId,
    }: IssueInput) {
      if (!canReviewProject) return yield* Effect.fail(forbidden);
      const gate = context.snapshot.configuration.gates.find((entry) => entry.gateId === gateId);
      if (gate === undefined) return yield* Effect.fail(unavailable);
      const groups = yield* targetGroups(context, targets);
      if (groups.size !== 1 || !groups.has(gate.producerMemberKey)) {
        return yield* Effect.fail(invalidTargets);
      }
      if (!independentReviewer(context, gate, reviewer, targets)) {
        return yield* Effect.fail(forbidden);
      }
      const evidenceJson = evidenceSet(evidenceKinds);
      if (clientRequestId.trim().length === 0 || evidenceJson !== evidenceSet(gate.evidenceKinds)) {
        return yield* Effect.fail(
          failure("invalid_request", "The review request or evidence kinds are invalid."),
        );
      }
      const gates = scopedGateRows(context, gate.action, gate.producerMemberKey);
      const position = gates.indexOf(gate);
      const targetJson = canonicalTargetSet(targets);
      const requestHash = NodeCrypto.createHash("sha256")
        .update(
          canonicalExpertV2Json([
            context.suiteSnapshotId,
            gateId,
            targetJson,
            evidenceJson,
            [...previousReceiptIds].sort(),
          ]),
        )
        .digest("hex");
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertContextOpen(context);
            if (!(yield* canReview(reviewer))) return yield* Effect.fail(forbidden);
            const [existing] = yield* sql<ReceiptRow>`
          SELECT * FROM suite_gate_receipts WHERE suite_context_id = ${context.suiteContextId}
            AND issuer_actor = ${reviewer.actor} AND issuer_thread_id = ${reviewer.threadId}
            AND client_request_id = ${clientRequestId}
        `;
            if (existing !== undefined) {
              if (existing.request_hash !== requestHash) {
                return yield* Effect.fail(
                  failure("idempotency_conflict", "The review request key was reused."),
                );
              }
              return receiptFrom(existing);
            }
            const previous = yield* readReceipts(previousReceiptIds, position);
            const previousReceiptId = yield* checkChain(
              context,
              gates.slice(0, position),
              targets,
              previous,
              canReview,
            );
            const receiptId = `sgate_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
            const issuedAt = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
          INSERT INTO suite_gate_receipts (
            receipt_id, suite_context_id, suite_snapshot_id, gate_id, action, producer_member_key,
            position, target_json, evidence_json, decision, previous_receipt_id, issuer_actor,
            issuer_member_key, issuer_expert_id, issuer_thread_id, issuer_run_id,
            client_request_id, request_hash, issued_at
          ) VALUES (
            ${receiptId}, ${context.suiteContextId}, ${context.suiteSnapshotId}, ${gate.gateId}, ${gate.action},
            ${gate.producerMemberKey}, ${position}, ${targetJson}, ${evidenceJson}, 'pass',
            ${previousReceiptId}, ${reviewer.actor}, ${reviewer.memberKey}, ${reviewer.expertId},
            ${reviewer.threadId}, ${reviewer.runId}, ${clientRequestId}, ${requestHash}, ${issuedAt}
          )
        `;
            return {
              receiptId,
              gateId,
              action: gate.action,
              decision: "pass" as const,
              previousReceiptId,
              issuedAt,
              revokedAt: null,
            };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
    });

    const revoke = Effect.fn("SuiteGate.revoke")(function* ({
      context,
      reviewer,
      canReviewProject,
      receiptId,
    }: RevokeInput) {
      if (!canReviewProject) return yield* Effect.fail(forbidden);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertContextOpen(context);
            const row = yield* receipt(receiptId);
            if (
              row === undefined ||
              row.suite_context_id !== context.suiteContextId ||
              row.suite_snapshot_id !== context.suiteSnapshotId ||
              row.issuer_actor !== reviewer.actor ||
              row.issuer_member_key !== reviewer.memberKey ||
              row.issuer_expert_id !== reviewer.expertId ||
              frozenExpert(context, reviewer.memberKey) !== reviewer.expertId
            )
              return yield* Effect.fail(unavailable);
            const revokedAt = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
          UPDATE suite_gate_receipts
          SET revoked_at = ${revokedAt}, revoked_by_thread_id = ${reviewer.threadId},
              revoked_by_run_id = ${reviewer.runId}
          WHERE receipt_id = ${receiptId} AND revoked_at IS NULL
        `;
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
    });

    const reviewDraft = Effect.fn("SuiteGate.reviewDraft")(function* (
      context: ResolvedSuiteContext,
      target: SuiteGateTarget,
      canReview: CanReview,
    ) {
      const gates = scopedGateRows(context, "publish", target.producerMemberKey);
      const result = gates.map(({ gateId, reviewerMemberKey }) => ({
        gateId,
        reviewerMemberKey,
        receiptId: null as string | null,
      }));
      if (gates.length === 0) return result;
      const candidates = yield* sql<ReceiptRow>`
        SELECT * FROM suite_gate_receipts WHERE suite_context_id = ${context.suiteContextId}
        AND suite_snapshot_id = ${context.suiteSnapshotId} AND action = 'publish'
        AND target_json = ${canonicalTargetSet([target])} AND revoked_at IS NULL
        ORDER BY position DESC, issued_at DESC, receipt_id`.pipe(Effect.mapError(() => storage));
      const byId = new Map(candidates.map((row) => [row.receipt_id, row]));
      for (const tail of candidates) {
        if (tail.position < 0 || tail.position >= gates.length) continue;
        const chain = [tail];
        while (chain.length <= tail.position) {
          const parent = byId.get(chain[0]?.previous_receipt_id ?? "");
          if (!parent || parent.position !== tail.position - chain.length) break;
          chain.unshift(parent);
        }
        if (chain.length !== tail.position + 1) continue;
        if (
          yield* Effect.isSuccess(
            checkChain(context, gates.slice(0, chain.length), [target], chain, canReview),
          )
        ) {
          for (const [i, row] of chain.entries()) result[i]!.receiptId = row.receipt_id;
          break;
        }
      }
      return result;
    });

    return SuiteGateStore.of({ issue, revoke, assertApproved, reviewDraft });
  }),
);
