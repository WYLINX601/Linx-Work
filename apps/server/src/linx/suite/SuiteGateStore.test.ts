import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, type LinxSuiteV2Configuration } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { layer as linxSqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import Migration019 from "../persistence/Migrations/019_SuiteGates.ts";
import type { ResolvedSuiteContext } from "./SuiteContextService.ts";
import {
  layer as gateLayer,
  SuiteGateStore,
  type SuiteGateReviewer,
  type SuiteGateTarget,
} from "./SuiteGateStore.ts";

const lead = {
  roleType: "coordinator",
  memberKey: "lead",
  expertId: "lead-expert",
  expertRevision: 1,
  enabled: true,
  title: "Lead",
  responsibilities: "Review and coordinate",
} as const;
const specialist = (memberKey: string) => ({
  roleType: "specialist" as const,
  memberKey,
  expertId: memberKey + "-expert",
  expertRevision: 1,
  enabled: true,
  title: memberKey,
  responsibilities: "Produce or review deliverables",
});
const product = specialist("product");
const architect = specialist("architect");
const requirementsReview = {
  gateId: "requirements-review",
  action: "publish",
  producerMemberKey: product.memberKey,
  reviewerMemberKey: lead.memberKey,
  evidenceKinds: ["requirements-check"],
} as const;
const architectureReview = {
  gateId: "architecture-review",
  action: "publish",
  producerMemberKey: product.memberKey,
  reviewerMemberKey: architect.memberKey,
  evidenceKinds: ["architecture-check"],
} as const;
const handoffProduct = {
  ...requirementsReview,
  gateId: "handoff-product",
  action: "handoff",
} as const;
const handoffArchitecture = {
  ...handoffProduct,
  gateId: "handoff-architecture",
  producerMemberKey: architect.memberKey,
} as const;
const configuration = {
  name: "Review suite",
  coordinator: lead,
  specialists: [product, architect],
  policy: {
    approval: "never",
    sandbox: "read-only",
    workspaceIsolation: "shared",
    maxActiveDelegations: 1,
  },
  instructions: "",
  gates: [requirementsReview, handoffProduct, architectureReview, handoffArchitecture],
  referenceSelectors: [],
} satisfies LinxSuiteV2Configuration;

const context: ResolvedSuiteContext = {
  suiteContextId: "review-context",
  environmentId: "review-environment",
  ownerActor: "context-author",
  projectId: ProjectId.make("review-project"),
  suiteSnapshotId: "review-snapshot",
  scope: { kind: "project" },
  scopeRoot: "",
  workspaceRoot: "/workspace",
  modelSelection: null,
  contextRevision: 1,
  snapshot: {
    version: 2,
    suiteId: "review-suite",
    suiteRevision: 1,
    configuration,
    resolvedSeats: [lead, product, architect].map((seat) => ({
      memberKey: seat.memberKey,
      expertId: seat.expertId,
      revision: 1,
      snapshotId: "snapshot-" + seat.memberKey,
      contentHash: "0".repeat(64),
      assemblyHash: "1".repeat(64),
    })),
  },
};

const reviewer = (seat: typeof lead | ReturnType<typeof specialist>): SuiteGateReviewer => ({
  actor: "actor-" + seat.memberKey,
  threadId: "thread-" + seat.memberKey,
  runId: "run-" + seat.memberKey,
  memberKey: seat.memberKey,
  expertId: seat.expertId,
});
const productDraft: SuiteGateTarget = {
  refId: "draft-requirements",
  version: "5",
  sha256: "2".repeat(64),
  producerMemberKey: product.memberKey,
  producerExpertId: product.expertId,
  producerThreadId: reviewer(product).threadId,
};
const architectureDraft: SuiteGateTarget = {
  refId: "draft-architecture",
  version: "1",
  sha256: "3".repeat(64),
  producerMemberKey: architect.memberKey,
  producerExpertId: architect.expertId,
  producerThreadId: reviewer(architect).threadId,
};

const canReview = () => Effect.succeed(true);
const publishApproval = {
  context,
  action: "publish",
  targets: [productDraft],
  canReview,
} as const;
const firstIssue = {
  context,
  reviewer: reviewer(lead),
  canReviewProject: true,
  canReview,
  gateId: requirementsReview.gateId,
  targets: [productDraft],
  evidenceKinds: requirementsReview.evidenceKinds,
  previousReceiptIds: [],
  clientRequestId: "first-issue",
};
const secondIssue = {
  ...firstIssue,
  reviewer: reviewer(architect),
  gateId: architectureReview.gateId,
  evidenceKinds: architectureReview.evidenceKinds,
};

const services = gateLayer.pipe(
  Layer.provideMerge(linxSqliteLayer(":memory:")),
  Layer.provide(NodeServices.layer),
);

const setup = Effect.gen(function* () {
  const sql = yield* LinxSqlClient;
  yield* sql`
    CREATE TABLE suite_contexts (
      suite_context_id TEXT PRIMARY KEY, suite_snapshot_id TEXT NOT NULL,
      environment_id TEXT NOT NULL, project_id TEXT NOT NULL, closed_at TEXT
    )
  `;
  yield* sql`
    INSERT INTO suite_contexts (suite_context_id, suite_snapshot_id, environment_id, project_id)
    VALUES (${context.suiteContextId}, ${context.suiteSnapshotId}, ${context.environmentId}, ${context.projectId})
  `;
  yield* sql`
    INSERT INTO suite_contexts (suite_context_id, suite_snapshot_id, environment_id, project_id)
    VALUES ('other-context', ${context.suiteSnapshotId}, ${context.environmentId}, ${context.projectId})
  `;
  yield* Effect.provideService(Migration019, SqlClient.SqlClient, sql);
});

it.effect(
  "orders Gate receipts and binds the chain to the exact Context, action, version and bytes",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const gates = yield* SuiteGateStore;
      const skipped = yield* Effect.flip(gates.issue(secondIssue));
      assert.equal(skipped.code, "dependency_missing");

      const [first, retried] = yield* Effect.all(
        [gates.issue(firstIssue), gates.issue(firstIssue)],
        { concurrency: 2 },
      );
      assert.deepEqual(first, retried);
      assert.equal(first.previousReceiptId, null);

      const second = yield* gates.issue({ ...secondIssue, previousReceiptIds: [first.receiptId] });
      assert.equal(second.previousReceiptId, first.receiptId);
      const receiptIds = [second.receiptId, first.receiptId];
      yield* gates.assertApproved({ ...publishApproval, receiptIds });

      const chain = yield* gates.reviewDraft(context, productDraft, canReview);
      assert.deepEqual(
        chain.map((gate) => gate.receiptId),
        [first.receiptId, second.receiptId],
      );
      const revised = yield* gates.reviewDraft(
        context,
        { ...productDraft, version: "6" },
        canReview,
      );
      assert.deepEqual(
        revised.map((gate) => gate.receiptId),
        [null, null],
      );
      const rejectedTargets = [
        [{ ...productDraft, version: "6" }],
        [{ ...productDraft, sha256: "4".repeat(64) }],
        [productDraft, { ...productDraft, refId: "extra-draft" }],
      ];
      for (const targets of rejectedTargets) {
        const rejected = yield* Effect.flip(
          gates.assertApproved({ ...publishApproval, targets, receiptIds }),
        );
        assert.equal(rejected.code, "dependency_missing");
      }
      const replayOtherVersion = yield* Effect.flip(
        gates.issue({
          ...firstIssue,
          targets: [{ ...productDraft, version: "6" }],
        }),
      );
      assert.equal(replayOtherVersion.code, "idempotency_conflict");
      const otherContext = yield* Effect.flip(
        gates.assertApproved({
          ...publishApproval,
          context: { ...context, suiteContextId: "other-context" },
          receiptIds,
        }),
      );
      assert.equal(otherContext.code, "dependency_missing");
      const wrongAction = yield* Effect.flip(
        gates.assertApproved({
          ...publishApproval,
          action: "handoff",
          receiptIds: [first.receiptId],
        }),
      );
      assert.equal(wrongAction.code, "dependency_missing");
    }).pipe(Effect.provide(services)),
);

it.effect(
  "requires current competent reviewer and propagation of revocation to dependent gates",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const gates = yield* SuiteGateStore;

      const missingScope = yield* Effect.flip(
        gates.issue({ ...firstIssue, canReviewProject: false }),
      );
      assert.equal(missingScope.code, "forbidden");
      const producerThread = yield* Effect.flip(
        gates.issue({
          ...firstIssue,
          reviewer: { ...firstIssue.reviewer, threadId: productDraft.producerThreadId },
        }),
      );
      assert.equal(producerThread.code, "forbidden");
      const producerExpert = yield* Effect.flip(
        gates.issue({
          ...firstIssue,
          reviewer: { ...firstIssue.reviewer, expertId: productDraft.producerExpertId },
        }),
      );
      assert.equal(producerExpert.code, "forbidden");
      const invalidEvidence = yield* Effect.flip(gates.issue({ ...firstIssue, evidenceKinds: [] }));
      assert.equal(invalidEvidence.code, "invalid_request");

      const first = yield* gates.issue(firstIssue);
      const reviewerStillAllowed = (identity: SuiteGateReviewer) =>
        Effect.succeed(identity.actor !== firstIssue.reviewer.actor);
      const withPredecessor = { ...secondIssue, previousReceiptIds: [first.receiptId] };
      assert.equal(
        (yield* Effect.flip(gates.issue({ ...withPredecessor, canReview: reviewerStillAllowed })))
          .code,
        "dependency_missing",
      );
      const second = yield* gates.issue(withPredecessor);
      const approval = { ...publishApproval, receiptIds: [first.receiptId, second.receiptId] };
      assert.equal(
        (yield* Effect.flip(gates.assertApproved({ ...approval, canReview: reviewerStillAllowed })))
          .code,
        "dependency_missing",
      );
      const revokeInput = {
        context,
        canReviewProject: true,
        reviewer: firstIssue.reviewer,
        receiptId: first.receiptId,
      };
      assert.equal(
        (yield* Effect.flip(gates.revoke({ ...revokeInput, reviewer: secondIssue.reviewer }))).code,
        "dependency_missing",
      );
      yield* gates.revoke(revokeInput);
      yield* gates.revoke(revokeInput);
      assert.equal((yield* Effect.flip(gates.assertApproved(approval))).code, "dependency_missing");
      const revoked = yield* gates.reviewDraft(context, productDraft, canReview);
      assert.deepEqual(
        revoked.map((gate) => gate.receiptId),
        [null, null],
      );
      const retryRevoked = yield* gates.issue(firstIssue);
      assert.equal(retryRevoked.receiptId, first.receiptId);
      assert.isNotNull(retryRevoked.revokedAt);
    }).pipe(Effect.provide(services)),
);

it.effect("checks the original producer of each forwarded artifact", () =>
  Effect.gen(function* () {
    yield* setup;
    const gates = yield* SuiteGateStore;
    const issue = {
      ...firstIssue,
      gateId: handoffProduct.gateId,
      evidenceKinds: handoffProduct.evidenceKinds,
    };
    const first = yield* gates.issue(issue);
    const second = yield* gates.issue({
      ...issue,
      clientRequestId: "handoff-second",
      gateId: handoffArchitecture.gateId,
      targets: [architectureDraft],
    });
    const approval = {
      ...publishApproval,
      action: "handoff" as const,
      targets: [architectureDraft, productDraft],
    };
    const missingOne = yield* Effect.flip(
      gates.assertApproved({
        ...approval,
        receiptIds: [first.receiptId],
      }),
    );
    assert.equal(missingOne.code, "dependency_missing");
    yield* gates.assertApproved({ ...approval, receiptIds: [first.receiptId, second.receiptId] });

    const sql = yield* LinxSqlClient;
    yield* sql`UPDATE suite_contexts SET closed_at = 'closed' WHERE suite_context_id = ${context.suiteContextId}`;
    const closed = yield* Effect.flip(
      gates.assertApproved({
        ...approval,
        receiptIds: [first.receiptId, second.receiptId],
      }),
    );
    assert.equal(closed.code, "dependency_missing");
  }).pipe(Effect.provide(services)),
);
