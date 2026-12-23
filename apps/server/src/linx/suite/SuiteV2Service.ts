import { reservedSuiteReferenceKeys } from "./SuiteProjectRegistry.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- publication identities use node:crypto.
import * as NodeCrypto from "node:crypto";

import {
  LinxLegacySuiteV2Configuration,
  type LinxSkillAssembly,
  LinxPublishSuiteV2Input,
  LinxPreviewSuiteManualsInput,
  LinxPublishSuiteManualsInput,
  type LinxSuiteManualsPreview,
  type LinxSkillCatalogEntry,
  LinxSuiteProjectRelativePath,
  LinxSuiteV2Configuration,
  type LinxSuiteV2Revision,
  type LinxSuiteV2Summary,
  type LinxArchiveSuiteV2Input,
  type LinxSuiteV2Seat,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

import type { ExpertMutationActor } from "../expert/ExpertDefinitionService.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { readExpertAssembly, freezeExpertAssembly } from "../expert/ExpertSkillAssembly.ts";
import {
  LinxDefinitionArchivedError,
  LinxDefinitionMissingError,
  LinxDependencyMissingError,
  LinxExpertWriteForbiddenError,
  LinxIdempotencyConflictError,
  LinxRevisionConflictError,
  LinxSkillIntegrityError,
  LinxSnapshotIntegrityError,
} from "../persistence/Errors.ts";
import {
  parseStoredIcon,
  encodeStoredIcon,
  validateIconForSave,
} from "../persistence/IdentityIcon.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { projectFrozenSkills, frozenRefKey } from "./FrozenSkillProjection.ts";
import { standaloneSkillEnvironment } from "../thread/StandaloneExpertPolicy.ts";
import { allowsExpertDriver } from "../thread/ExpertEngine.ts";
import { LinxSuitePolicyError } from "./SuiteService.ts";

interface SuiteHead {
  readonly current_revision: number;
  readonly schema_version: 1 | 2;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
}

interface RevisionRow {
  readonly configuration_json: string;
  readonly configuration_hash: string;
  readonly created_at: string;
}

interface PublishReceipt {
  readonly request_hash: string;
  readonly suite_id: string;
  readonly revision: number;
}

export interface LinxSuiteV2ResolvedSeat {
  readonly memberKey: string;
  readonly expertId: string;
  readonly revision: number;
  readonly snapshotId: string;
  readonly contentHash: string;
  readonly assemblyHash: string;
}

export interface LinxSuiteV2ResolvedWorkflow {
  readonly workflowId: string;
  readonly packageId: string;
  readonly revision: number;
  readonly contentHash: string;
  readonly assemblyHash: string;
}
type LookupInstance = (
  instanceId: ProviderInstanceId,
) => Effect.Effect<{ readonly driverKind: ProviderDriverKind } | undefined>;

type SeatResolutionError =
  | Effect.Error<ReturnType<ExpertSnapshotService["Service"]["getByRevision"]>>
  | LinxDependencyMissingError;

const schemaOptions = { onExcessProperty: "error" } as const;
const decodeManualPreview = Schema.decodeEffect(LinxPreviewSuiteManualsInput, schemaOptions);
const decodeManualPublish = Schema.decodeEffect(LinxPublishSuiteManualsInput, schemaOptions);
const decodePublish = Schema.decodeUnknownEffect(LinxPublishSuiteV2Input, schemaOptions);
const decodeConfiguration = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([LinxSuiteV2Configuration, LinxLegacySuiteV2Configuration])),
  schemaOptions,
);
const legacyView = ({
  gates: _,
  ...configuration
}: LinxLegacySuiteV2Configuration): LinxSuiteV2Configuration => ({
  ...configuration,
  workflows: [],
});
type PublishedWorkflows = Pick<LinxSuiteV2Revision, "suiteId" | "revision" | "configuration">;
const seatsFor = (configuration: LinxSuiteV2Configuration): ReadonlyArray<LinxSuiteV2Seat> => [
  ...(configuration.coordinator === undefined ? [] : [configuration.coordinator]),
  ...configuration.specialists,
];

const effectiveSandbox = (policy: LinxSuiteV2Configuration["policy"], seat: LinxSuiteV2Seat) =>
  seat.sandbox ?? policy.sandbox ?? "read-only";

const normalizedSandboxRank = (
  sandbox: LinxSuiteV2Configuration["policy"]["sandbox"] | undefined,
) => ((sandbox ?? "read-only") === "workspace-write" ? 1 : 0);

const digest = (domain: string, input: string) =>
  NodeCrypto.createHash("sha256").update(domain).update("\0").update(input).digest("hex");

const isSafeReferencePath = Schema.is(LinxSuiteProjectRelativePath);

const validateSeatReferences = Effect.fn("SuiteV2Service.validateSeatReferences")(function* (
  configuration: LinxSuiteV2Configuration,
) {
  const seats = seatsFor(configuration);
  const byKey = new Map(seats.map((seat) => [seat.memberKey, seat]));
  if (!seats.some((seat) => seat.enabled)) {
    return yield* new LinxSuitePolicyError({
      message: "Enable at least one Suite member.",
    });
  }
  if (byKey.size !== seats.length) {
    return yield* new LinxSuitePolicyError({ message: "Suite seat keys must be unique." });
  }
  for (const selector of configuration.referenceSelectors) {
    if (!isSafeReferencePath(selector.relativePath)) {
      return yield* new LinxSuitePolicyError({
        message: "A reference selector has an unsafe relative path.",
      });
    }
    if (reservedSuiteReferenceKeys.has(selector.key)) {
      return yield* new LinxSuitePolicyError({
        message: "A reference selector uses a reserved project key.",
      });
    }
    if (selector.requiredFor.some((key) => !byKey.has(key))) {
      return yield* new LinxSuitePolicyError({
        message: `Reference selector ${selector.key} targets an unknown seat.`,
      });
    }
  }
  for (const seat of seats) {
    if (
      seat.runtimeMode !== undefined &&
      !["approval-required", "auto-accept-edits"].includes(seat.runtimeMode)
    ) {
      return yield* new LinxSuitePolicyError({
        message: `Suite seat ${seat.memberKey} cannot use ${seat.runtimeMode} runtime mode.`,
      });
    }
    if (
      effectiveSandbox(configuration.policy, seat) === "read-only" &&
      seat.runtimeMode === "auto-accept-edits"
    ) {
      return yield* new LinxSuitePolicyError({
        message: `Read-only Suite seat ${seat.memberKey} cannot accept edits automatically.`,
      });
    }
    if (
      seat.sandbox !== undefined &&
      normalizedSandboxRank(seat.sandbox) > normalizedSandboxRank(configuration.policy.sandbox)
    ) {
      return yield* new LinxSuitePolicyError({
        message: `Suite seat ${seat.memberKey} cannot widen the Suite sandbox.`,
      });
    }
  }
  if (
    configuration.policy.sandbox === "workspace-write" &&
    (configuration.policy.workspaceIsolation ?? "shared") !== "worktree"
  ) {
    return yield* new LinxSuitePolicyError({
      message: "Workspace writes require an isolated worktree.",
    });
  }
});

const validateWorkflows = Effect.fn("SuiteV2Service.validateWorkflows")(function* (
  configuration: LinxSuiteV2Configuration,
) {
  const seen = new Set<string>();
  for (const workflow of configuration.workflows ?? []) {
    if (seen.has(workflow.workflowId)) {
      return yield* new LinxSuitePolicyError({
        message: `Workflow ${workflow.workflowId} is defined more than once.`,
      });
    }
    seen.add(workflow.workflowId);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(workflow.workflowId)) {
      return yield* new LinxSuitePolicyError({
        message: `Workflow ${workflow.workflowId} must be a lowercase slug.`,
      });
    }
  }
});

type ManualError =
  | SeatResolutionError
  | LinxDefinitionArchivedError
  | LinxDefinitionMissingError
  | LinxExpertWriteForbiddenError
  | LinxIdempotencyConflictError
  | LinxRevisionConflictError
  | LinxSuitePolicyError
  | LinxSkillIntegrityError
  | SqlError.SqlError;

export class SuiteV2Service extends Context.Service<
  SuiteV2Service,
  {
    readonly previewSuiteManuals: (
      input: LinxPreviewSuiteManualsInput,
      actor?: ExpertMutationActor,
      getInstance?: LookupInstance,
    ) => Effect.Effect<LinxSuiteManualsPreview, ManualError>;
    readonly publishSuiteManuals: (
      input: LinxPublishSuiteManualsInput,
      actor?: ExpertMutationActor,
      getInstance?: LookupInstance,
    ) => Effect.Effect<LinxSuiteV2Revision, ManualError>;
    readonly publish: (
      input: LinxPublishSuiteV2Input,
      actor?: ExpertMutationActor,
      getInstance?: LookupInstance,
    ) => Effect.Effect<
      LinxSuiteV2Revision,
      | SeatResolutionError
      | LinxDefinitionArchivedError
      | LinxDefinitionMissingError
      | LinxExpertWriteForbiddenError
      | LinxIdempotencyConflictError
      | LinxRevisionConflictError
      | LinxSuitePolicyError
      | LinxDependencyMissingError
      | LinxSkillIntegrityError
      | SqlError.SqlError
    >;
    readonly archive: (
      suiteId: string,
      expectedRevision: number,
      actor?: ExpertMutationActor,
      transition?: Partial<LinxArchiveSuiteV2Input>,
    ) => Effect.Effect<
      LinxSuiteV2Revision,
      | LinxDefinitionMissingError
      | LinxRevisionConflictError
      | LinxExpertWriteForbiddenError
      | LinxSnapshotIntegrityError
      | SqlError.SqlError
    >;
    readonly assertActiveSeat: (
      suiteId: string,
      seat: LinxSuiteV2Seat,
    ) => Effect.Effect<
      void,
      | LinxDefinitionMissingError
      | LinxDefinitionArchivedError
      | LinxDependencyMissingError
      | SqlError.SqlError
    >;
    readonly list: () => Effect.Effect<ReadonlyArray<LinxSuiteV2Summary>, SqlError.SqlError>;
    readonly listActive: () => Effect.Effect<
      ReadonlyArray<LinxSuiteV2Revision>,
      LinxSnapshotIntegrityError | SqlError.SqlError
    >;
    readonly getRevision: (
      suiteId: string,
      revision: number,
    ) => Effect.Effect<LinxSuiteV2Revision | null, LinxSnapshotIntegrityError | SqlError.SqlError>;
    readonly assertActive: (
      suiteId: string,
    ) => Effect.Effect<
      void,
      LinxDefinitionMissingError | LinxDefinitionArchivedError | SqlError.SqlError
    >;
    readonly resolveSeats: (
      configuration: LinxSuiteV2Configuration,
      activeOnly: boolean,
    ) => Effect.Effect<ReadonlyArray<LinxSuiteV2ResolvedSeat>, SeatResolutionError>;
    readonly resolveWorkflows: (
      published: PublishedWorkflows,
      expected?: ReadonlyArray<LinxSuiteV2ResolvedWorkflow>,
    ) => Effect.Effect<
      ReadonlyArray<LinxSuiteV2ResolvedWorkflow>,
      LinxDependencyMissingError | LinxSkillIntegrityError | SqlError.SqlError
    >;
  }
>()("t3/linx/suite/SuiteV2Service") {}

export const layer = Layer.effect(
  SuiteV2Service,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const snapshots = yield* ExpertSnapshotService;
    const skills = yield* SkillPackageService;
    const resources = yield* LinxResourceStore;

    const selectHead = (suiteId: string) => sql<SuiteHead>`
      SELECT current_revision, schema_version, archived_at, deleted_at
      FROM suite_definitions WHERE suite_id = ${suiteId}
    `;

    const getRevision = Effect.fn("SuiteV2Service.getRevision")(function* (
      suiteId: string,
      revision: number,
    ) {
      const [row] = yield* sql<RevisionRow>`
        SELECT configuration_json, configuration_hash, created_at FROM suite_v2_revisions
        WHERE suite_id = ${suiteId} AND revision = ${revision}
      `;
      if (row === undefined) return null;
      return yield* Effect.try({
        try: () => {
          const stored = decodeConfiguration(row.configuration_json);
          if (
            canonicalExpertV2Json(stored) !== row.configuration_json ||
            digest("linx-suite-configuration/2", row.configuration_json) !== row.configuration_hash
          ) {
            throw new Error("Invalid Suite revision content.");
          }
          const configuration = "gates" in stored ? legacyView(stored) : stored;
          return {
            schemaVersion: 2,
            suiteId,
            revision,
            configuration,
            ...("gates" in stored ? { legacyGates: stored.gates } : {}),
            createdAt: row.created_at,
          } satisfies LinxSuiteV2Revision;
        },
        catch: () => new LinxSnapshotIntegrityError({ snapshotId: `${suiteId}@${revision}` }),
      });
    });

    const list = Effect.fn("SuiteV2Service.list")(function* () {
      const rows = yield* sql<{
        readonly suite_id: string;
        readonly name: string;
        readonly current_revision: number;
        readonly archived_at: string | null;
        readonly deleted_at: string | null;
        readonly icon_json: string | null;
      }>`
        SELECT suite_id, name, current_revision, archived_at, deleted_at, icon_json
        FROM suite_definitions WHERE schema_version = 2 ORDER BY name, suite_id
      `;
      return rows.map(
        ({ suite_id, name, current_revision, archived_at, deleted_at, icon_json }) => ({
          ...(icon_json ? { icon: parseStoredIcon(icon_json) } : {}),
          suiteId: suite_id,
          name,
          currentRevision: current_revision,
          archived: archived_at !== null,
          ...(archived_at ? { archivedAt: archived_at } : {}),
          ...(deleted_at === null ? {} : { deleted: true }),
        }),
      );
    });

    const listActive = Effect.fn("SuiteV2Service.listActive")(function* () {
      const rows = yield* sql<{ suite_id: string; current_revision: number }>`
        SELECT suite_id, current_revision FROM suite_definitions
        WHERE schema_version = 2 AND archived_at IS NULL ORDER BY name, suite_id
      `;
      return yield* Effect.forEach(rows, ({ suite_id, current_revision }) =>
        getRevision(suite_id, current_revision).pipe(
          Effect.filterOrFail(
            (revision) => revision !== null,
            () => new LinxSnapshotIntegrityError({ snapshotId: `${suite_id}@${current_revision}` }),
          ),
        ),
      );
    });

    const assertActive = Effect.fn("SuiteV2Service.assertActive")(function* (suiteId: string) {
      const [head] = yield* selectHead(suiteId);
      if (head?.schema_version !== 2) {
        return yield* new LinxDefinitionMissingError({ entity: "suite", id: suiteId });
      }
      if (head.archived_at !== null) {
        return yield* new LinxDefinitionArchivedError({ entity: "suite", id: suiteId });
      }
    });

    const archive = Effect.fn("SuiteV2Service.archive")(function* (
      suiteId: string,
      expectedRevision: number,
      actor?: ExpertMutationActor,
      transition?: Partial<LinxArchiveSuiteV2Input>,
    ) {
      if (actor?.canManageExperts !== true) return yield* new LinxExpertWriteForbiddenError();
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [head] = yield* selectHead(suiteId);
          if (head?.schema_version !== 2) {
            return yield* new LinxDefinitionMissingError({ entity: "suite", id: suiteId });
          }
          const action = transition?.action;
          const archived =
            action !== undefined ? action === "delete" : (transition?.archived ?? true);
          const changing = archived !== (head.archived_at !== null);
          const expectedMismatch =
            transition?.expectedArchivedAt !== undefined &&
            transition.expectedArchivedAt !== head.archived_at;
          const conflict =
            action !== undefined
              ? expectedMismatch
              : changing &&
                (!archived || transition?.expectedArchivedAt !== undefined) &&
                expectedMismatch;
          if (head.current_revision !== expectedRevision || conflict) {
            return yield* new LinxRevisionConflictError({
              entity: "suite",
              expectedRevision,
              actualRevision: head.current_revision,
            });
          }
          const frozen = yield* getRevision(suiteId, expectedRevision);
          if (frozen === null) {
            return yield* new LinxSnapshotIntegrityError({
              snapshotId: `${suiteId}@${expectedRevision}`,
            });
          }
          const now = DateTime.formatIso(yield* DateTime.now);
          if (action !== undefined) {
            const archivedAt = archived ? now : null;
            const deletedAt = action === "delete" ? now : null;
            yield* sql`UPDATE suite_definitions
              SET archived_at = ${archivedAt}, deleted_at = ${deletedAt}, updated_at = ${now}
              WHERE suite_id = ${suiteId} AND current_revision = ${expectedRevision}`;
          } else if (changing) {
            yield* sql`UPDATE suite_definitions SET archived_at = ${archived ? now : null}, updated_at = ${now}
          WHERE suite_id = ${suiteId} AND current_revision = ${expectedRevision} AND archived_at IS ${head.archived_at}`;
          }
          return frozen;
        }),
      );
    });

    const assertExpertActive = Effect.fn("SuiteV2Service.assertExpertActive")(function* (
      seat: LinxSuiteV2Seat,
    ) {
      const [definition] = yield* sql<{ readonly archived_at: string | null }>`
        SELECT archived_at FROM expert_definitions WHERE expert_id = ${seat.expertId}
      `;
      if (definition?.archived_at !== null) {
        return yield* new LinxDependencyMissingError({
          entity: "suite seat",
          id: seat.memberKey,
          category: "expert-missing-or-archived",
        });
      }
    });
    const assertActiveSeat = Effect.fn("SuiteV2Service.assertActiveSeat")(
      (suiteId: string, seat: LinxSuiteV2Seat) =>
        assertActive(suiteId).pipe(Effect.andThen(assertExpertActive(seat))),
    );

    const resolveSeats = Effect.fn("SuiteV2Service.resolveSeats")(function* (
      configuration: LinxSuiteV2Configuration,
      activeOnly: boolean,
    ) {
      const seats = seatsFor(configuration).filter((seat) => !activeOnly || seat.enabled);
      return yield* Effect.forEach(seats, (seat) =>
        Effect.gen(function* () {
          if (seat.enabled) yield* assertExpertActive(seat);
          const snapshot = yield* snapshots.getByRevision(seat.expertId, seat.expertRevision);
          if (snapshot?.schemaVersion !== 2) {
            return yield* new LinxDependencyMissingError({
              entity: "suite seat",
              id: seat.memberKey,
              category: "expert-revision-missing",
            });
          }
          return {
            memberKey: seat.memberKey,
            expertId: snapshot.expertId,
            revision: snapshot.revision,
            snapshotId: snapshot.snapshotId,
            contentHash: snapshot.contentHash,
            assemblyHash: snapshot.assemblyHash,
          } satisfies LinxSuiteV2ResolvedSeat;
        }),
      );
    });

    const resolveWorkflowAssemblies = Effect.fn("SuiteV2Service.resolveWorkflowAssemblies")(
      function* (configuration: LinxSuiteV2Configuration) {
        return yield* Effect.forEach(configuration.workflows ?? [], (workflow) =>
          Effect.gen(function* () {
            const installed = yield* skills.getByRef(workflow.skillRef);
            if (installed === null || installed.archived) {
              return yield* new LinxDependencyMissingError({
                entity: "suite workflow",
                id: workflow.workflowId,
                category: "skill-missing-or-archived",
              });
            }
            const assembly = yield* skills.resolveV2Assembly([workflow.skillRef]).pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Suite workflow Skill assembly could not be resolved.", {
                  workflowId: workflow.workflowId,
                  cause,
                }),
              ),
              Effect.mapError(
                () =>
                  new LinxDependencyMissingError({
                    entity: "suite workflow",
                    id: workflow.workflowId,
                    category: "skill-assembly-unresolved",
                  }),
              ),
            );
            return {
              workflowId: workflow.workflowId,
              packageId: workflow.skillRef.packageId,
              revision: workflow.skillRef.revision,
              contentHash: workflow.skillRef.contentHash,
              assemblyHash: assembly.assemblyHash,
              assembly,
            };
          }),
        );
      },
    );

    const resolveWorkflows = Effect.fn("SuiteV2Service.resolveWorkflows")(function* (
      { suiteId, revision, configuration }: PublishedWorkflows,
      expected?: ReadonlyArray<LinxSuiteV2ResolvedWorkflow>,
    ) {
      const rows = yield* sql<{
        workflow_id: string;
        skill_ref_json: string;
        assembly_hash: string;
      }>`
        SELECT workflow_id, skill_ref_json, assembly_hash FROM suite_v2_workflow_assemblies
        WHERE suite_id = ${suiteId} AND revision = ${revision}
      `;
      const missing = () =>
        new LinxDependencyMissingError({
          entity: "suite workflow",
          id: suiteId,
          category: "skill-assembly-unresolved",
        });
      const locks = new Map(rows.map((row) => [row.workflow_id, row]));
      if (
        rows.length !== (configuration.workflows ?? []).length ||
        (expected && expected.length !== rows.length)
      )
        return yield* missing();
      const resolved: LinxSuiteV2ResolvedWorkflow[] = [];
      for (const { workflowId, skillRef } of configuration.workflows ?? []) {
        const lock = locks.get(workflowId);
        if (!lock || lock.skill_ref_json !== canonicalExpertV2Json(skillRef))
          return yield* missing();
        locks.delete(workflowId);
        const entry = { workflowId, ...skillRef, assemblyHash: lock.assembly_hash };
        if (
          expected &&
          canonicalExpertV2Json(expected[resolved.length]) !== canonicalExpertV2Json(entry)
        )
          return yield* missing();
        const assembly = yield* readExpertAssembly(sql, entry.assemblyHash).pipe(
          Effect.mapError(missing),
        );
        if (
          assembly.roots.length !== 1 ||
          frozenRefKey(assembly.roots[0]!) !== frozenRefKey(skillRef) ||
          !assembly.nodes.some((node) => frozenRefKey(node) === frozenRefKey(skillRef))
        )
          return yield* missing();
        const runtime = yield* skills
          .prepareFrozenRuntime(entry.assemblyHash, standaloneSkillEnvironment)
          .pipe(Effect.mapError(missing));
        if (runtime?.access.mode !== "toolkit") return yield* missing();
        resolved.push(entry);
      }
      return resolved;
    });

    const validateWorkflowClosures = Effect.fn("SuiteV2Service.validateWorkflowClosures")(
      function* (
        coordinatorAssemblyHash: string,
        workflows: ReadonlyArray<{ workflowId: string; assembly: LinxSkillAssembly }>,
      ) {
        const unavailable = (id: string) =>
          new LinxDependencyMissingError({
            entity: "suite workflow",
            id,
            category: "skill-assembly-unresolved",
          });
        const coordinator = yield* readExpertAssembly(sql, coordinatorAssemblyHash).pipe(
          Effect.mapError(() => unavailable(coordinatorAssemblyHash)),
        );
        const names = new Map<string, string>();
        for (const workflow of workflows) {
          for (const ref of [...coordinator.nodes, ...workflow.assembly.nodes]) {
            const key = frozenRefKey(ref);
            if (names.has(key)) continue;
            const pkg = yield* skills.getByRef(ref);
            if (!pkg || pkg.archived) return yield* unavailable(ref.packageId);
            names.set(key, pkg.name);
          }
          const merged = projectFrozenSkills(coordinator, workflow.assembly, names);
          if (!merged.ok) {
            return yield* new LinxSuitePolicyError({
              message:
                merged.reason === "conflict"
                  ? `Workflow ${workflow.workflowId} and the Coordinator expose conflicting Skill names.`
                  : `Workflow ${workflow.workflowId} and the Coordinator exceed the Skill assembly limits.`,
            });
          }
        }
      },
    );

    const publish = Effect.fn("SuiteV2Service.publish")(function* (
      request: LinxPublishSuiteV2Input,
      authority?: ExpertMutationActor,
      getInstance?: LookupInstance,
      manualRequestHash?: string,
    ) {
      if (!authority?.canManageExperts || !authority.environmentId || !authority.actor) {
        return yield* new LinxExpertWriteForbiddenError();
      }
      const input = yield* decodePublish(request).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Suite v2 publication request failed validation.", { cause }),
        ),
        Effect.mapError(
          () => new LinxSuitePolicyError({ message: "Invalid Suite v2 publication." }),
        ),
      );
      if ((input.suiteId === undefined) !== (input.expectedRevision === undefined)) {
        return yield* new LinxSuitePolicyError({
          message: "An update requires both suiteId and expectedRevision.",
        });
      }
      const { environmentId, actor } = authority;
      const configuration = input.configuration;
      const { configurationJson, requestHash } = yield* Effect.try({
        try: () => {
          const configurationJson = canonicalExpertV2Json(configuration);
          const requestJson = canonicalExpertV2Json([
            input.suiteId ?? null,
            input.expectedRevision ?? null,
            configuration,
          ]);
          return {
            configurationJson,
            requestHash: manualRequestHash ?? digest("linx-suite-publish/2", requestJson),
          };
        },
        catch: () => new LinxSuitePolicyError({ message: "Invalid Suite v2 configuration." }),
      });
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [receipt] = yield* sql<PublishReceipt>`
            SELECT request_hash, suite_id, revision FROM suite_publish_receipts
            WHERE environment_id = ${environmentId} AND actor = ${actor}
              AND client_request_id = ${input.clientRequestId}
          `;
          if (receipt !== undefined) {
            if (receipt.request_hash !== requestHash) {
              return yield* new LinxIdempotencyConflictError({
                idempotencyKey: input.clientRequestId,
              });
            }
            const revision = yield* getRevision(receipt.suite_id, receipt.revision);
            if (revision !== null) return revision;
            return yield* new LinxSnapshotIntegrityError({
              snapshotId: `${receipt.suite_id}@${receipt.revision}`,
            });
          }

          const suiteId = input.suiteId ?? `suite_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
          const [head] = input.suiteId === undefined ? [] : yield* selectHead(suiteId);
          if (input.suiteId !== undefined && head === undefined) {
            return yield* new LinxDefinitionMissingError({ entity: "suite", id: suiteId });
          }
          if (head !== undefined && head.archived_at !== null) {
            return yield* new LinxDefinitionArchivedError({ entity: "suite", id: suiteId });
          }
          if (head !== undefined && input.expectedRevision !== head.current_revision) {
            return yield* new LinxRevisionConflictError({
              entity: "suite",
              expectedRevision: input.expectedRevision ?? 0,
              actualRevision: head.current_revision,
            });
          }

          yield* validateSeatReferences(configuration);
          yield* validateWorkflows(configuration);
          const resolvedSeats = yield* resolveSeats(configuration, false);
          const resolvedWorkflows = yield* resolveWorkflowAssemblies(configuration);
          if (resolvedWorkflows.length > 0) {
            const workflowAssemblies = yield* Effect.forEach(
              configuration.workflows ?? [],
              (workflow) =>
                Effect.gen(function* () {
                  const [resolved] = yield* resolveWorkflowAssemblies({
                    ...configuration,
                    workflows: [workflow],
                  });
                  if (resolved === undefined) {
                    return yield* new LinxSuitePolicyError({
                      message: `Workflow ${workflow.workflowId} is unavailable.`,
                    });
                  }
                  return { workflowId: workflow.workflowId, assembly: resolved.assembly };
                }),
            );
            const enabledConfigured = seatsFor(configuration).filter((seat) => seat.enabled);
            const enabledKeys = new Set(enabledConfigured.map((seat) => seat.memberKey));
            const member =
              resolvedSeats.find(
                (seat) =>
                  seat.memberKey === configuration.coordinator?.memberKey &&
                  enabledKeys.has(seat.memberKey),
              ) ?? resolvedSeats.find((seat) => enabledKeys.has(seat.memberKey));
            if (member === undefined) {
              return yield* new LinxSuitePolicyError({
                message: "A Workflow Skill requires an available Expert member.",
              });
            }
            yield* validateWorkflowClosures(member.assemblyHash, workflowAssemblies);
          }
          const historicalSeats = yield* sql<{
            readonly member_key: string;
            readonly expert_id: string;
            readonly role_type: LinxSuiteV2Seat["roleType"];
          }>`
            SELECT member_key, expert_id, role_type FROM suite_v2_seat_identities
            WHERE suite_id = ${suiteId}
          `;
          const historicalByKey = new Map(historicalSeats.map((seat) => [seat.member_key, seat]));
          const seats = seatsFor(configuration);
          for (const seat of seats) {
            if (seat.modelSelection !== undefined) {
              const instance = getInstance
                ? yield* getInstance(seat.modelSelection.instanceId)
                : undefined;
              const coordinator = seat.roleType === "coordinator";
              const entry = coordinator ? "coordinator-root" : "direct-member-root";
              if (!instance || !allowsExpertDriver(entry, instance.driverKind)) {
                return yield* new LinxSuitePolicyError({
                  message: coordinator
                    ? `Coordinator seat ${seat.memberKey} requires a registered Pi Agent instance.`
                    : `Expert seat ${seat.memberKey} requires a registered Pi Agent, managed Codex or Claude Code instance.`,
                });
              }
            }
            const historical = historicalByKey.get(seat.memberKey);
            if (historical && historical.expert_id !== seat.expertId) {
              return yield* new LinxSuitePolicyError({
                message: `Suite seat ${seat.memberKey} cannot change its Expert identity.`,
              });
            }
          }

          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const revision = (head?.current_revision ?? 0) + 1;
          if (!Number.isSafeInteger(revision)) {
            return yield* new LinxSuitePolicyError({
              message: "The Suite revision limit was reached.",
            });
          }
          if (head === undefined) {
            yield* sql`
              INSERT INTO suite_definitions
                (suite_id, name, schema_version, current_revision, archived_at, created_at, updated_at)
              VALUES (${suiteId}, ${configuration.name}, 2, ${revision}, NULL, ${createdAt}, ${createdAt})
            `;
          } else {
            const [updated] = yield* sql<{ readonly revision: number }>`
              UPDATE suite_definitions
              SET schema_version = 2, current_revision = ${revision},
                  name = ${configuration.name}, updated_at = ${createdAt}
              WHERE suite_id = ${suiteId} AND current_revision = ${head.current_revision}
                AND archived_at IS NULL
              RETURNING current_revision AS revision
            `;
            if (updated === undefined) {
              return yield* new LinxRevisionConflictError({
                entity: "suite",
                expectedRevision: head.current_revision,
                actualRevision: (yield* selectHead(suiteId))[0]?.current_revision ?? 0,
              });
            }
          }
          yield* sql`
            INSERT INTO suite_v2_revisions
              (suite_id, revision, configuration_json, configuration_hash, created_at)
            VALUES (${suiteId}, ${revision}, ${configurationJson},
              ${digest("linx-suite-configuration/2", configurationJson)}, ${createdAt})
          `;
          for (let index = 0; index < (configuration.workflows ?? []).length; index += 1) {
            const workflow = configuration.workflows![index]!;
            const resolved = resolvedWorkflows[index]!;
            yield* freezeExpertAssembly(sql, resolved.assembly);
            yield* sql`
              INSERT INTO suite_v2_workflow_assemblies
                (suite_id, revision, workflow_id, skill_ref_json, assembly_hash, created_at)
              VALUES (${suiteId}, ${revision}, ${workflow.workflowId},
                ${canonicalExpertV2Json(workflow.skillRef)}, ${resolved.assemblyHash}, ${createdAt})
            `;
          }
          for (const seat of seats) {
            if (historicalByKey.has(seat.memberKey)) continue;
            yield* sql`
              INSERT INTO suite_v2_seat_identities (suite_id, member_key, expert_id, role_type)
              VALUES (${suiteId}, ${seat.memberKey}, ${seat.expertId}, ${seat.roleType})
            `;
          }
          yield* sql`
            INSERT INTO suite_publish_receipts
              (environment_id, actor, client_request_id, request_hash, suite_id, revision)
            VALUES (${environmentId}, ${actor}, ${input.clientRequestId}, ${requestHash}, ${suiteId}, ${revision})
          `;
          return {
            schemaVersion: 2,
            suiteId,
            revision,
            configuration,
            createdAt,
          } satisfies LinxSuiteV2Revision;
        }),
      );
    });

    const invalidManual = (message: string) => new LinxSuitePolicyError({ message });
    const prepareManuals = Effect.fn("SuiteV2Service.prepareManuals")(function* (
      input: LinxPreviewSuiteManualsInput,
    ) {
      yield* validateIconForSave(input.icon, resources);
      const meta = new Map<string, LinxSkillCatalogEntry>();
      const details: Array<LinxSuiteManualsPreview["details"][number]> = [];
      const workflows: Array<NonNullable<LinxSuiteV2Configuration["workflows"]>[number]> = [];
      for (const manual of input.manuals) {
        const { workflowId, title, description } = manual;
        const skillRef =
          manual.kind === "bind"
            ? manual.skillRef
            : yield* skills
                .registerManual(manual)
                .pipe(
                  Effect.mapError((error) =>
                    invalidManual(
                      error._tag === "LinxSkillInputError"
                        ? error.reason
                        : "Cannot register this manual safely.",
                    ),
                  ),
                );
        const workflow = { workflowId, title, description, skillRef };
        workflows.push(workflow);
        const assembly = yield* skills
          .resolveV2Assembly([skillRef])
          .pipe(Effect.mapError(() => invalidManual("Cannot resolve manual dependencies.")));
        const root = yield* skills.getByRef(skillRef);
        if (!root || root.archived) return yield* invalidManual("Manual is unavailable.");
        details.push({
          ...workflow,
          logicalName: root.name,
          dependencies: assembly.nodes.filter(
            (ref) => frozenRefKey(ref) !== frozenRefKey(skillRef),
          ),
          assemblyHash: assembly.assemblyHash,
        });
        for (const ref of assembly.nodes) {
          const node = yield* skills.getByRef(ref);
          if (!node || node.archived)
            return yield* invalidManual("Manual dependency is unavailable.");
          if (node.category === "meta") meta.set(ref.packageId + "@" + ref.revision, node);
        }
      }
      const configuration = { ...input.configuration, workflows };
      const seats = yield* resolveSeats(configuration, false);
      const review = { configuration, details, meta: [...meta.values()] };
      const previewHash = digest(
        "linx-suite-manual-preview/2",
        canonicalExpertV2Json([input, seats, review]),
      );
      return { configuration, preview: { ...review, previewHash } };
    });

    const runManuals = Effect.fn("SuiteV2Service.runManuals")(function* (
      input: LinxPreviewSuiteManualsInput,
      authority?: ExpertMutationActor,
      getInstance?: LookupInstance,
      confirmation?: { clientRequestId: string; previewHash: string; reviewedMeta: boolean },
    ) {
      if (!authority?.canManageExperts || !authority.environmentId || !authority.actor) {
        return yield* new LinxExpertWriteForbiddenError();
      }
      const { environmentId, actor } = authority;
      const clientRequestId = confirmation?.clientRequestId ?? NodeCrypto.randomUUID();
      const hash = digest(
        "linx-suite-manual-publish/2",
        canonicalExpertV2Json([
          input,
          confirmation?.previewHash ?? null,
          ...(confirmation?.reviewedMeta ? [true] : []),
        ]),
      );
      if (confirmation) {
        const [receipt] = yield* sql<PublishReceipt>`
          SELECT request_hash, suite_id, revision FROM suite_publish_receipts
          WHERE environment_id = ${environmentId} AND actor = ${actor} AND client_request_id = ${clientRequestId}
        `;
        if (receipt) {
          if (receipt.request_hash !== hash)
            return yield* new LinxIdempotencyConflictError({ idempotencyKey: clientRequestId });
          const previous = yield* getRevision(receipt.suite_id, receipt.revision);
          if (previous) return previous;
          return yield* new LinxSnapshotIntegrityError({ snapshotId: receipt.suite_id });
        }
      }
      const { manuals: _, icon, ...base } = input;
      const { configuration, preview } = yield* prepareManuals(input);
      if (confirmation && preview.meta.length && !confirmation.reviewedMeta) {
        return yield* invalidManual("Review the meta dependencies before publishing.");
      }
      if (confirmation && confirmation.previewHash !== preview.previewHash) {
        return yield* invalidManual("The manual preview changed. Preview again.");
      }
      const revision = yield* publish(
        { ...base, configuration, clientRequestId },
        authority,
        getInstance,
        hash,
      );
      if (icon !== undefined) {
        yield* sql`UPDATE suite_definitions SET icon_json = ${icon === null ? null : encodeStoredIcon(icon)} WHERE suite_id = ${revision.suiteId}`;
      }
      // Force rollback of all nested registrations, locks and receipts before exposing the review.
      if (!confirmation)
        return yield* Effect.fail({ _tag: "ManualPreviewRollback" as const, preview });
      return revision;
    });

    const previewSuiteManuals = Effect.fn("SuiteV2Service.previewSuiteManuals")(function* (
      request: LinxPreviewSuiteManualsInput,
      authority?: ExpertMutationActor,
      getInstance?: LookupInstance,
    ) {
      const input = yield* decodeManualPreview(request).pipe(
        Effect.mapError(() => invalidManual("Invalid manual preview.")),
      );
      return yield* sql.withTransaction(runManuals(input, authority, getInstance)).pipe(
        Effect.flatMap(() => Effect.die("Unexpected committed preview")),
        Effect.catchTags({ ManualPreviewRollback: ({ preview }) => Effect.succeed(preview) }),
      );
    });

    const publishSuiteManuals = Effect.fn("SuiteV2Service.publishSuiteManuals")(function* (
      request: LinxPublishSuiteManualsInput,
      authority?: ExpertMutationActor,
      getInstance?: LookupInstance,
    ) {
      const {
        clientRequestId,
        previewHash,
        reviewedMeta = false,
        ...input
      } = yield* decodeManualPublish(request).pipe(
        Effect.mapError(() => invalidManual("Invalid manual publication.")),
      );
      return yield* sql
        .withTransaction(
          runManuals(input, authority, getInstance, { clientRequestId, previewHash, reviewedMeta }),
        )
        .pipe(
          Effect.catchTags({
            ManualPreviewRollback: () => Effect.die("Unexpected preview rollback"),
          }),
        );
    });

    return SuiteV2Service.of({
      previewSuiteManuals,
      publishSuiteManuals,
      publish,
      archive,
      getRevision,
      list,
      listActive,
      assertActive,
      assertActiveSeat,
      resolveSeats,
      resolveWorkflows,
    });
  }),
);
