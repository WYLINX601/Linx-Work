// @effect-diagnostics nodeBuiltinImport:off - tests create an isolated temporary resource store.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { SessionStore } from "../../auth/SessionStore.ts";
import { layer as artifactLayer, SuiteArtifactService } from "./SuiteArtifactService.ts";
import { layer as gateLayer } from "./SuiteGateStore.ts";
import { SuiteProjectIndexRefresh } from "./SuiteProjectIndexRefresh.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { layer as resourceLayer } from "../persistence/LinxResourceStore.ts";
import { layer as sqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import {
  SuiteContextService,
  type ResolvedSuiteContext,
  type SuiteContextActor,
} from "./SuiteContextService.ts";
import {
  SUITE_DRAFT_MAX_BYTES,
  SuiteDraftStore,
  layer,
  type SuiteDraftCaller,
} from "./SuiteDraftStore.ts";

const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const environmentId = "environment-a";
const projectId = ProjectId.make("project-a");
const threadId = ThreadId.make("linx:suite:v2:member:producer");
const otherThreadId = ThreadId.make("linx:suite:v2:child:same-seat");
const stamp = "2026-12-11T00:00:00.000Z";
const actor = { environmentId, actor: "owner-a", canReadProjectFiles: true };
const reviewer = { ...actor, actor: "reviewer-a" };

const makeContext = (writable: boolean): ResolvedSuiteContext => ({
  suiteContextId: "context-a",
  environmentId,
  projectId,
  ownerActor: actor.actor,
  suiteSnapshotId: "snapshot-a",
  scope: { kind: "project" },
  scopeRoot: "",
  workspaceRoot: "/work/project",
  modelSelection: null,
  contextRevision: 1,
  snapshot: {
    version: 2,
    suiteId: "suite-a",
    suiteRevision: 1,
    configuration: {
      name: "Draft test Suite",
      coordinator: {
        memberKey: "reviewer",
        expertId: "expert-audit",
        expertRevision: 1,
        title: "Reviewer",
        roleType: "coordinator",
        enabled: true,
        responsibilities: "Review",
      },
      specialists: [
        {
          memberKey: "writer",
          expertId: "expert-write",
          expertRevision: 1,
          title: "Producer",
          roleType: "specialist",
          enabled: true,
          responsibilities: "Draft",
        },
      ],
      instructions: "",
      referenceSelectors: [],
      gates: [
        {
          gateId: "publish-a",
          action: "publish",
          producerMemberKey: "writer",
          reviewerMemberKey: "reviewer",
          evidenceKinds: ["acceptance"],
        },
      ],
      policy: {
        maxActiveDelegations: 1,
        sandbox: writable ? "workspace-write" : "read-only",
        workspaceIsolation: writable ? "worktree" : "shared",
        approval: "never",
      },
    },
    resolvedSeats: [
      {
        memberKey: "writer",
        expertId: "expert-write",
        revision: 1,
        snapshotId: "expert-snapshot-a",
        contentHash: "a".repeat(64),
        assemblyHash: "b".repeat(64),
      },
    ],
  },
});

const inline = {
  clientRequestId: "candidate",
  title: "Requirements",
  source: { kind: "inline", text: "\uFEFF需求 draft" },
} as const;

const fixture = <A, E>(
  writable: boolean,
  run: (fixture: {
    readonly caller: SuiteDraftCaller;
    readonly other: SuiteDraftCaller;
    readonly tempRoot: string;
    readonly changeSource: (text: string) => void;
    readonly revokeReviewer: () => void;
  }) => Effect.Effect<A, E, SuiteDraftStore | LinxSqlClient | SuiteArtifactService>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempRoot = yield* fs.realPath("/tmp").pipe(Effect.orElseSucceed(() => "/tmp"));
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "linx-suite-drafts-" });
    const context = makeContext(writable);
    const caller = {
      context,
      actor,
      threadId,
      runId: RunId.make("run-a"),
      memberKey: "writer",
    };
    const other = { ...caller, threadId: otherThreadId, runId: RunId.make("run-b") };
    let reviewerRevoked = false;
    let source = "\uFEFFDraft from worktree";
    const useContext = (_id: string, session: SuiteContextActor | undefined) =>
      session?.environmentId === environmentId &&
      !(reviewerRevoked && session.actor === reviewer.actor)
        ? Effect.succeed(context)
        : Effect.fail({ code: "not_found", message: "Unavailable" } as const);
    const services = artifactLayer.pipe(
      Layer.provideMerge(layer),
      Layer.provide(gateLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            realPath: (path) =>
              path === "/dedicated/producer" ? Effect.succeed(path) : fs.realPath(path),
          }),
          Layer.mock(SuiteContextService)({
            authorizeOpenMember: useContext,
            canPublish: (_, reader) => Effect.succeed(reader.canWriteProjectFiles === true),
            isDecisionOwner: (_, reader, target) =>
              Effect.succeed(
                reader.actor === reviewer.actor &&
                  target.documentPath === "design.md" &&
                  target.factScope === "design",
              ),
          }),
          Layer.mock(SessionStore)({ cookieName: "test", legacyCookieName: undefined }),
          Layer.mock(SuiteProjectIndexRefresh)({}),
          Layer.mock(WorkspaceFileSystem)({
            readFile: (input) =>
              Effect.sync(() => {
                assert.equal(input.cwd, "/dedicated/producer");
                assert.equal(input.relativePath, "docs/draft.md");
                assert.isTrue(input.canonicalOnly);
                assert.equal(input.maxBytes, SUITE_DRAFT_MAX_BYTES);
                return {
                  relativePath: input.relativePath,
                  contents: source.replace(/^\uFEFF/, ""),
                  byteLength: Buffer.byteLength(source, "utf8"),
                  truncated: false,
                  sha256: hash(source),
                };
              }),
          }),
          resourceLayer(dir).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
      Layer.provideMerge(sqliteLayer(":memory:")),
      Layer.provide(NodeServices.layer),
    );
    return yield* Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      yield* runLinxMigrations;

      yield* sql`
        INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
        VALUES (${context.suiteSnapshotId}, 'suite-a', 1, '{}', ${hash("suite")}, ${stamp})
      `;
      yield* sql`
        INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, created_at)
        VALUES (${context.suiteContextId}, ${environmentId}, ${projectId}, ${actor.actor}, ${context.suiteSnapshotId}, '{"kind":"project"}', ${stamp})
      `;
      yield* sql`
        INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
        VALUES ('expert-snapshot-a', 'expert-write', 1, '{}', ${hash("expert")}, ${stamp})
      `;
      for (const [generation, identity] of [caller, other].entries()) {
        yield* sql`
          INSERT INTO thread_expert_bindings (t3_thread_id, snapshot_id, t3_project_id, suite_context_id, suite_snapshot_id, member_key, created_at)
          VALUES (${identity.threadId}, 'expert-snapshot-a', ${projectId}, ${context.suiteContextId}, ${context.suiteSnapshotId}, 'writer', ${stamp})
        `;
        yield* sql`
          INSERT INTO suite_frontstage_slots (suite_context_id, environment_id, actor, member_key, generation, thread_id, can_read_project_files, launch_model_json, released_at)
          VALUES (${context.suiteContextId}, ${environmentId}, ${actor.actor}, 'writer', ${generation + 1}, ${identity.threadId}, 1, '{}', ${stamp})
        `;
        yield* sql`
          INSERT INTO suite_v2_run_receipts (environment_id, run_id, thread_id, model_selection_json, provider_version)
          VALUES (${environmentId}, ${identity.runId}, ${identity.threadId}, '{}', 'fixture')
        `;
      }
      return yield* run({
        caller,
        other,
        tempRoot,
        changeSource: (text) => {
          source = text;
        },
        revokeReviewer: () => {
          reviewerRevoked = true;
        },
      });
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("stages immutable bytes once without publishing and restricts private reads", () =>
  fixture(false, ({ caller, other, revokeReviewer }) =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const drafts = yield* SuiteDraftStore;
      const [first, replay] = yield* Effect.all(
        [drafts.stage(caller, inline), drafts.stage(caller, inline)],
        { concurrency: 2 },
      );
      assert.deepEqual(first, replay);
      assert.equal(first.sha256, hash(inline.source.text));
      assert.equal(first.byteLength, Buffer.byteLength(inline.source.text, "utf8"));
      const conflicting = yield* Effect.flip(
        drafts.stage(caller, {
          ...inline,
          source: { kind: "inline", text: "Different bytes" },
        }),
      );
      assert.equal(conflicting.code, "idempotency_conflict");
      const wrongRun = yield* Effect.flip(drafts.stage({ ...caller, runId: other.runId }, inline));
      assert.equal(wrongRun.code, "not_found");
      const next = yield* drafts.stage(other, inline);
      assert.notEqual(first.draftId, next.draftId);
      assert.equal(next.sha256, first.sha256);
      const producerAccess = { kind: "producer", threadId: caller.threadId } as const;
      const author = yield* drafts.read(first.draftId, { ...caller, access: producerAccess });
      assert.equal(author.content, inline.source.text);
      assert.equal(author.producerExpertId, "expert-write");
      assert.equal(author.producerRunId, caller.runId);
      const otherThread = yield* Effect.flip(
        drafts.read(first.draftId, {
          ...caller,
          access: { ...producerAccess, threadId: other.threadId },
        }),
      );
      assert.equal(otherThread.code, "not_found");
      const review = {
        ...caller,
        actor: reviewer,
        access: {
          kind: "review",
          memberKey: "reviewer",
          canReviewProject: true,
        },
      } as const;
      assert.equal((yield* drafts.read(first.draftId, review)).content, inline.source.text);
      const deniedReview = yield* Effect.flip(
        drafts.read(first.draftId, {
          ...review,
          access: { ...review.access, memberKey: "writer" },
        }),
      );
      assert.equal(deniedReview.code, "not_found");
      assert.equal(
        (yield* drafts.read(first.draftId, {
          ...review,
          access: { kind: "publish", canWriteProjectFiles: true },
        })).producerActor,
        actor.actor,
      );
      const decisionOwner = yield* drafts.read(first.draftId, {
        ...review,
        access: { kind: "decision-owner", allowed: true },
      });
      assert.equal(decisionOwner.producerActor, actor.actor);
      const deniedOwner = yield* Effect.flip(
        drafts.read(first.draftId, {
          ...review,
          actor: { ...reviewer, canReadProjectFiles: false },
          access: { kind: "decision-owner", allowed: true },
        }),
      );
      assert.equal(deniedOwner.code, "not_found");
      yield* Effect.sync(revokeReviewer);
      assert.equal((yield* Effect.flip(drafts.read(first.draftId, review))).code, "not_found");
      const [context] = yield* sql<{ readonly context_revision: number }>`
        SELECT context_revision FROM suite_contexts WHERE suite_context_id = ${caller.context.suiteContextId}
      `;
      assert.equal(context?.context_revision, 1);
    }),
  ),
);

it.effect("rejects invalid UTF-8 text and enforces the byte limit before staging", () =>
  fixture(false, ({ caller }) =>
    Effect.gen(function* () {
      const drafts = yield* SuiteDraftStore;
      const malformed = yield* Effect.flip(
        drafts.stage(caller, {
          ...inline,
          source: { kind: "inline", text: "\uD800" },
        }),
      );
      assert.equal(malformed.code, "invalid_request");
      const tooLarge = yield* Effect.flip(
        drafts.stage(caller, {
          ...inline,
          source: { kind: "inline", text: "稿".repeat(SUITE_DRAFT_MAX_BYTES / 2) },
        }),
      );
      assert.equal(tooLarge.code, "limit_exceeded");
    }),
  ),
);

it.effect("rejects unverified worktrees and retries against the staged file version", () =>
  fixture(true, ({ caller, other, tempRoot, changeSource }) =>
    Effect.gen(function* () {
      const drafts = yield* SuiteDraftStore;
      const input = {
        ...inline,
        source: {
          kind: "worktree",
          relativePath: "docs/draft.md",
          sha256: hash("\uFEFFDraft from worktree"),
        },
      } as const;
      assert.equal((yield* Effect.flip(drafts.stage(caller, inline))).code, "incompatible");
      assert.equal((yield* Effect.flip(drafts.stage(caller, input))).code, "incompatible");
      assert.equal(
        (yield* Effect.flip(
          drafts.stage(
            {
              ...caller,
              verifiedWorktree: { root: "/", projectRoot: "/work/project", threadId },
            },
            input,
          ),
        )).code,
        "incompatible",
      );
      assert.equal(
        (yield* Effect.flip(
          drafts.stage(
            {
              ...caller,
              verifiedWorktree: { root: tempRoot, projectRoot: "/work/project", threadId },
            },
            input,
          ),
        )).code,
        "incompatible",
      );
      const trusted = {
        ...caller,
        verifiedWorktree: {
          root: "/dedicated/producer",
          projectRoot: "/work/project",
          threadId,
        },
      };
      assert.equal(
        (yield* Effect.flip(
          drafts.stage({ ...other, verifiedWorktree: trusted.verifiedWorktree }, input),
        )).code,
        "incompatible",
      );
      const first = yield* drafts.stage(trusted, input);
      assert.equal(first.sha256, input.source.sha256);
      yield* Effect.sync(() => changeSource("Edited checkout"));
      assert.deepEqual(yield* drafts.stage(trusted, input), first);
      const different = {
        ...input,
        source: { ...input.source, sha256: hash("Edited checkout") },
      };
      assert.equal(
        (yield* Effect.flip(drafts.stage(trusted, different))).code,
        "idempotency_conflict",
      );
      const current = yield* drafts.stage(trusted, { ...different, clientRequestId: "another" });
      assert.notEqual(current.draftId, first.draftId);
    }),
  ),
);

it.effect("scopes draft discovery and exact-version review to the current project grants", () =>
  fixture(false, ({ caller, other, revokeReviewer }) =>
    Effect.gen(function* () {
      const drafts = yield* SuiteDraftStore;
      const artifacts = yield* SuiteArtifactService;
      const { draftId } = yield* drafts.stage(caller, inline);
      yield* drafts.stage(other, inline);
      const input = { suiteContextId: caller.context.suiteContextId, threadId: caller.threadId };
      const own = yield* artifacts.reviewDraft(input, actor);
      assert.deepEqual(own.drafts, [{ draftId, title: inline.title, publishedVersion: null }]);
      assert.equal(own.selected, null);
      assert.deepEqual((yield* artifacts.reviewDraft(input, reviewer)).drafts, []);
      const publisher = { ...reviewer, canWriteProjectFiles: true };
      assert.deepEqual((yield* artifacts.reviewDraft(input, publisher)).drafts, []);
      const shared = { ...input, draftId };
      assert.equal(
        (yield* artifacts.reviewDraft(shared, publisher)).selected?.content,
        inline.source.text,
      );
      assert.equal((yield* Effect.flip(artifacts.reviewDraft(shared, reviewer))).code, "not_found");
      const owner = { ...shared, decision: { documentPath: "design.md", factScope: "design" } };
      const review = yield* artifacts.reviewDraft(owner, reviewer);
      assert.equal(review.selected?.content, inline.source.text);
      assert.deepEqual(
        review.selected?.gates.map((item) => item.receiptId),
        [null],
      );
      assert.isTrue(review.canConfirm);
      assert.isFalse(review.canPublish);
      assert.equal(
        (yield* Effect.flip(
          artifacts.reviewDraft(shared, { ...actor, canReadProjectFiles: false }),
        )).code,
        "not_found",
      );
      revokeReviewer();
      assert.equal((yield* Effect.flip(artifacts.reviewDraft(owner, reviewer))).code, "not_found");
    }),
  ),
);
