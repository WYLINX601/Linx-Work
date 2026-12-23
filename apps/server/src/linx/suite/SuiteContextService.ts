// oxlint-disable-next-line effecttsgo/node-builtin-import -- verifies persisted canonical Suite snapshots.
import * as NodeCrypto from "node:crypto";
import {
  LinxSuiteWorkScope,
  LinxSuiteContextScope,
  LinxSuiteProjectRegistry,
  LinxSuiteProjectRelativePath,
  ModelSelection,
  ProjectId,
  CommandId,
  NodeId,
  type LinxFailure,
  type LinxOpenSuiteContextInput,
  type LinxOpenSuiteContextResult,
  type LinxSetSuiteProjectRegistryInput,
  type LinxSuiteProjectRegistryRecord,
  type LinxSuiteContextState,
  type LinxSuiteDelegationMergeStatus,
  type LinxSuiteDelegationWorkspaceMode,
  type LinxRunAudit,
  type LinxSuiteWorkspaceCatalog,
  type LinxSuiteV2Configuration,
  type LinxResolvedTaskPermission,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { isMainListThread } from "./SuiteThreadRole.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import {
  isTerminalRunStatus,
  ThreadManagementService,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";
import { parseChangedFilesJson } from "./SuiteWorktreeManager.ts";
import {
  decodeStoredTaskPermission,
  encodeTaskPermission,
  isMalformedStoredTaskPermission,
  resolveRequestedTaskPermission,
  taskPermissionDenialReasons,
} from "./SuiteTaskPermission.ts";
import {
  canReadSuiteReference,
  incomingSuiteReferenceGrant,
  outgoingSuiteReference,
  resolveSuiteScope,
  suiteReferenceGrant,
  validSuiteProjectRegistry,
  type SuiteOutboundReference,
} from "./SuiteProjectRegistry.ts";
import {
  decodeLegacySuiteV2Snapshot,
  fingerprintLegacySuiteV2,
  fingerprintSuiteV2,
  SuiteV2SnapshotContent,
} from "./SuiteV2Fingerprint.ts";

export interface SuiteContextActor {
  readonly environmentId: string;
  readonly actor: string;
  readonly canReadProjectFiles: boolean;
  readonly canWriteProjectFiles?: boolean;
  readonly canManageSuiteProjectAccess?: boolean;
}

interface ContextRow {
  readonly suite_context_id: string;
  readonly environment_id: string;
  readonly project_id: string;
  readonly owner_actor: string;
  readonly suite_snapshot_id: string;
  readonly scope_json: string;
  readonly scope_root: string;
  readonly workspace_root: string | null;
  readonly launch_model_json: string | null;
  readonly task_permission_json: string | null;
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
  readonly link_source_json: string | null;
}

const decodePublishedReaders = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(Schema.Array(Schema.String))),
);
const isSafeReferencePath = Schema.is(LinxSuiteProjectRelativePath);
const decodeRegistry = Schema.decodeUnknownOption(Schema.fromJsonString(LinxSuiteProjectRegistry), {
  onExcessProperty: "error",
});
const decodeRegistryInput = Schema.decodeUnknownOption(LinxSuiteProjectRegistry, {
  onExcessProperty: "error",
});
const decodeScope = Schema.decodeUnknownOption(Schema.fromJsonString(LinxSuiteContextScope));
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));
const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(SuiteV2SnapshotContent), {
  onExcessProperty: "error",
});
const decodeLegacySnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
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
  readonly scope: LinxSuiteContextScope;
  readonly scopeRoot: string;
  readonly workspaceRoot: string | null;
  readonly snapshot: SuiteV2SnapshotContent;
  readonly modelSelection: ModelSelection | null;
  readonly taskPermission: LinxResolvedTaskPermission | null;
  readonly contextRevision: number;
}

const canReadContextReferences = (context: ResolvedSuiteContext): boolean =>
  context.taskPermission === null || context.taskPermission.read;

export interface SuiteReferenceRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

export interface SuiteReferenceRead {
  readonly refId: string;
  readonly version: string;
  readonly sha256: string;
  readonly content: string;
}

export class SuiteContextService extends Context.Service<
  SuiteContextService,
  {
    readonly workspaceCatalog: (
      projectId: ProjectId,
      actor: SuiteContextActor | undefined,
      scope?: LinxSuiteContextScope,
    ) => Effect.Effect<LinxSuiteWorkspaceCatalog, LinxFailure>;
    readonly getProjectRegistry: (
      projectId: ProjectId,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxSuiteProjectRegistryRecord | null, LinxFailure>;
    readonly setProjectRegistry: (
      input: LinxSetSuiteProjectRegistryInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxSuiteProjectRegistryRecord, LinxFailure>;
    readonly open: (
      input: LinxOpenSuiteContextInput,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxOpenSuiteContextResult, LinxFailure>;
    readonly read: (id: string) => Effect.Effect<ResolvedSuiteContext, LinxFailure>;
    readonly authorizeHistory: (
      id: string,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<ResolvedSuiteContext, LinxFailure>;
    readonly close: (
      id: string,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<LinxSuiteContextState, LinxFailure>;
    readonly getState: (
      id: string,
      actor: SuiteContextActor | undefined,
      includePending?: boolean,
      parentThreadId?: ThreadId,
      cursor?: string,
    ) => Effect.Effect<LinxSuiteContextState, LinxFailure>;
    readonly reconcileClosed: () => Effect.Effect<void, LinxFailure, ThreadManagementService>;
    readonly authorizeOpenMember: (
      id: string,
      actor: SuiteContextActor | undefined,
    ) => Effect.Effect<ResolvedSuiteContext, LinxFailure>;
    readonly listSeatReferences: (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly name: string; readonly versionPolicy: "pinAtOpen" | "follow" }>,
      LinxFailure
    >;
    readonly listRunReferences: (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly refId: string;
        readonly versionPolicy: "pinAtOpen" | "follow";
        readonly version: string | null;
      }>,
      LinxFailure
    >;
    readonly readSeatReference: (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
      refId: string,
      version?: string,
    ) => Effect.Effect<SuiteReferenceRead, LinxFailure>;
    readonly canReadDecisionDocument: (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
      documentPath: string,
      memberKey?: string,
    ) => Effect.Effect<boolean, LinxFailure>;
    readonly auditRunReferences: (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
    ) => Effect.Effect<{ references: LinxRunAudit["references"]; withheld: boolean }, LinxFailure>;
    readonly assertRunReferencesAuthorized: (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
    ) => Effect.Effect<void, LinxFailure>;
    readonly assertDelegatedReferencesAvailable: (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
      childThreadId: ThreadId,
      memberKey: string,
    ) => Effect.Effect<void, LinxFailure>;
    readonly assertRequiredReferencesAvailable: (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
    ) => Effect.Effect<void, LinxFailure>;
  }
>()("t3/linx/suite/SuiteContextService") {}

export const layer = Layer.effect(
  SuiteContextService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const suite = yield* SuiteV2Service;
    const projects = yield* ProjectStoreV2;
    const scratchProjects = yield* Effect.serviceOption(ManagedProjectFolders);
    const projection = yield* Effect.serviceOption(ProjectionStoreV2);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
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
      return yield* fs
        .realPath(project.value.workspaceRoot)
        .pipe(Effect.mapError(() => unavailable));
    });

    const readRegistry = Effect.fn("SuiteContext.readRegistry")(function* (
      environmentId: string,
      projectId: ProjectId,
    ) {
      const [row] = yield* sql<{
        configuration_json: string;
        workspace_root: string;
        revision: number;
      }>`
        SELECT configuration_json, workspace_root, revision FROM suite_project_registry
        WHERE environment_id = ${environmentId} AND project_id = ${projectId}
      `.pipe(Effect.mapError(() => storageFailure));
      if (row === undefined) return null;
      const configuration = decodeRegistry(row.configuration_json);
      if (Option.isNone(configuration) || !validSuiteProjectRegistry(configuration.value)) {
        return yield* Effect.fail(integrity);
      }
      return {
        configuration: configuration.value,
        cwd: row.workspace_root,
        revision: row.revision,
      };
    });

    const getProjectRegistry = Effect.fn("SuiteContext.getProjectRegistry")(function* (
      projectId: ProjectId,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor?.canManageSuiteProjectAccess !== true) {
        return yield* Effect.fail(
          failure("forbidden", "Project access administration is required."),
        );
      }
      yield* projectRoot(projectId);
      const row = yield* readRegistry(actor.environmentId, projectId);
      return row === null ? null : { revision: row.revision, configuration: row.configuration };
    });

    const setProjectRegistry = Effect.fn("SuiteContext.setProjectRegistry")(function* (
      { projectId, configuration, expectedRevision }: LinxSetSuiteProjectRegistryInput,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor?.canManageSuiteProjectAccess !== true) {
        return yield* Effect.fail(
          failure("forbidden", "Project access administration is required."),
        );
      }
      if (
        Option.isNone(decodeRegistryInput(configuration)) ||
        !validSuiteProjectRegistry(configuration)
      ) {
        return yield* Effect.fail(
          failure("invalid_request", "The project registry has invalid work ancestry or paths."),
        );
      }
      const cwd = yield* projectRoot(projectId);
      const json = canonicalExpertV2Json(configuration);
      const revision = expectedRevision + 1;
      const changed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (expectedRevision === 0) {
              return yield* sql`
            INSERT INTO suite_project_registry (environment_id, project_id, workspace_root, revision, configuration_json)
            VALUES (${actor.environmentId}, ${projectId}, ${cwd}, ${revision}, ${json})
            ON CONFLICT (environment_id, project_id) DO NOTHING
            RETURNING revision
          `;
            }
            return yield* sql`
          UPDATE suite_project_registry
          SET workspace_root = ${cwd}, revision = ${revision}, configuration_json = ${json}
          WHERE environment_id = ${actor.environmentId} AND project_id = ${projectId}
            AND revision = ${expectedRevision}
          RETURNING revision
        `;
          }),
        )
        .pipe(Effect.mapError(() => storageFailure));
      if (changed.length === 0) {
        return yield* Effect.fail(
          failure("revision_conflict", "The project registry revision changed."),
        );
      }
      return { revision, configuration };
    });

    const assertScratchProject = Effect.fn("SuiteContext.assertScratchProject")(function* (
      projectId: ProjectId,
    ) {
      const project = yield* projects.get(projectId).pipe(Effect.mapError(() => unavailable));
      if (Option.isNone(scratchProjects)) return yield* Effect.fail(unavailable);
      if (
        Option.isNone(project) ||
        project.value.archivedAt !== null ||
        project.value.deletedAt !== null ||
        !(yield* scratchProjects.value.isScratchProject(projectId))
      ) {
        return yield* Effect.fail(unavailable);
      }
    });

    const resolveWork = Effect.fn("SuiteContext.resolveWork")(function* (
      projectId: ProjectId,
      scope: LinxSuiteWorkScope,
      actor: SuiteContextActor,
    ) {
      if (
        Option.isSome(scratchProjects) &&
        (yield* scratchProjects.value.isScratchProject(projectId))
      ) {
        return yield* Effect.fail(unavailable);
      }
      const cwd = yield* projectRoot(projectId);
      const registry = yield* readRegistry(actor.environmentId, projectId);
      if (registry !== null && registry.cwd !== cwd) return yield* Effect.fail(unavailable);
      const configuration = registry?.configuration ?? null;
      const work = resolveSuiteScope(configuration, scope, actor.actor);
      if (work === null) return yield* Effect.fail(unavailable);
      return { cwd, configuration, work, revision: registry?.revision ?? 0 };
    });

    const resolveContextWork = Effect.fn("SuiteContext.resolveContextWork")(function* (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
    ) {
      if (context.environmentId !== actor.environmentId) return yield* Effect.fail(unavailable);
      if (context.scope.kind === "scratch") {
        if (context.ownerActor !== actor.actor) return yield* Effect.fail(unavailable);
        yield* assertScratchProject(context.projectId);
        if (context.scopeRoot !== "" || context.workspaceRoot !== null) {
          return yield* Effect.fail(unavailable);
        }
        return { kind: "scratch" } as const;
      }
      const current = yield* resolveWork(context.projectId, context.scope, actor);
      if (
        (current.work.folder?.root ?? "") !== context.scopeRoot ||
        (context.workspaceRoot === null
          ? current.configuration !== null
          : context.workspaceRoot !== current.cwd)
      ) {
        return yield* Effect.fail(unavailable);
      }
      return { kind: "work", ...current } as const;
    });

    const references = (id: string) =>
      sql<ReferenceRow>`
    SELECT selector_key, relative_path, version_policy, required_for_json, resource_path, sha256, available, link_source_json
    FROM suite_context_references WHERE suite_context_id = ${id} ORDER BY selector_key
  `.pipe(Effect.mapError(() => storageFailure));

    const read = Effect.fn("SuiteContext.read")(function* (id: string, includeClosed = false) {
      const [row] =
        yield* sql<ContextRow>`SELECT * FROM suite_contexts WHERE suite_context_id = ${id}`.pipe(
          Effect.mapError(() => storageFailure),
        );
      if (row === undefined || (!includeClosed && row.closed_at !== null))
        return yield* Effect.fail(unavailable);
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
      let snapshot: SuiteV2SnapshotContent | null = null;
      if (Option.isSome(content)) {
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
        snapshot = content.value;
      } else {
        const legacy = decodeLegacySnapshot(frozen.content_json);
        if (Option.isNone(legacy)) return yield* Effect.fail(integrity);
        const historical = decodeLegacySuiteV2Snapshot(legacy.value);
        if (Option.isNone(historical)) return yield* Effect.fail(integrity);
        const legacyEvidence = yield* Effect.try({
          try: () => fingerprintLegacySuiteV2(historical.value),
          catch: () => integrity,
        });
        if (
          legacyEvidence.canonical !== frozen.content_json ||
          legacyEvidence.suiteSnapshotId !== row.suite_snapshot_id ||
          legacyEvidence.contentHash !== frozen.content_hash ||
          historical.value.suiteId !== frozen.suite_id ||
          historical.value.suiteRevision !== frozen.revision
        )
          return yield* Effect.fail(integrity);
        // Historical snapshots keep their `gates[]` bytes on disk. The runtime only exposes
        // a normalized read-only view with no Workflows; nothing is rewritten.
        const { gates: _gates, ...legacyConfiguration } = historical.value.configuration;
        snapshot = {
          version: 2,
          suiteId: historical.value.suiteId,
          suiteRevision: historical.value.suiteRevision,
          configuration: {
            ...legacyConfiguration,
            workflows: [],
          } as unknown as SuiteV2SnapshotContent["configuration"],
          resolvedSeats: historical.value.resolvedSeats,
          resolvedWorkflows: [],
        };
      }
      if (snapshot === null) return yield* Effect.fail(integrity);
      if (isMalformedStoredTaskPermission(row.task_permission_json)) {
        return yield* Effect.fail(integrity);
      }
      return {
        suiteContextId: id,
        environmentId: row.environment_id,
        ownerActor: row.owner_actor,
        projectId: ProjectId.make(row.project_id),
        suiteSnapshotId: row.suite_snapshot_id,
        scope: scope.value,
        scopeRoot: row.scope_root,
        workspaceRoot: row.workspace_root,
        snapshot,
        modelSelection: model?.value ?? null,
        taskPermission: decodeStoredTaskPermission(row.task_permission_json),
        contextRevision: row.context_revision,
      } satisfies ResolvedSuiteContext;
    });

    const authorizeOpenMember = Effect.fn("SuiteContext.authorizeOpenMember")(function* (
      id: string,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(unavailable);
      const context = yield* read(id);
      yield* resolveContextWork(context, actor);
      return context;
    });

    const authorizeHistory = Effect.fn("SuiteContext.authorizeHistory")(function* (
      id: string,
      actor: SuiteContextActor | undefined,
    ) {
      if (actor === undefined) return yield* Effect.fail(unavailable);
      const context = yield* read(id, true);
      yield* resolveContextWork(context, actor);
      return context;
    });

    const contextWork = Effect.fn("SuiteContext.nativeWork")(function* (id: string) {
      const native = yield* Effect.fromOption(projection, () => storageFailure);
      const roots = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM suite_frontstage_slots WHERE suite_context_id = ${id}
      `.pipe(Effect.mapError(() => storageFailure));
      const delegations = yield* sql<{ child_thread_id: string }>`
        SELECT child_thread_id FROM suite_v2_delegations WHERE suite_context_id = ${id}
          AND state IN ('pending', 'accepted')
      `.pipe(Effect.mapError(() => storageFailure));
      const threads = yield* Effect.forEach(
        [
          ...roots.map((root) => root.thread_id),
          ...delegations.map((child) => child.child_thread_id),
        ],
        (value) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(value);
            const shell = yield* native.getThreadShell(threadId);
            if (shell === null || shell.deletedAt !== null) return { threadId, runs: [] };
            const { runs } = yield* native.getThreadRecords(threadId, ["runs"]);
            return { threadId, runs: runs.filter(({ status }) => !isTerminalRunStatus(status)) };
          }).pipe(Effect.mapError(() => storageFailure)),
        { concurrency: 4 },
      );
      return { roots, threads, pendingDelegations: delegations.length };
    });

    const getState = Effect.fn("SuiteContext.getState")(function* (
      id: string,
      actor: SuiteContextActor | undefined,
      includePending?: boolean,
      parentThreadId?: ThreadId,
      cursor?: string,
    ) {
      const context = yield* authorizeHistory(id, actor);
      if (cursor !== undefined && parentThreadId === undefined)
        return yield* Effect.fail(unavailable);
      if (includePending === true && context.ownerActor !== actor?.actor) {
        return yield* Effect.fail(unavailable);
      }
      const [row] = yield* sql<{
        readonly closed_at: string | null;
        readonly drained_at: string | null;
        readonly context_worktree_path: string | null;
        readonly context_branch: string | null;
        readonly context_head_sha: string | null;
        readonly write_lease_thread_id: string | null;
        readonly main_workspace_dirty: 0 | 1;
        readonly pending_parallel_merges: number;
      }>`
        SELECT closed_at, drained_at, context_worktree_path, context_branch,
               context_head_sha, write_lease_thread_id, main_workspace_dirty,
               (SELECT COUNT(*) FROM suite_v2_delegations
                WHERE suite_context_id = ${id} AND workspace_mode = 'parallel'
                  AND merge_status IN ('pending', 'conflict') AND result_commit_sha IS NOT NULL
               ) AS pending_parallel_merges
        FROM suite_contexts WHERE suite_context_id = ${id}
      `.pipe(Effect.mapError(() => storageFailure));
      if (row === undefined) return yield* Effect.fail(unavailable);
      const worktreeFields = {
        contextWorktreePath: row.context_worktree_path,
        contextBranch: row.context_branch,
        contextHeadSha: row.context_head_sha,
        writeLeaseThreadId:
          row.write_lease_thread_id === null ? null : ThreadId.make(row.write_lease_thread_id),
        mainWorkspaceDirty: row.main_workspace_dirty === 1,
        pendingParallelMerges: row.pending_parallel_merges,
      };
      if (parentThreadId !== undefined) {
        if (!actor || !isMainListThread(parentThreadId)) return yield* Effect.fail(unavailable);
        const native = yield* Effect.fromOption(projection, () => storageFailure);
        const [slot] = yield* sql<{ member_key: string }>`
          SELECT s.member_key FROM suite_frontstage_slots s
          JOIN thread_expert_bindings b ON b.t3_thread_id=s.thread_id
            AND b.suite_context_id=s.suite_context_id AND b.member_key=s.member_key
            AND b.t3_project_id=${context.projectId} AND b.suite_snapshot_id=${context.suiteSnapshotId}
          WHERE s.suite_context_id=${id} AND s.thread_id=${parentThreadId}
            AND s.actor=${actor.actor} AND s.environment_id=${context.environmentId}
        `.pipe(Effect.mapError(() => storageFailure));
        if (!slot) return yield* Effect.fail(unavailable);
        const parent = yield* native
          .getThreadShell(parentThreadId)
          .pipe(Effect.mapError(() => storageFailure));
        if (!parent || parent.deletedAt !== null || parent.projectId !== context.projectId)
          return yield* Effect.fail(unavailable);
        const rows = yield* sql<{
          task_id: string;
          parent_run_id: string;
          child_thread_id: string;
          member_key: string;
          command_id: string;
          snapshot_id: string | null;
          workspace_mode: LinxSuiteDelegationWorkspaceMode;
          base_commit_sha: string | null;
          result_commit_sha: string | null;
          changed_files_json: string | null;
          merge_status: LinxSuiteDelegationMergeStatus;
        }>`
          SELECT d.task_id,d.parent_run_id,d.child_thread_id,d.member_key,d.command_id,b.snapshot_id,
                 d.workspace_mode,d.base_commit_sha,d.result_commit_sha,d.changed_files_json,d.merge_status
          FROM suite_v2_delegations d LEFT JOIN thread_expert_bindings b
            ON b.t3_thread_id=d.child_thread_id AND b.parent_thread_id=d.parent_thread_id
            AND b.suite_context_id=d.suite_context_id AND b.member_key=d.member_key
            AND b.suite_snapshot_id=${context.suiteSnapshotId} AND b.t3_project_id=${context.projectId}
          WHERE d.suite_context_id=${id} AND d.environment_id=${context.environmentId}
            AND d.actor=${actor.actor} AND d.parent_thread_id=${parentThreadId}
            AND d.state IN ('accepted','released') AND d.task_id > ${cursor ?? ""}
          ORDER BY d.task_id LIMIT 51
        `.pipe(Effect.mapError(() => storageFailure));
        const page = rows.slice(0, 50);
        const tasks =
          page.length === 0
            ? []
            : (yield* native
                .getThreadRecords(parentThreadId, ["subagents"], {
                  subagentIds: page.map((d) => NodeId.make(d.task_id)),
                })
                .pipe(Effect.mapError(() => storageFailure))).subagents;
        const delegations: Array<NonNullable<LinxSuiteContextState["delegations"]>[number]> = [];
        for (const d of page) {
          const commandId = CommandId.make(d.command_id);
          const task = tasks.find((t) => t.id === d.task_id);
          if (
            !task ||
            task.origin !== "app_owned" ||
            task.threadId !== parentThreadId ||
            task.runId !== d.parent_run_id ||
            task.childThreadId !== d.child_thread_id ||
            !d.snapshot_id ||
            !context.snapshot.resolvedSeats.some(
              (s) => s.memberKey === d.member_key && s.snapshotId === d.snapshot_id,
            ) ||
            IdAllocator.derive.delegatedTaskThread({ commandId }) !== d.child_thread_id ||
            IdAllocator.derive.delegatedTaskNode({ commandId }) !== d.task_id
          )
            return yield* Effect.fail(unavailable);
          if (delegations.at(-1)?.taskId === task.id) continue;
          delegations.push({
            taskId: task.id,
            parentThreadId,
            memberKey: d.member_key,
            status: task.status,
            updatedAt: DateTime.formatIso(task.updatedAt),
            childThreadId: ThreadId.make(d.child_thread_id),
            ...(task.completionDelivery ? { delivery: task.completionDelivery.state } : {}),
            workspaceMode: d.workspace_mode,
            baseCommitSha: d.base_commit_sha,
            resultCommitSha: d.result_commit_sha,
            mergeStatus: d.merge_status,
            changedFiles: [...parseChangedFilesJson(d.changed_files_json)],
          });
        }
        yield* authorizeHistory(id, actor);
        const pendingSummary =
          includePending === true && row.drained_at === null
            ? yield* contextWork(id).pipe(
                Effect.map(({ threads, pendingDelegations }) => ({
                  pendingRuns: threads.reduce((total, thread) => total + thread.runs.length, 0),
                  pendingDelegations,
                })),
              )
            : { pendingRuns: 0, pendingDelegations: 0 };
        return {
          suiteContextId: id,
          status: row.closed_at === null ? "open" : row.drained_at === null ? "draining" : "closed",
          pendingRuns: pendingSummary.pendingRuns,
          pendingDelegations: pendingSummary.pendingDelegations,
          ...worktreeFields,
          delegations,
          ...(rows.length > 50 ? { nextCursor: page[49]!.task_id } : {}),
        } satisfies LinxSuiteContextState;
      }
      if ((row.closed_at === null && includePending !== true) || row.drained_at !== null) {
        return {
          suiteContextId: id,
          status: row.closed_at === null ? "open" : "closed",
          pendingRuns: 0,
          pendingDelegations: 0,
          ...worktreeFields,
        } satisfies LinxSuiteContextState;
      }
      const { threads, pendingDelegations } = yield* contextWork(id);
      return {
        suiteContextId: id,
        status: row.closed_at === null ? "open" : "draining",
        pendingRuns: threads.reduce((total, thread) => total + thread.runs.length, 0),
        pendingDelegations,
        ...worktreeFields,
      } satisfies LinxSuiteContextState;
    });

    const close = Effect.fn("SuiteContext.close")(function* (
      id: string,
      actor: SuiteContextActor | undefined,
    ) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const context = yield* authorizeHistory(id, actor);
            if (context.ownerActor !== actor?.actor) return yield* Effect.fail(unavailable);
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
            UPDATE suite_contexts SET closed_at = ${now}, context_revision = context_revision + 1
            WHERE suite_context_id = ${id} AND closed_at IS NULL
          `;
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storageFailure)));
      return yield* getState(id, actor);
    });

    const reconcileClosed = Effect.fn("SuiteContext.reconcileClosed")(function* () {
      const native = yield* ThreadManagementService;
      const closing = yield* sql<{ suite_context_id: string }>`
        SELECT suite_context_id FROM suite_contexts WHERE closed_at IS NOT NULL AND drained_at IS NULL
      `.pipe(Effect.mapError(() => storageFailure));
      yield* Effect.forEach(
        closing,
        ({ suite_context_id: id }) =>
          Effect.gen(function* () {
            const { roots, threads, pendingDelegations } = yield* contextWork(id);
            if (pendingDelegations === 0 && threads.every(({ runs }) => runs.length === 0)) {
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
              UPDATE suite_contexts SET drained_at = ${now}
              WHERE suite_context_id = ${id} AND closed_at IS NOT NULL AND drained_at IS NULL
            `;
              return;
            }
            const context = yield* read(id, true);
            if (pendingDelegations !== 0) {
              for (const { thread_id } of roots) {
                const threadId = ThreadId.make(thread_id);
                yield* native
                  .stopDelegatedTasks({
                    threadId,
                    commandId: CommandId.make(`suite:close:${id}:${threadId}:delegations`),
                    reason: "Suite Context closed.",
                  })
                  .pipe(Effect.ignore);
              }
            }
            for (const { threadId, runs } of threads) {
              for (const run of runs) {
                yield* native
                  .interruptThread({
                    projectId: context.projectId,
                    threadId,
                    runId: run.id,
                    commandId: CommandId.make(`suite:close:${id}:${run.id}`),
                    reason: "Suite Context closed.",
                  })
                  .pipe(Effect.ignore);
              }
            }
          }).pipe(Effect.ignore({ log: true })),
        { discard: true },
      );
    });

    const workspaceSeats = Effect.fn("SuiteContext.workspaceSeats")(function* (
      suiteId: string,
      configuration: LinxSuiteV2Configuration,
    ) {
      const seats = [
        ...(configuration.coordinator === undefined ? [] : [configuration.coordinator]),
        ...configuration.specialists,
      ];
      const available = yield* Effect.filter(seats, (seat) =>
        seat.enabled
          ? suite.assertActiveSeat(suiteId, seat).pipe(Effect.isSuccess)
          : Effect.succeed(false),
      );
      return available.map(({ memberKey, title, roleType }) => ({ memberKey, title, roleType }));
    });

    const workspaceCatalog = Effect.fn("SuiteContext.workspaceCatalog")(function* (
      projectId: ProjectId,
      actor: SuiteContextActor | undefined,
      scope: LinxSuiteContextScope = { kind: "project" },
    ) {
      if (actor === undefined) return yield* Effect.fail(unavailable);
      if (scope.kind === "scratch") yield* assertScratchProject(projectId);
      else yield* resolveWork(projectId, scope, actor);
      const native = yield* Effect.fromOption(projection, () => storageFailure);
      const mayOpenWorkspace = (configuration: LinxSuiteV2Configuration) =>
        scope.kind === "scratch"
          ? true
          : configuration.policy.sandbox !== "workspace-write" || actor.canWriteProjectFiles;
      const revisions = yield* suite.listActive().pipe(Effect.mapError(() => storageFailure));
      const suites = yield* Effect.forEach(
        revisions.filter(({ configuration }) => mayOpenWorkspace(configuration)),
        (revision) =>
          Effect.gen(function* () {
            const seats = yield* workspaceSeats(revision.suiteId, revision.configuration);
            const totalEnabled =
              revision.configuration.specialists.filter((seat) => seat.enabled).length +
              (revision.configuration.coordinator?.enabled === true ? 1 : 0);
            return {
              suiteId: revision.suiteId,
              revision: revision.revision,
              name: revision.configuration.name,
              seats: seats.length === totalEnabled ? seats : [],
              workflows: (revision.configuration.workflows ?? []).map(({ workflowId, title }) => ({
                workflowId,
                title,
              })),
            };
          }),
      );
      const rows = yield* sql<{
        suite_context_id: string;
        closed_at: string | null;
        drained_at: string | null;
      }>`
        SELECT suite_context_id, closed_at, drained_at FROM suite_contexts AS context
        WHERE environment_id = ${actor.environmentId} AND project_id = ${projectId}
          AND (owner_actor = ${actor.actor} OR EXISTS (
            SELECT 1 FROM suite_frontstage_slots AS slot
            WHERE slot.suite_context_id = context.suite_context_id AND slot.actor = ${actor.actor}
          ))
        ORDER BY created_at DESC, suite_context_id
      `.pipe(Effect.mapError(() => storageFailure));
      const contexts = yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const context = yield* authorizeHistory(row.suite_context_id, actor).pipe(Effect.option);
          if (Option.isNone(context)) return null;
          const { suiteId, configuration } = context.value.snapshot;
          const seats =
            row.closed_at === null && mayOpenWorkspace(configuration)
              ? yield* workspaceSeats(suiteId, configuration)
              : [];
          const members = yield* sql<{
            thread_id: string;
            member_key: string;
            active: number;
          }>`
            SELECT thread_id, member_key,
              (released_at IS NULL AND closing_command_id IS NULL) AS active
            FROM suite_frontstage_slots
            WHERE suite_context_id = ${row.suite_context_id} AND actor = ${actor.actor} AND environment_id = ${actor.environmentId}
          `.pipe(Effect.mapError(() => storageFailure));
          const threads = yield* Effect.forEach(
            members.filter((member) => isMainListThread(ThreadId.make(member.thread_id))),
            (member) =>
              Effect.gen(function* () {
                const shell = yield* native
                  .getThreadShell(ThreadId.make(member.thread_id))
                  .pipe(Effect.mapError(() => storageFailure));
                if (shell === null || shell.deletedAt !== null || shell.projectId !== projectId)
                  return null;
                return {
                  threadId: shell.id,
                  title: shell.title,
                  memberKey: member.member_key,
                  active:
                    member.active === 1 && row.closed_at === null && shell.archivedAt === null,
                  entryKind:
                    member.member_key === configuration.coordinator?.memberKey
                      ? ("coordinator-root" as const)
                      : ("direct-member-root" as const),
                  createdAt: DateTime.toEpochMillis(shell.createdAt),
                };
              }),
            { concurrency: 6 },
          );
          const delegationRows = yield* sql<{
            parent_thread_id: string;
            child_thread_id: string;
            member_key: string;
            task_id: string;
            parent_run_id: string;
            instance_id: string;
            driver_kind: string | null;
            state: string;
            workspace_mode: LinxSuiteDelegationWorkspaceMode | null;
            base_commit_sha: string | null;
            result_commit_sha: string | null;
            changed_files_json: string | null;
            merge_status: LinxSuiteDelegationMergeStatus | null;
            recovery_diagnostic: string | null;
            updated_at: string | null;
          }>`
            SELECT parent_thread_id, child_thread_id, member_key, task_id,
                   parent_run_id, instance_id, driver_kind, state,
                   workspace_mode, base_commit_sha, result_commit_sha, changed_files_json,
                   merge_status, recovery_diagnostic, updated_at
            FROM suite_v2_delegations
            WHERE suite_context_id = ${row.suite_context_id} AND environment_id = ${actor.environmentId}
              AND actor = ${actor.actor}
              AND EXISTS (
                SELECT 1 FROM thread_expert_bindings AS parent_binding
                WHERE parent_binding.t3_thread_id = suite_v2_delegations.parent_thread_id
                  AND parent_binding.suite_context_id = ${row.suite_context_id}
                  AND parent_binding.member_key IS NOT NULL
              )
            ORDER BY created_at ASC, task_id ASC
          `.pipe(Effect.mapError(() => storageFailure));
          const children = yield* Effect.forEach(delegationRows, (delegation) =>
            Effect.gen(function* () {
              const shell = yield* native
                .getThreadShell(ThreadId.make(delegation.child_thread_id))
                .pipe(Effect.mapError(() => storageFailure));
              const parentShell = yield* native
                .getThreadShell(ThreadId.make(delegation.parent_thread_id))
                .pipe(Effect.mapError(() => storageFailure));
              if (
                parentShell === null ||
                parentShell.deletedAt !== null ||
                parentShell.projectId !== projectId ||
                (shell !== null && (shell.deletedAt !== null || shell.projectId !== projectId))
              )
                return null;
              const records = yield* native
                .getThreadRecords(ThreadId.make(delegation.parent_thread_id), ["subagents"], {
                  subagentIds: [NodeId.make(delegation.task_id)],
                })
                .pipe(Effect.orElseSucceed(() => ({ subagents: [] }) as never));
              const task = records.subagents.find((entry) => entry.id === delegation.task_id);
              if (
                task !== undefined &&
                (task.origin !== "app_owned" ||
                  task.threadId !== delegation.parent_thread_id ||
                  task.runId !== delegation.parent_run_id ||
                  task.childThreadId !== delegation.child_thread_id)
              ) {
                return null;
              }
              if (task === undefined && shell === null) return null;
              const binding = yield* sql<{ snapshot_id: string; suite_context_id: string }>`
                SELECT snapshot_id, suite_context_id FROM thread_expert_bindings
                WHERE t3_thread_id = ${delegation.child_thread_id}
              `.pipe(Effect.orElseSucceed(() => []));
              const childBinding = binding[0];
              if (
                childBinding !== undefined &&
                (childBinding.suite_context_id !== row.suite_context_id ||
                  childBinding.snapshot_id === "")
              ) {
                return null;
              }
              const failureReason =
                delegation.recovery_diagnostic ??
                (delegation.state === "failed" ? "delegation_failed" : undefined);
              return {
                threadId: ThreadId.make(delegation.child_thread_id),
                title: shell?.title ?? delegation.task_id,
                memberKey: delegation.member_key,
                active:
                  delegation.state !== "failed" &&
                  delegation.state !== "released" &&
                  (shell?.archivedAt ?? null) === null,
                entryKind: "delegated-child" as const,
                parentThreadId: ThreadId.make(delegation.parent_thread_id),
                taskId: delegation.task_id,
                status: task?.status ?? delegation.state,
                ...(failureReason === undefined ? {} : { failureReason }),
                result: task?.result ?? null,
                ...(delegation.workspace_mode !== null
                  ? { workspaceMode: delegation.workspace_mode }
                  : {}),
                ...(delegation.merge_status !== null
                  ? { mergeStatus: delegation.merge_status }
                  : {}),
                changedFiles: [...parseChangedFilesJson(delegation.changed_files_json)],
                baseCommitSha: delegation.base_commit_sha,
                resultCommitSha: delegation.result_commit_sha,
                ...(delegation.updated_at !== null
                  ? { updatedAt: String(delegation.updated_at) }
                  : {}),
              };
            }),
          );
          const visible = threads
            .filter((item) => item !== null)
            .sort((a, b) => a.createdAt - b.createdAt);
          const visibleChildren = children
            .filter((item): item is NonNullable<typeof item> => item !== null)
            .sort((a, b) => a.title.localeCompare(b.title));
          return {
            suiteContextId: row.suite_context_id,
            suiteId,
            name: visible[0]?.title ?? configuration.name,
            canClose: context.value.ownerActor === actor.actor,
            status:
              row.closed_at === null
                ? ("open" as const)
                : row.drained_at === null
                  ? ("draining" as const)
                  : ("closed" as const),
            seats,
            threads: [
              ...visible.map(({ createdAt: _createdAt, ...thread }) => thread),
              ...visibleChildren,
            ],
          };
        }),
      );
      return {
        enabled: true,
        suites: suites.filter(({ seats }) => seats.length > 0),
        contexts: contexts.filter((item) => item !== null),
      } satisfies LinxSuiteWorkspaceCatalog;
    });

    const canonicalLinkPath = Effect.fn("SuiteContext.canonicalLinkPath")(function* (
      cwd: string,
      relativePath: string,
    ) {
      if (!isSafeReferencePath(relativePath)) return false;
      const absolute = path.join(cwd, ...relativePath.split("/"));
      const actual = yield* fs.realPath(absolute).pipe(Effect.option);
      return Option.isSome(actual) && actual.value === absolute;
    });

    const within = (root: string, candidate: string) => {
      const relative = path.relative(root, candidate);
      return (
        relative === "" ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
      );
    };

    const resolveLinkedSource = Effect.fn("SuiteContext.resolveLinkedSource")(function* (
      sourceProjectId: ProjectId,
      sourceRoot: string,
      environmentId: string,
      outgoing: SuiteOutboundReference,
      actor?: string,
    ) {
      if (outgoing.targetProjectId === sourceProjectId) return null;
      const target = yield* Effect.all([
        projectRoot(outgoing.targetProjectId),
        readRegistry(environmentId, outgoing.targetProjectId),
      ]).pipe(Effect.option);
      if (Option.isNone(target)) return null;
      const [cwd, registry] = target.value;
      if (
        registry === null ||
        registry.cwd !== cwd ||
        within(sourceRoot, cwd) ||
        within(cwd, sourceRoot)
      ) {
        return null;
      }
      const permission = incomingSuiteReferenceGrant(
        registry.configuration,
        sourceProjectId,
        outgoing,
        actor,
      );
      if (permission === null) return null;
      return {
        cwd,
        relativePath: outgoing.targetPath,
        grant: permission.grant,
        binding: canonicalExpertV2Json({
          projectId: outgoing.targetProjectId,
          root: cwd,
          path: outgoing.targetPath,
          scope: permission.scope,
        }),
      };
    });

    const resolveReadableTarget = Effect.fn("SuiteContext.resolveReadableTarget")(function* (
      resolved: Effect.Success<ReturnType<typeof resolveContextWork>>,
      context: ResolvedSuiteContext,
      entry: ReferenceRow,
      actor: SuiteContextActor,
      memberKey?: string,
    ) {
      if (
        resolved.kind !== "work" ||
        !actor.canReadProjectFiles ||
        !canReadContextReferences(context)
      )
        return null;
      const seat =
        memberKey === undefined ? undefined : { suiteId: context.snapshot.suiteId, memberKey };
      const grant = suiteReferenceGrant(resolved.configuration, resolved.work, entry.relative_path);
      if (grant === undefined || !canReadSuiteReference(grant, actor.actor, seat)) return null;

      const outgoing = outgoingSuiteReference(resolved.configuration, entry.relative_path);
      if (entry.link_source_json === null) {
        return outgoing === undefined
          ? { cwd: resolved.cwd, relativePath: entry.relative_path }
          : null;
      }
      if (outgoing?.alias !== entry.relative_path) return null;
      const target = yield* resolveLinkedSource(
        context.projectId,
        resolved.cwd,
        context.environmentId,
        outgoing,
        actor.actor,
      );
      if (
        target === null ||
        target.binding !== entry.link_source_json ||
        !canReadSuiteReference(target.grant, actor.actor, seat) ||
        !(yield* canonicalLinkPath(target.cwd, target.relativePath))
      )
        return null;
      return target;
    });

    const visibleCatalog = Effect.fn("SuiteContext.visibleCatalog")(function* (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
    ) {
      const resolved = yield* resolveContextWork(context, actor);
      const entries =
        resolved.kind === "work" && actor.canReadProjectFiles && canReadContextReferences(context)
          ? yield* references(context.suiteContextId)
          : [];
      const visible = yield* Effect.filter(entries, (entry) =>
        Effect.gen(function* () {
          const target = yield* resolveReadableTarget(resolved, context, entry, actor);
          if (target === null) return false;
          if (entry.version_policy === "pinAtOpen") return entry.available === 1;
          return (yield* readProjectReference(target.cwd, target.relativePath)) !== null;
        }),
      );
      return {
        suiteContextId: context.suiteContextId,
        suiteSnapshotId: context.suiteSnapshotId,
        contextRevision: context.contextRevision,
        references: visible.map((entry) => ({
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
      if (!isSafeReferencePath(relativePath)) return null;
      const content = yield* workspace
        .readFile({ cwd, relativePath, allowMissing: true, canonicalOnly: true })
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
      if (input.taskPermission?.chat === false) {
        return yield* Effect.fail(failure("forbidden", "A Suite task requires chat capability."));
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
          Effect.andThen(
            suite.resolveWorkflows(
              {
                suiteId: replay.snapshot.suiteId,
                revision: replay.snapshot.suiteRevision,
                configuration: replay.snapshot.configuration,
              },
              replay.snapshot.resolvedWorkflows,
            ),
          ),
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
      const scratch = input.scope.kind === "scratch";
      if (scratch && input.sessionProtocol !== 1) {
        return yield* Effect.fail(
          failure("incompatible", "Scratch Suite sessions require the new session protocol."),
        );
      }
      if (scratch) {
        yield* assertScratchProject(input.projectId);
      }
      let cwd: string | null = null;
      let scopeRoot = "";
      let registryRevision = 0;
      const directoryWorkScope = input.scope.kind === "scratch" ? null : input.scope;
      const directory: ReadonlyArray<{
        readonly entry: {
          readonly key: string;
          readonly relativePath: string;
          readonly versionPolicy: "pinAtOpen" | "follow";
          readonly requiredFor: ReadonlyArray<string>;
        };
        readonly available: boolean;
        readonly bytes: Uint8Array | null;
        readonly linkSource: string | null;
      }> = yield* directoryWorkScope === null
        ? Effect.succeed([])
        : Effect.gen(function* () {
            const resolved = yield* resolveWork(input.projectId, directoryWorkScope, actor);
            cwd = resolved.cwd;
            registryRevision = resolved.revision;
            const { configuration, work } = resolved;
            scopeRoot = work.folder?.root ?? "";
            const builtin = (key: string, relativePath: string) =>
              ({
                key,
                relativePath,
                versionPolicy: "pinAtOpen",
                requiredFor: [],
              }) as const;
            const builtins = [
              builtin("$project", configuration?.projectEntry ?? "PROJECT.md"),
              builtin("$index", configuration?.projectIndex ?? "index.md"),
            ];
            if (work.folder !== undefined) {
              builtins.push(
                builtin("$scope-definition", scopeRoot + "/" + work.folder.definition),
                builtin("$scope-index", scopeRoot + "/" + work.folder.index),
              );
            }
            const builtinKeys = new Set(builtins.map(({ key }) => key));
            if (revision.configuration.referenceSelectors.some(({ key }) => builtinKeys.has(key))) {
              return yield* Effect.fail(
                failure("invalid_request", "A reference selector uses a reserved project key."),
              );
            }
            const selectors = revision.configuration.referenceSelectors.map((entry) => ({
              ...entry,
              relativePath:
                entry.base === "workScope" && scopeRoot !== ""
                  ? scopeRoot + "/" + entry.relativePath
                  : entry.relativePath,
            }));
            return yield* Effect.forEach([...builtins, ...selectors], (entry) =>
              Effect.gen(function* () {
                // A caller's own grant does not determine which approved entries get pinned.
                const sourceGrant = suiteReferenceGrant(configuration, work, entry.relativePath);
                const outgoing = outgoingSuiteReference(configuration, entry.relativePath);
                const linked =
                  outgoing?.alias === entry.relativePath && sourceGrant !== undefined
                    ? yield* resolveLinkedSource(
                        input.projectId,
                        resolved.cwd,
                        actor.environmentId,
                        outgoing,
                      )
                    : null;
                const target =
                  outgoing === undefined
                    ? { cwd: resolved.cwd, relativePath: entry.relativePath }
                    : linked;
                const bytes =
                  sourceGrant === undefined || target === null
                    ? null
                    : yield* readProjectReference(target.cwd, target.relativePath);
                return {
                  entry,
                  available: bytes !== null,
                  bytes: entry.versionPolicy === "pinAtOpen" ? bytes : null,
                  linkSource: outgoing === undefined ? null : (linked?.binding ?? "null"),
                };
              }),
            );
          });

      const opened = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const prior = (yield* requestReceipt)[0];
            if (prior !== undefined) return yield* readReceipt(prior);
            if (scratch) {
              yield* assertScratchProject(input.projectId).pipe(
                Effect.mapError(() =>
                  failure(
                    "revision_conflict",
                    "The No project container changed while opening the Suite Context.",
                  ),
                ),
              );
            } else {
              const current = yield* resolveWork(input.projectId, input.scope, actor);
              if (current.revision !== registryRevision || current.cwd !== cwd) {
                return yield* Effect.fail(
                  failure(
                    "revision_conflict",
                    "Project access changed while opening the Suite Context.",
                  ),
                );
              }
            }
            const resolvedSeats = yield* suite.assertActive(input.suiteId).pipe(
              Effect.andThen(suite.resolveSeats(revision.configuration, true)),
              Effect.mapError(() =>
                failure(
                  "dependency_missing",
                  "The Suite or an enabled Expert revision is unavailable.",
                ),
              ),
            );
            const resolvedWorkflows = yield* suite
              .resolveWorkflows(revision)
              .pipe(
                Effect.mapError(() =>
                  failure(
                    "dependency_missing",
                    "A frozen Workflow Skill is missing or its hash changed.",
                  ),
                ),
              );
            const snapshot = {
              version: 2,
              suiteId: revision.suiteId,
              suiteRevision: revision.revision,
              configuration: revision.configuration,
              resolvedSeats,
              resolvedWorkflows,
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
            const [existingSnapshot] = yield* sql<{ content_hash: string; content_json: string }>`
              SELECT content_hash, content_json FROM suite_snapshots WHERE suite_snapshot_id = ${fixed.suiteSnapshotId}
            `;
            if (
              existingSnapshot?.content_hash !== fixed.contentHash ||
              existingSnapshot.content_json !== fixed.canonical
            ) {
              return yield* Effect.fail(integrity);
            }
            const id = `sctx_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
            let taskPermission = resolveRequestedTaskPermission(input.taskPermission, {
              scope: scratch ? "scratch" : "project",
              canReadProjectFiles: actor.canReadProjectFiles,
              canWriteProjectFiles: actor.canWriteProjectFiles === true,
              seat: {},
            });
            if (revision.configuration.policy.sandbox === "read-only") {
              taskPermission = {
                ...taskPermission,
                projectWrite: false,
                scratchWrite: false,
              };
              if (
                input.taskPermission?.projectWrite === true ||
                input.taskPermission?.scratchWrite === true
              ) {
                return yield* Effect.fail(
                  failure(
                    "forbidden",
                    "Requested task capabilities are unavailable under this Suite's read-only policy.",
                  ),
                );
              }
            }
            const reasons = taskPermissionDenialReasons(input.taskPermission, taskPermission);
            if (reasons.length > 0) {
              return yield* Effect.fail(
                failure(
                  "forbidden",
                  `Requested task capabilities are unavailable: ${reasons.join(", ")}.`,
                ),
              );
            }
            yield* sql`
        INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, scope_root, workspace_root, launch_model_json, task_permission_json, created_at)
        VALUES (${id}, ${actor.environmentId}, ${input.projectId}, ${actor.actor}, ${fixed.suiteSnapshotId},
          ${canonicalExpertV2Json(input.scope)}, ${scopeRoot}, ${cwd}, ${input.modelSelection === undefined ? null : canonicalExpertV2Json(input.modelSelection)}, ${encodeTaskPermission(taskPermission)}, ${now})
      `;
            for (const { entry, available, bytes, linkSource } of directory) {
              const pin =
                bytes === null
                  ? null
                  : yield* resources
                      .put({ kind: "suite-context-references", bytes })
                      .pipe(Effect.mapError(() => storageFailure));
              yield* sql`
          INSERT INTO suite_context_references (suite_context_id, selector_key, relative_path, version_policy, required_for_json, resource_path, sha256, available, link_source_json)
          VALUES (${id}, ${entry.key}, ${entry.relativePath}, ${entry.versionPolicy},
            ${canonicalExpertV2Json(entry.requiredFor)}, ${pin?.relativePath ?? null}, ${pin?.sha256 ?? null}, ${available ? 1 : 0}, ${linkSource})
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

    const denied = failure("dependency_missing", "A required Suite reference is unavailable.");

    const canReadDecisionDocument = Effect.fn("SuiteContext.canReadDecisionDocument")(function* (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
      documentPath: string,
      memberKey?: string,
    ) {
      if (!canReadContextReferences(context)) return false;
      const resolved = yield* resolveContextWork(context, actor);
      if (resolved.kind === "scratch") return false;
      const { configuration, work } = resolved;
      const grant = suiteReferenceGrant(configuration, work, documentPath);
      const seat =
        memberKey === undefined ? undefined : { suiteId: context.snapshot.suiteId, memberKey };
      return (
        actor.canReadProjectFiles &&
        grant !== undefined &&
        outgoingSuiteReference(configuration, documentPath) === undefined &&
        canReadSuiteReference(grant, actor.actor, seat)
      );
    });

    const publishedHead = Effect.fn("SuiteContext.publishedHead")(function* (
      context: ResolvedSuiteContext,
      refId: string,
      actor: SuiteContextActor,
      memberKey?: string,
      version?: number,
    ) {
      if (context.scope.kind === "scratch" || !canReadContextReferences(context)) return null;
      const [row] = yield* sql<{
        version: number;
        sha256: string;
        resource_path: string;
        readers_json: string;
        confirmation_id: string | null;
        document_path: string | null;
      }>`
        SELECT version.version, version.sha256, version.resource_path, version.readers_json, version.confirmation_id, owner.document_path
        FROM suite_artifact_versions AS version
        LEFT JOIN suite_decision_confirmations AS owner ON owner.confirmation_id = version.confirmation_id
        WHERE version.suite_context_id = ${context.suiteContextId} AND version.ref_id = ${refId}
        ${version === undefined ? sql`` : sql`AND version.version = ${version}`}
        ORDER BY version.version DESC LIMIT 1
      `.pipe(Effect.mapError(() => storageFailure));
      if (!actor.canReadProjectFiles || row === undefined) return null;
      const readers = decodePublishedReaders(row.readers_json);
      if (
        Option.isNone(readers) ||
        (readers.value !== null && !readers.value.includes(actor.actor))
      )
        return null;
      if (
        row.confirmation_id !== null &&
        (row.document_path === null ||
          !(yield* canReadDecisionDocument(context, actor, row.document_path, memberKey)))
      )
        return null;
      return row;
    });

    const readGrantedReference = Effect.fn("SuiteContext.readGrantedReference")(function* (
      resolved: Effect.Success<ReturnType<typeof resolveContextWork>>,
      context: ResolvedSuiteContext,
      entry: ReferenceRow,
      actor: SuiteContextActor,
      memberKey: string,
    ) {
      if (resolved.kind !== "work") return null;
      if (entry.relative_path === "") {
        const head = yield* publishedHead(context, entry.selector_key, actor, memberKey);
        if (head === null) return null;
        const bytes = yield* resources.read(head.resource_path).pipe(Effect.option);
        return Option.isSome(bytes) && hash(bytes.value) === head.sha256 ? bytes.value : null;
      }
      const target = yield* resolveReadableTarget(resolved, context, entry, actor, memberKey);
      if (target === null) return null;
      if (entry.version_policy === "follow") {
        return yield* readProjectReference(target.cwd, target.relativePath);
      }
      if (entry.available !== 1 || entry.resource_path === null || entry.sha256 === null)
        return null;
      const bytes = yield* resources.read(entry.resource_path).pipe(Effect.option);
      return Option.isSome(bytes) && hash(bytes.value) === entry.sha256 ? bytes.value : null;
    });

    const listSeatReferences = Effect.fn("SuiteContext.listSeatReferences")(function* (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
    ) {
      const resolved = yield* resolveContextWork(context, actor);
      if (resolved.kind === "scratch" || !canReadContextReferences(context)) return [];
      const entries = yield* references(context.suiteContextId);
      const visible = yield* Effect.filter(entries, (entry) =>
        Effect.gen(function* () {
          if (entry.relative_path === "") {
            return (yield* publishedHead(context, entry.selector_key, actor, memberKey)) !== null;
          }
          const target = yield* resolveReadableTarget(resolved, context, entry, actor, memberKey);
          if (target === null) return false;
          if (entry.version_policy === "pinAtOpen") return entry.available === 1;
          return (yield* readProjectReference(target.cwd, target.relativePath)) !== null;
        }),
      );
      return visible.map((entry) => ({
        name: entry.selector_key,
        versionPolicy: entry.version_policy,
      }));
    });

    const missingReference = failure("not_found", "The Suite reference is unavailable.");

    const assertRunReceipt = Effect.fn("SuiteContext.assertRunReceipt")(function* (
      context: ResolvedSuiteContext,
      run: SuiteReferenceRun,
    ) {
      const [receipt] = yield* sql`
        SELECT 1 FROM suite_v2_run_receipts
        WHERE environment_id = ${context.environmentId} AND run_id = ${run.runId}
          AND thread_id = ${run.threadId}
      `.pipe(Effect.mapError(() => storageFailure));
      if (receipt === undefined) return yield* Effect.fail(missingReference);
    });

    const runReads = (context: ResolvedSuiteContext, run: SuiteReferenceRun) =>
      sql<{
        ref_id: string;
        version: string;
        sha256: string;
        resource_path: string;
      }>`
        SELECT ref_id, version, sha256, resource_path FROM suite_v2_reference_reads
        WHERE environment_id = ${context.environmentId} AND suite_context_id = ${context.suiteContextId}
          AND run_id = ${run.runId}
      `.pipe(Effect.mapError(() => storageFailure));

    const auditRunReferences = Effect.fn("SuiteContext.auditRunReferences")(function* (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
    ) {
      if (!canReadContextReferences(context)) return { references: [], withheld: true };
      const resolved = yield* resolveContextWork(context, actor);
      const directory = new Map(
        (yield* references(context.suiteContextId)).map((entry) => [entry.selector_key, entry]),
      );
      const result: Array<LinxRunAudit["references"][number]> = [];
      let withheld = false;
      for (const receipt of yield* runReads(context, run)) {
        const entry = directory.get(receipt.ref_id);
        if (!actor.canReadProjectFiles || entry === undefined) {
          withheld = true;
          continue;
        }
        let matches = true;
        if (entry.relative_path === "") {
          const numericVersion = Number(receipt.version);
          if (!Number.isSafeInteger(numericVersion) || numericVersion < 1) {
            withheld = true;
            continue;
          }
          const current = yield* publishedHead(context, entry.selector_key, actor, memberKey);
          const historical = yield* publishedHead(
            context,
            entry.selector_key,
            actor,
            memberKey,
            numericVersion,
          );
          if (current === null || historical === null) {
            withheld = true;
            continue;
          }
          matches = historical.sha256 === receipt.sha256;
        } else if (
          (yield* resolveReadableTarget(resolved, context, entry, actor, memberKey)) === null
        ) {
          withheld = true;
          continue;
        }
        const bytes = yield* resources.read(receipt.resource_path).pipe(Effect.option);
        result.push({
          refId: receipt.ref_id,
          version: receipt.version,
          sha256: receipt.sha256,
          verification:
            matches && Option.exists(bytes, (content) => hash(content) === receipt.sha256)
              ? "verified"
              : "unavailable",
        });
      }
      return { references: result, withheld };
    });

    const assertRunReferencesAuthorized = Effect.fn("SuiteContext.assertRunReferencesAuthorized")(
      function* (
        context: ResolvedSuiteContext,
        memberKey: string,
        actor: SuiteContextActor,
        run: SuiteReferenceRun,
      ) {
        yield* assertRunReceipt(context, run);
        const resolved = yield* resolveContextWork(context, actor);
        const directory = new Map(
          (yield* references(context.suiteContextId)).map((entry) => [entry.selector_key, entry]),
        );
        for (const receipt of yield* runReads(context, run)) {
          const entry = directory.get(receipt.ref_id);
          if (entry === undefined) return yield* Effect.fail(denied);
          const allowed =
            entry.relative_path === ""
              ? (yield* publishedHead(context, entry.selector_key, actor, memberKey)) !== null
              : (yield* resolveReadableTarget(resolved, context, entry, actor, memberKey)) !== null;
          if (!allowed) return yield* Effect.fail(denied);
        }
      },
    );

    const delegatedReferences = (context: ResolvedSuiteContext, threadId: ThreadId) =>
      sql<{ ref_id: string; version: string; sha256: string; resource_path: string }>`
        SELECT ref_id, version, sha256, resource_path FROM suite_v2_delegated_refs
        WHERE child_thread_id = ${threadId} AND suite_context_id = ${context.suiteContextId}
      `.pipe(Effect.mapError(() => storageFailure));

    const assertDelegatedReferencesAvailable = Effect.fn(
      "SuiteContext.assertDelegatedReferencesAvailable",
    )(function* (
      context: ResolvedSuiteContext,
      actor: SuiteContextActor,
      childThreadId: ThreadId,
      memberKey: string,
    ) {
      yield* resolveContextWork(context, actor);
      for (const reference of yield* delegatedReferences(context, childThreadId)) {
        const head = yield* publishedHead(context, reference.ref_id, actor, memberKey);
        if (head === null) return yield* Effect.fail(denied);
        const bytes = yield* resources.read(reference.resource_path).pipe(Effect.option);
        if (Option.isNone(bytes) || hash(bytes.value) !== reference.sha256) {
          return yield* Effect.fail(denied);
        }
      }
    });

    const listRunReferences = Effect.fn("SuiteContext.listRunReferences")(function* (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
    ) {
      if (!canReadContextReferences(context)) return [];
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertRunReceipt(context, run);
            const resolved = yield* resolveContextWork(context, actor);
            const readVersions = new Map(
              (yield* runReads(context, run)).map((receipt) => [receipt.ref_id, receipt.version]),
            );
            const delegatedVersions = new Map(
              (yield* delegatedReferences(context, run.threadId)).map((row) => [
                row.ref_id,
                row.version,
              ]),
            );
            const result = [];
            for (const entry of yield* references(context.suiteContextId)) {
              if (entry.relative_path === "") {
                const head = yield* publishedHead(context, entry.selector_key, actor, memberKey);
                if (head !== null)
                  result.push({
                    refId: entry.selector_key,
                    versionPolicy: entry.version_policy,
                    version:
                      readVersions.get(entry.selector_key) ??
                      delegatedVersions.get(entry.selector_key) ??
                      String(head.version),
                  });
                continue;
              }
              const target = yield* resolveReadableTarget(
                resolved,
                context,
                entry,
                actor,
                memberKey,
              );
              if (target === null) continue;
              const version =
                readVersions.get(entry.selector_key) ??
                (entry.version_policy === "pinAtOpen" && entry.available === 1
                  ? entry.sha256
                  : null);
              if (
                version === null &&
                (entry.version_policy !== "follow" ||
                  (yield* readProjectReference(target.cwd, target.relativePath)) === null)
              )
                continue;
              result.push({
                refId: entry.selector_key,
                versionPolicy: entry.version_policy,
                version,
              });
            }
            return result;
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storageFailure)));
    });

    const readSeatReference = Effect.fn("SuiteContext.readSeatReference")(function* (
      context: ResolvedSuiteContext,
      memberKey: string,
      actor: SuiteContextActor,
      run: SuiteReferenceRun,
      refId: string,
      version?: string,
    ) {
      if (!canReadContextReferences(context)) return yield* Effect.fail(missingReference);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertRunReceipt(context, run);
            const resolved = yield* resolveContextWork(context, actor);
            const entry = (yield* references(context.suiteContextId)).find(
              (item) => item.selector_key === refId,
            );
            if (entry === undefined) return yield* Effect.fail(missingReference);
            const head =
              entry.relative_path === ""
                ? yield* publishedHead(context, refId, actor, memberKey)
                : null;
            const allowed =
              entry.relative_path === ""
                ? head !== null
                : (yield* resolveReadableTarget(resolved, context, entry, actor, memberKey)) !==
                  null;
            if (!allowed) return yield* Effect.fail(missingReference);
            const stored = (yield* runReads(context, run)).find(
              (receipt) => receipt.ref_id === refId,
            );
            const delegated = (yield* delegatedReferences(context, run.threadId)).find(
              (row) => row.ref_id === refId,
            );
            const chosen = stored ?? delegated;
            const bytes =
              chosen === undefined
                ? yield* readGrantedReference(resolved, context, entry, actor, memberKey)
                : yield* resources
                    .read(chosen.resource_path)
                    .pipe(Effect.orElseSucceed(() => null));
            if (bytes === null) return yield* Effect.fail(missingReference);
            const sha256 = hash(bytes);
            const resolvedVersion =
              chosen?.version ?? (head === null ? sha256 : String(head.version));
            if (
              (chosen?.sha256 ?? head?.sha256 ?? sha256) !== sha256 ||
              (version !== undefined && version !== resolvedVersion)
            )
              return yield* Effect.fail(missingReference);

            const content = yield* Effect.try({
              try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
              catch: () => missingReference,
            });
            if (stored === undefined) {
              const pin = yield* resources
                .put({ kind: "suite-context-references", bytes })
                .pipe(Effect.mapError(() => storageFailure));
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
            INSERT INTO suite_v2_reference_reads
              (environment_id, run_id, suite_context_id, ref_id, version, sha256, resource_path, read_at)
            VALUES (${context.environmentId}, ${run.runId}, ${context.suiteContextId},
              ${refId}, ${resolvedVersion}, ${sha256}, ${pin.relativePath}, ${now})
          `;
            }
            return { refId, version: resolvedVersion, sha256, content };
          }),
        )
        .pipe(Effect.mapError((error) => ("code" in error ? error : storageFailure)));
    });

    const assertRequiredReferencesAvailable = Effect.fn(
      "SuiteContext.assertRequiredReferencesAvailable",
    )(function* (context: ResolvedSuiteContext, memberKey: string, actor: SuiteContextActor) {
      const resolved = yield* resolveContextWork(context, actor);
      const directory = new Map(
        (yield* references(context.suiteContextId)).map((entry) => [entry.selector_key, entry]),
      );
      for (const selector of context.snapshot.configuration.referenceSelectors) {
        if (!selector.requiredFor.includes(memberKey)) continue;
        const entry = directory.get(selector.key);
        const relativePath =
          selector.base === "workScope" && context.scopeRoot !== ""
            ? context.scopeRoot + "/" + selector.relativePath
            : selector.relativePath;
        if (
          entry === undefined ||
          entry.relative_path !== relativePath ||
          entry.version_policy !== selector.versionPolicy ||
          (yield* readGrantedReference(resolved, context, entry, actor, memberKey)) === null
        ) {
          return yield* Effect.fail(denied);
        }
      }
    });

    return SuiteContextService.of({
      workspaceCatalog,
      getProjectRegistry,
      setProjectRegistry,
      open,
      read,
      authorizeOpenMember,
      authorizeHistory,
      close,
      getState,
      reconcileClosed,
      listSeatReferences,
      listRunReferences,
      readSeatReference,
      assertRequiredReferencesAvailable,
      assertDelegatedReferencesAvailable,
      canReadDecisionDocument,
      assertRunReferencesAuthorized,
      auditRunReferences,
    });
  }),
);
