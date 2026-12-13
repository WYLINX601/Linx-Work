// @effect-diagnostics nodeBuiltinImport:off - drafts verify content-addressed bytes and host-local worktree roots.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import {
  LinxSuiteProjectRelativePath,
  Sha256Hex,
  type LinxFailure,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import {
  SuiteContextService,
  type ResolvedSuiteContext,
  type SuiteContextActor,
} from "./SuiteContextService.ts";

import { isSuiteWorktreeFile } from "./SuiteWorktree.ts";

export const SUITE_DRAFT_MAX_BYTES = 256 * 1024;

export interface SuiteStageDraftInput {
  readonly clientRequestId: string;
  readonly title: string;
  readonly source:
    | { readonly kind: "inline"; readonly text: string }
    | { readonly kind: "worktree"; readonly relativePath: string; readonly sha256: string };
}

/** Run identity and worktree provenance are established by the calling runtime. */
export interface SuiteDraftCaller {
  readonly context: ResolvedSuiteContext;
  readonly actor: SuiteContextActor;
  readonly memberKey: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly verifiedWorktree?: {
    readonly root: string;
    readonly projectRoot: string;
    readonly threadId: ThreadId;
  };
}

export interface SuiteDraftAccess {
  readonly context: ResolvedSuiteContext;
  readonly actor: SuiteContextActor;
  readonly access:
    | { readonly kind: "producer"; readonly threadId: ThreadId }
    | { readonly kind: "review"; readonly memberKey: string; readonly canReviewProject: boolean }
    | { readonly kind: "publish"; readonly canWriteProjectFiles: boolean }
    | { readonly kind: "decision-owner"; readonly allowed: boolean }
    | { readonly kind: "handoff"; readonly childThreadId: ThreadId; readonly childRunId: RunId };
}

export interface SuiteDraftReceipt {
  readonly draftId: string;
  readonly title: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface SuiteDraft extends SuiteDraftReceipt {
  readonly environmentId: string;
  readonly suiteContextId: string;
  readonly projectId: ProjectId;
  readonly producerActor: string;
  readonly producerMemberKey: string;
  readonly producerExpertId: string;
  readonly producerThreadId: ThreadId;
  readonly producerRunId: RunId;
  readonly kind: SuiteStageDraftInput["source"]["kind"];
  readonly resourcePath: string;
  readonly content: string;
}

interface DraftRow {
  readonly draft_id: string;
  readonly environment_id: string;
  readonly suite_context_id: string;
  readonly suite_snapshot_id: string;
  readonly project_id: ProjectId;
  readonly producer_actor: string;
  readonly producer_member_key: string;
  readonly producer_expert_id: string;
  readonly producer_thread_id: ThreadId;
  readonly producer_run_id: RunId;
  readonly request_hash: string;
  readonly title: string;
  readonly resource_path: string;
  readonly sha256: string;
  readonly byte_length: number;
  readonly source_kind: SuiteStageDraftInput["source"]["kind"];
}

export class SuiteDraftStore extends Context.Service<
  SuiteDraftStore,
  {
    readonly stage: (
      caller: SuiteDraftCaller,
      input: SuiteStageDraftInput,
    ) => Effect.Effect<SuiteDraftReceipt, LinxFailure>;
    readonly read: (
      draftId: string,
      caller: SuiteDraftAccess,
    ) => Effect.Effect<SuiteDraft, LinxFailure>;
  }
>()("t3/linx/suite/SuiteDraftStore") {}

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const missing = failure("not_found", "The Suite draft is unavailable.");
const storage = failure("launch_failed", "The Suite draft could not be saved or read.");
const invalid = failure("invalid_request", "The draft title, request key, or content is invalid.");
const unavailableWorktree = failure(
  "incompatible",
  "A verified dedicated Suite worktree is required.",
);
const conflict = failure(
  "idempotency_conflict",
  "The draft request key was reused with different parameters.",
);
const tooLarge = failure("limit_exceeded", "The Suite draft exceeds the byte limit.");
const isCanonicalPath = Schema.is(LinxSuiteProjectRelativePath);
const isSha256 = Schema.is(Sha256Hex);
const hash = (input: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

const receipt = (row: DraftRow): SuiteDraftReceipt => ({
  draftId: row.draft_id,
  title: row.title,
  sha256: row.sha256,
  byteLength: row.byte_length,
});

export const layer = Layer.effect(
  SuiteDraftStore,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const contexts = yield* SuiteContextService;
    const resources = yield* LinxResourceStore;
    const workspace = yield* WorkspaceFileSystem;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const authorize = Effect.fn("SuiteDraftStore.authorize")(function* (
      caller: Pick<SuiteDraftCaller, "context" | "actor">,
    ) {
      const live = yield* contexts
        .authorizeOpenMember(caller.context.suiteContextId, caller.actor)
        .pipe(Effect.mapError(() => missing));
      if (
        live.suiteContextId !== caller.context.suiteContextId ||
        live.environmentId !== caller.actor.environmentId ||
        live.suiteSnapshotId !== caller.context.suiteSnapshotId ||
        live.projectId !== caller.context.projectId
      ) {
        return yield* Effect.fail(missing);
      }
      return live;
    });

    const stageIdentity = Effect.fn("SuiteDraftStore.stageIdentity")(function* (
      caller: SuiteDraftCaller,
    ) {
      const context = yield* authorize(caller);
      const seat = context.snapshot.resolvedSeats.find(
        (seat) => seat.memberKey === caller.memberKey,
      );
      if (seat === undefined) return yield* Effect.fail(missing);

      const [binding] = yield* sql<{ readonly snapshot_id: string }>`
        SELECT binding.snapshot_id
        FROM thread_expert_bindings AS binding
        JOIN suite_v2_run_receipts AS run ON run.thread_id = binding.t3_thread_id
        WHERE binding.t3_thread_id = ${caller.threadId}
          AND binding.t3_project_id = ${context.projectId}
          AND binding.suite_context_id = ${context.suiteContextId}
          AND binding.suite_snapshot_id = ${context.suiteSnapshotId}
          AND binding.member_key = ${seat.memberKey}
          AND run.environment_id = ${context.environmentId}
          AND run.run_id = ${caller.runId}
      `.pipe(Effect.mapError(() => storage));
      if (binding?.snapshot_id !== seat.snapshotId) return yield* Effect.fail(missing);
      return { context, seat };
    });

    const relativeInside = (root: string, candidate: string) => {
      const relative = path.relative(root, candidate);
      return (
        relative === "" ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
      );
    };

    const readWorktree = Effect.fn("SuiteDraftStore.readWorktree")(function* (
      caller: SuiteDraftCaller,
      context: ResolvedSuiteContext,
      input: Extract<SuiteStageDraftInput["source"], { kind: "worktree" }>,
    ) {
      const verified = caller.verifiedWorktree;
      if (
        verified === undefined ||
        verified.threadId !== caller.threadId ||
        verified.projectRoot !== context.workspaceRoot ||
        !path.isAbsolute(verified.root)
      ) {
        return yield* Effect.fail(unavailableWorktree);
      }
      const root = yield* fs
        .realPath(verified.root)
        .pipe(Effect.mapError(() => unavailableWorktree));
      const tempLocations = yield* Effect.forEach([NodeOS.tmpdir(), "/tmp", "/var/tmp"], (temp) =>
        fs.realPath(temp).pipe(Effect.option),
      );
      if (
        root !== verified.root ||
        path.dirname(root) === root ||
        relativeInside(root, verified.projectRoot) ||
        tempLocations.some((temp) => Option.isSome(temp) && relativeInside(temp.value, root))
      ) {
        return yield* Effect.fail(unavailableWorktree);
      }

      const result = yield* workspace
        .readFile({
          cwd: root,
          relativePath: input.relativePath,
          canonicalOnly: true,
          maxBytes: SUITE_DRAFT_MAX_BYTES,
        })
        .pipe(Effect.mapError(() => missing));
      const currentRoot = yield* fs
        .realPath(verified.root)
        .pipe(Effect.mapError(() => unavailableWorktree));
      if (result.truncated || result.byteLength > SUITE_DRAFT_MAX_BYTES) {
        return yield* Effect.fail(tooLarge);
      }
      if (
        root !== currentRoot ||
        result.relativePath !== input.relativePath ||
        result.sha256 !== input.sha256
      ) {
        return yield* Effect.fail(missing);
      }

      const textBytes = Buffer.from(result.contents, "utf8");
      const bytes =
        result.byteLength === textBytes.length
          ? textBytes
          : Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), textBytes]);
      if (bytes.length !== result.byteLength || hash(bytes) !== input.sha256) {
        return yield* Effect.fail(missing);
      }
      return bytes;
    });

    const byRequest = (caller: SuiteDraftCaller, clientRequestId: string) =>
      sql<DraftRow>`
        SELECT * FROM suite_drafts
        WHERE environment_id = ${caller.actor.environmentId}
          AND suite_context_id = ${caller.context.suiteContextId}
          AND producer_actor = ${caller.actor.actor}
          AND producer_thread_id = ${caller.threadId}
          AND request_id = ${clientRequestId}
      `.pipe(Effect.mapError(() => storage));

    const readDraftBytes = Effect.fn("SuiteDraftStore.readDraftBytes")(function* (row: DraftRow) {
      const bytes = yield* resources
        .read(row.resource_path, row.byte_length, SUITE_DRAFT_MAX_BYTES)
        .pipe(Effect.mapError(() => missing));
      if (hash(bytes) !== row.sha256) return yield* Effect.fail(missing);
      return bytes;
    });

    const stage = Effect.fn("SuiteDraftStore.stage")(function* (
      caller: SuiteDraftCaller,
      input: SuiteStageDraftInput,
    ) {
      const { context, seat } = yield* stageIdentity(caller);
      const title = input.title.trim();
      if (
        title === "" ||
        title.length > 256 ||
        title.includes("\0") ||
        !title.isWellFormed() ||
        input.clientRequestId.trim() === "" ||
        input.clientRequestId.length > 256 ||
        !input.clientRequestId.isWellFormed() ||
        input.clientRequestId.includes("\0")
      ) {
        return yield* Effect.fail(invalid);
      }

      const sandbox = context.snapshot.configuration.policy;
      const source = input.source;
      if (source.kind === "inline") {
        if (sandbox.sandbox !== "read-only" || sandbox.workspaceIsolation !== "shared") {
          return yield* Effect.fail(unavailableWorktree);
        }
        if (source.text === "" || source.text.includes("\0") || !source.text.isWellFormed()) {
          return yield* Effect.fail(invalid);
        }
        if (Buffer.byteLength(source.text, "utf8") > SUITE_DRAFT_MAX_BYTES) {
          return yield* Effect.fail(tooLarge);
        }
      } else {
        if (sandbox.sandbox !== "workspace-write" || sandbox.workspaceIsolation !== "worktree") {
          return yield* Effect.fail(unavailableWorktree);
        }
        if (
          !source.relativePath.isWellFormed() ||
          !isCanonicalPath(source.relativePath) ||
          !isSuiteWorktreeFile(source.relativePath) ||
          !isSha256(source.sha256)
        ) {
          return yield* Effect.fail(invalid);
        }
      }

      const requestHash = hash(
        canonicalExpertV2Json(
          source.kind === "inline"
            ? [title, source.kind, source.text]
            : [title, source.kind, source.relativePath, source.sha256],
        ),
      );
      const replay = Effect.fnUntraced(function* (row: DraftRow) {
        if (row.request_hash !== requestHash) return yield* Effect.fail(conflict);
        yield* readDraftBytes(row);
        return receipt(row);
      });
      const [prior] = yield* byRequest(caller, input.clientRequestId);
      if (prior !== undefined) return yield* replay(prior);

      const bytes =
        source.kind === "inline"
          ? Buffer.from(source.text, "utf8")
          : yield* readWorktree(caller, context, source);
      if (bytes.length === 0) return yield* Effect.fail(invalid);
      const draftId = `sdraft_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* stageIdentity(caller);
            const blob = yield* resources
              .put({ kind: "suite-drafts", bytes })
              .pipe(Effect.mapError(() => storage));
            yield* sql`
          INSERT INTO suite_drafts (
            draft_id, environment_id, suite_context_id, suite_snapshot_id, project_id,
            producer_actor, producer_member_key, producer_expert_id, producer_thread_id,
            producer_run_id, request_id, request_hash, title, resource_path, sha256,
            byte_length, source_kind, source_relative_path, created_at
          ) VALUES (
            ${draftId}, ${context.environmentId}, ${context.suiteContextId}, ${context.suiteSnapshotId},
            ${context.projectId}, ${caller.actor.actor}, ${seat.memberKey}, ${seat.expertId},
            ${caller.threadId}, ${caller.runId}, ${input.clientRequestId}, ${requestHash}, ${title},
            ${blob.relativePath}, ${blob.sha256}, ${bytes.length}, ${source.kind},
            ${source.kind === "worktree" ? source.relativePath : null}, ${createdAt}
          )
          ON CONFLICT (environment_id, suite_context_id, producer_actor, producer_thread_id, request_id)
          DO NOTHING
        `;
            const [saved] = yield* byRequest(caller, input.clientRequestId);
            if (saved === undefined) return yield* Effect.fail(storage);
            return yield* replay(saved);
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storage)));
    });

    const read = Effect.fn("SuiteDraftStore.read")(function* (
      draftId: string,
      caller: SuiteDraftAccess,
    ) {
      const context = yield* authorize(caller);
      const [row] = yield* sql<DraftRow>`
        SELECT * FROM suite_drafts
        WHERE draft_id = ${draftId}
          AND environment_id = ${context.environmentId}
          AND suite_context_id = ${context.suiteContextId}
          AND suite_snapshot_id = ${context.suiteSnapshotId}
          AND project_id = ${context.projectId}
      `.pipe(Effect.mapError(() => storage));
      if (row === undefined) return yield* Effect.fail(missing);

      const access = caller.access;
      const hasAccess = () => {
        if (access.kind === "producer") {
          return (
            row.producer_actor === caller.actor.actor && row.producer_thread_id === access.threadId
          );
        }
        if (
          !caller.actor.canReadProjectFiles &&
          !(context.scope.kind === "scratch" && access.kind === "review" && access.canReviewProject)
        )
          return false;
        if (access.kind === "handoff") {
          return (
            row.producer_actor === caller.actor.actor &&
            row.producer_thread_id === access.childThreadId &&
            row.producer_run_id === access.childRunId
          );
        }
        if (access.kind === "decision-owner") return access.allowed;
        if (access.kind === "publish") return access.canWriteProjectFiles;
        return (
          access.canReviewProject &&
          context.snapshot.configuration.gates.some(
            (gate) =>
              gate.producerMemberKey === row.producer_member_key &&
              gate.reviewerMemberKey === access.memberKey,
          )
        );
      };
      if (!hasAccess()) return yield* Effect.fail(missing);
      const bytes = yield* readDraftBytes(row);
      const content = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => missing,
      });
      return {
        ...receipt(row),
        environmentId: row.environment_id,
        suiteContextId: row.suite_context_id,
        projectId: row.project_id,
        producerActor: row.producer_actor,
        producerMemberKey: row.producer_member_key,
        producerExpertId: row.producer_expert_id,
        producerThreadId: row.producer_thread_id,
        producerRunId: row.producer_run_id,
        kind: row.source_kind,
        resourcePath: row.resource_path,
        content,
      };
    });

    return SuiteDraftStore.of({ stage, read });
  }),
);
