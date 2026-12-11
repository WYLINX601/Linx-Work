// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - verifies persisted canonical Suite snapshots.
import * as NodeCrypto from "node:crypto";
import {
  LinxSuiteWorkScope,
  ModelSelection,
  ProjectId,
  type LinxFailure,
  type LinxOpenSuiteContextInput,
  type LinxOpenSuiteContextResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { fingerprintSuiteV2, SuiteV2SnapshotContent } from "./SuiteV2Fingerprint.ts";

export interface SuiteContextActor {
  readonly environmentId: string;
  readonly actor: string;
  readonly canReadProjectFiles: boolean;
}

interface ContextRow {
  readonly suite_context_id: string;
  readonly environment_id: string;
  readonly project_id: string;
  readonly owner_actor: string;
  readonly suite_snapshot_id: string;
  readonly scope_json: string;
  readonly launch_model_json: string | null;
  readonly context_revision: number;
  readonly closed_at: string | null;
}

interface ReferenceRow {
  readonly selector_key: string;
  readonly relative_path: string;
  readonly version_policy: "pinAtOpen" | "follow";
  readonly required_for_json: string;
  readonly resource_path: string | null;
  readonly sha256: string | null;
  readonly available: 0 | 1;
}

const decodeScope = Schema.decodeUnknownOption(Schema.fromJsonString(LinxSuiteWorkScope));
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(SuiteV2SnapshotContent), {
  onExcessProperty: "error",
});
const decodeRequiredFor = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const hash = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const failure = (code: LinxFailure["code"], message: string): LinxFailure => ({ code, message });
const unavailable = failure("not_found", "The Suite Context or project is unavailable.");
const integrity = failure("snapshot_integrity", "The Suite Context failed its integrity check.");
const storageFailure = failure("launch_failed", "The Suite Context could not be read or saved.");

export interface ResolvedSuiteContext {
  readonly suiteContextId: string;
  readonly environmentId: string;
  readonly ownerActor: string;
  readonly projectId: ProjectId;
  readonly suiteSnapshotId: string;
  readonly scope: LinxSuiteWorkScope;
  readonly snapshot: SuiteV2SnapshotContent;
  readonly modelSelection: ModelSelection | null;
  readonly contextRevision: number;
}

export class SuiteContextService extends Context.Service<
  SuiteContextService,
  {
    readonly open: (
      input: LinxOpenSuiteContextInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxOpenSuiteContextResult, LinxFailure>;
    readonly read: (id: string) => Effect.Effect<ResolvedSuiteContext, LinxFailure>;
    readonly authorizeOpenMember: (
      id: string,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<ResolvedSuiteContext, LinxFailure>;
    readonly assertRequiredReferencesAvailable: (
      id: string,
      memberKey: string,
    ) => Effect.Effect<void, LinxFailure>;
  }
>()("t3/linx/suite/SuiteContextService") {}

export const layer = Layer.effect(
  SuiteContextService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const suite = yield* SuiteV2Service;
    const projects = yield* ProjectStoreV2;
    const workspace = yield* WorkspaceFileSystem;
    const resources = yield* LinxResourceStore;

    const projectRoot = Effect.fn("SuiteContext.projectRoot")(function* (projectId: ProjectId) {
      const project = yield* projects.get(projectId).pipe(Effect.mapError(() => unavailable));
      if (
        Option.isNone(project) ||
        project.value.archivedAt !== null ||
        project.value.deletedAt !== null
      ) {
        return yield* Effect.fail(unavailable);
      }
      return project.value.workspaceRoot;
    });

    const references = (id: string) =>
      sql<ReferenceRow>`
    SELECT selector_key, relative_path, version_policy, required_for_json, resource_path, sha256, available
    FROM suite_context_references WHERE suite_context_id = ${id} ORDER BY selector_key
  `.pipe(Effect.mapError(() => storageFailure));

    const read = Effect.fn("SuiteContext.read")(function* (id: string) {
      const [row] =
        yield* sql<ContextRow>`SELECT * FROM suite_contexts WHERE suite_context_id = ${id}`.pipe(
          Effect.mapError(() => storageFailure),
        );
      if (row === undefined || row.closed_at !== null) return yield* Effect.fail(unavailable);
      const [frozen] = yield* sql<{
        content_json: string;
        content_hash: string;
        suite_id: string;
        revision: number;
      }>`
      SELECT content_json, content_hash, suite_id, revision FROM suite_snapshots
      WHERE suite_snapshot_id = ${row.suite_snapshot_id}
    `.pipe(Effect.mapError(() => storageFailure));
      if (frozen === undefined) return yield* Effect.fail(integrity);
      const content = decodeSnapshot(frozen.content_json);
      const scope = decodeScope(row.scope_json);
      const model = row.launch_model_json === null ? null : decodeModel(row.launch_model_json);
      if (
        Option.isNone(content) ||
        Option.isNone(scope) ||
        (model !== null && Option.isNone(model))
      ) {
        return yield* Effect.fail(integrity);
      }
      const evidence = yield* Effect.try({
        try: () => fingerprintSuiteV2(content.value),
        catch: () => integrity,
      });
      if (
        evidence.canonical !== frozen.content_json ||
        evidence.suiteSnapshotId !== row.suite_snapshot_id ||
        evidence.contentHash !== frozen.content_hash ||
        content.value.suiteId !== frozen.suite_id ||
        content.value.suiteRevision !== frozen.revision
      )
        return yield* Effect.fail(integrity);
      return {
        suiteContextId: id,
        environmentId: row.environment_id,
        ownerActor: row.owner_actor,
        projectId: ProjectId.make(row.project_id),
        suiteSnapshotId: row.suite_snapshot_id,
        scope: scope.value,
        snapshot: content.value,
        modelSelection: model?.value ?? null,
        contextRevision: row.context_revision,
      } satisfies ResolvedSuiteContext;
    });

    const authorizeOpenMember = Effect.fn("SuiteContext.authorizeOpenMember")(function* (
      id: string,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(unavailable);
      const context = yield* read(id);
      if (context.environmentId !== actor.environmentId) {
        return yield* Effect.fail(unavailable);
      }
      yield* projectRoot(context.projectId);
      return context;
    });

    const visibleCatalog = Effect.fn("SuiteContext.visibleCatalog")(function* (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
    ) {
      const entries = actor.canReadProjectFiles ? yield* references(context.suiteContextId) : [];
      return {
        suiteContextId: context.suiteContextId,
        suiteSnapshotId: context.suiteSnapshotId,
        contextRevision: context.contextRevision,
        references: entries
          .filter((entry) => entry.available === 1)
          .map((entry) => ({
            key: entry.selector_key,
            relativePath: entry.relative_path,
            versionPolicy: entry.version_policy,
            sha256: entry.sha256,
          })),
      } satisfies LinxOpenSuiteContextResult;
    });

    const readProjectReference = Effect.fn("SuiteContext.readProjectReference")(function* (
      cwd: string,
      relativePath: string,
    ) {
      const content = yield* workspace
        .readFile({ cwd, relativePath, allowMissing: true })
        .pipe(Effect.option);
      if (Option.isNone(content) || content.value.sha256 === undefined || content.value.truncated)
        return null;
      const textBytes = Buffer.from(content.value.contents, "utf8");
      const bytes =
        hash(textBytes) === content.value.sha256
          ? textBytes
          : Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), textBytes]);
      return hash(bytes) === content.value.sha256 ? bytes : null;
    });

    const open = Effect.fn("SuiteContext.open")(function* (
      input: LinxOpenSuiteContextInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined)
        return yield* Effect.fail(failure("forbidden", "Authentication is required."));
      const cwd = yield* projectRoot(input.projectId);
      if (input.scope.kind !== "project") {
        return yield* Effect.fail(
          failure("incompatible", "The environment cannot verify Initiative or Task ancestry."),
        );
      }
      const requestHash = yield* Effect.try({
        try: () => hash(canonicalExpertV2Json(input)),
        catch: () => failure("invalid_request", "The Suite Context request is invalid."),
      });
      const requestReceipt = sql<{ request_hash: string; suite_context_id: string }>`
      SELECT request_hash, suite_context_id FROM suite_context_open_receipts
      WHERE environment_id = ${actor.environmentId} AND actor = ${actor.actor}
        AND client_request_id = ${input.clientRequestId}
    `;
      const readReceipt = Effect.fnUntraced(function* (receipt: {
        request_hash: string;
        suite_context_id: string;
      }) {
        if (receipt.request_hash !== requestHash) {
          return yield* Effect.fail(
            failure("idempotency_conflict", "The Suite Context request key was reused."),
          );
        }
        const replay = yield* authorizeOpenMember(receipt.suite_context_id, actor);
        yield* suite.assertActive(replay.snapshot.suiteId).pipe(
          Effect.andThen(suite.resolveSeats(replay.snapshot.configuration, true)),
          Effect.mapError(() =>
            failure(
              "dependency_missing",
              "The Suite or an enabled Expert revision is unavailable.",
            ),
          ),
        );
        return replay;
      });
      const prior = (yield* requestReceipt.pipe(Effect.mapError(() => storageFailure)))[0];
      if (prior !== undefined) return yield* visibleCatalog(yield* readReceipt(prior), actor);
      const revision = yield* suite
        .getRevision(input.suiteId, input.revision)
        .pipe(Effect.mapError(() => integrity));
      if (revision === null) return yield* Effect.fail(unavailable);
      const builtins = [
        {
          key: "$project",
          relativePath: "PROJECT.md",
          versionPolicy: "pinAtOpen",
          requiredFor: [],
        },
        { key: "$index", relativePath: "index.md", versionPolicy: "pinAtOpen", requiredFor: [] },
      ] as const;
      const reserved = new Set<string>(builtins.map((entry) => entry.key));
      if (revision.configuration.referenceSelectors.some((entry) => reserved.has(entry.key))) {
        return yield* Effect.fail(
          failure("invalid_request", "A reference selector uses a reserved project key."),
        );
      }
      const directory = yield* Effect.forEach(
        [...builtins, ...revision.configuration.referenceSelectors],
        (entry) =>
          Effect.gen(function* () {
            const bytes = yield* readProjectReference(cwd, entry.relativePath);
            const pin =
              bytes !== null && entry.versionPolicy === "pinAtOpen"
                ? yield* resources
                    .put({ kind: "suite-context-references", bytes })
                    .pipe(Effect.mapError(() => storageFailure))
                : null;
            return { entry, available: bytes !== null, pin };
          }),
      );

      const opened = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const prior = (yield* requestReceipt)[0];
            if (prior !== undefined) return yield* readReceipt(prior);
            const resolvedSeats = yield* suite.assertActive(input.suiteId).pipe(
              Effect.andThen(suite.resolveSeats(revision.configuration, true)),
              Effect.mapError(() =>
                failure(
                  "dependency_missing",
                  "The Suite or an enabled Expert revision is unavailable.",
                ),
              ),
            );
            const snapshot = {
              version: 2,
              suiteId: revision.suiteId,
              suiteRevision: revision.revision,
              configuration: revision.configuration,
              resolvedSeats,
            } satisfies SuiteV2SnapshotContent;
            const fixed = yield* Effect.try({
              try: () => fingerprintSuiteV2(snapshot),
              catch: () => integrity,
            });
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
        INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
        VALUES (${fixed.suiteSnapshotId}, ${input.suiteId}, ${input.revision}, ${fixed.canonical}, ${fixed.contentHash}, ${now})
        ON CONFLICT (suite_snapshot_id) DO NOTHING
      `;
            const id = `sctx_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
            yield* sql`
        INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, launch_model_json, created_at)
        VALUES (${id}, ${actor.environmentId}, ${input.projectId}, ${actor.actor}, ${fixed.suiteSnapshotId},
          ${canonicalExpertV2Json(input.scope)}, ${input.modelSelection === undefined ? null : canonicalExpertV2Json(input.modelSelection)}, ${now})
      `;
            for (const { entry, available, pin } of directory) {
              yield* sql`
          INSERT INTO suite_context_references (suite_context_id, selector_key, relative_path, version_policy, required_for_json, resource_path, sha256, available)
          VALUES (${id}, ${entry.key}, ${entry.relativePath}, ${entry.versionPolicy},
            ${canonicalExpertV2Json(entry.requiredFor)}, ${pin?.relativePath ?? null}, ${pin?.sha256 ?? null}, ${available ? 1 : 0})
        `;
            }
            yield* sql`
        INSERT INTO suite_context_open_receipts (environment_id, actor, client_request_id, request_hash, suite_context_id)
        VALUES (${actor.environmentId}, ${actor.actor}, ${input.clientRequestId}, ${requestHash}, ${id})
      `;
            return yield* read(id);
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storageFailure)));

      return yield* visibleCatalog(opened, actor);
    });

    const assertRequiredReferencesAvailable = Effect.fn(
      "SuiteContext.assertRequiredReferencesAvailable",
    )(function* (id: string, memberKey: string) {
      for (const entry of yield* references(id)) {
        const required = decodeRequiredFor(entry.required_for_json);
        if (Option.isNone(required)) return yield* Effect.fail(integrity);
        if (!required.value.includes(memberKey)) continue;
        const denied = failure("dependency_missing", "A required Suite reference is unavailable.");
        if (
          entry.available !== 1 ||
          entry.version_policy !== "pinAtOpen" ||
          entry.resource_path === null ||
          entry.sha256 === null
        ) {
          return yield* Effect.fail(denied);
        }
        const bytes = yield* resources
          .read(entry.resource_path)
          .pipe(Effect.mapError(() => denied));
        if (hash(bytes) !== entry.sha256) return yield* Effect.fail(denied);
      }
    });

    return SuiteContextService.of({
      open,
      read,
      authorizeOpenMember,
      assertRequiredReferencesAvailable,
    });
  }),
);
