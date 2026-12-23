// @effect-diagnostics nodeBuiltinImport:off - definition ids use node:crypto.
import * as NodeCrypto from "node:crypto";

import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  LinxExpertSkillPreview as LinxExpertSkillPreviewSchema,
  LinxExpertPreferredModel as LinxExpertPreferredModelSchema,
  LinxPublishExpertV2Input as PublishExpertV2Schema,
} from "@t3tools/contracts";
import type * as PlatformError from "effect/PlatformError";
import type * as SqlError from "effect/sql/SqlError";

import type {
  LinxArchiveExpertInput,
  LinxExpertDefinition,
  LinxExpertDefinitionSummary,
  LinxExpertDefinitionV2,
  LinxExpertPreferredModel,
  LinxExpertRevisionV2,
  LinxPublishExpertV2Input,
  LinxExpertSkillPreview,
  LinxIdentityIcon,
  LinxSaveExpertInput,
  LinxPreviewExpertSkillsInput,
  LinxPublishExpertSkillsInput,
  LinxSkillRef,
} from "@t3tools/contracts";

import {
  freezeExpertAssembly,
  previewExpertSkills,
  readExpertAssemblyNodes,
} from "./ExpertSkillAssembly.ts";
import {
  ExpertSnapshotService,
  type LinxExpertSnapshot,
  type LinxExpertSnapshotV2,
} from "./ExpertSnapshotService.ts";
import { expertNativeToolCapability } from "./ExpertNativeTools.ts";
import { readExpertReference } from "./ExpertReference.ts";
import { McpConnectionService } from "../mcp/McpConnectionService.ts";
import { canonicalExpertV2Json, normalizeExpertV2Configuration } from "./ExpertV2Fingerprint.ts";
import {
  LinxDefinitionArchivedError,
  LinxDependencyMissingError,
  LinxDefinitionMissingError,
  LinxExpertWriteForbiddenError,
  LinxIdempotencyConflictError,
  LinxResourcePathError,
  LinxRevisionConflictError,
  LinxSkillIntegrityError,
  LinxSkillInputError,
  LinxSnapshotConflictError,
  LinxSnapshotIntegrityError,
  LinxStorageError,
} from "../persistence/Errors.ts";
import {
  encodeStoredIcon,
  parseStoredIcon,
  validateIconForSave,
} from "../persistence/IdentityIcon.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import type { LinxSkillResolutionError } from "../skill/SkillDependencyResolver.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";

interface DefinitionRow {
  readonly expert_id: string;
  readonly current_revision: number;
  readonly metadata_revision: number;
  readonly title_utf8: Uint8Array;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly icon_json: string | null;
  readonly preferred_model_json: string | null;
}

interface RevisionRow {
  readonly expert_id: string;
  readonly revision: number;
  readonly snapshot_id: string;
  readonly assembly_hash: string | null;
  readonly created_at: string;
  readonly schema_version: 1 | 2;
}

interface PublicationReceipt {
  readonly request_hash: string;
  readonly expert_id: string;
  readonly revision: number;
  readonly icon_json: string | null;
  readonly metadata_revision: number | null;
  readonly preferred_model_json: string | null;
}

interface MetadataReceipt {
  readonly request_hash: string;
  readonly expert_id: string;
  readonly resulting_metadata_revision: number;
}

export interface ExpertMutationActor {
  readonly environmentId: string;
  readonly actor: string;
  readonly canManageExperts: boolean;
  readonly canReadProjectFiles?: boolean;
  readonly canWriteProjectFiles?: boolean;
  readonly canManageSuiteProjectAccess?: boolean;
}

const decodePublishV2 = Schema.decodeUnknownEffect(PublishExpertV2Schema, {
  onExcessProperty: "error",
});
const decodePreferredModel = Schema.decodeUnknownOption(
  Schema.fromJsonString(LinxExpertPreferredModelSchema),
);

const parsePreferredModel = (raw: string | null): LinxExpertPreferredModel | null => {
  if (raw === null) return null;
  const parsed = decodePreferredModel(raw);
  return parsed._tag === "Some" ? parsed.value : null;
};

const preferredModelJson = (model: LinxExpertDefinitionV2["preferredModel"]): string =>
  model === null ? "null" : JSON.stringify({ instanceId: model.instanceId, model: model.model });

const samePreferredModel = (
  left: LinxExpertPreferredModel | null,
  right: LinxExpertPreferredModel | null,
): boolean =>
  left === null
    ? right === null
    : right !== null && left.instanceId === right.instanceId && left.model === right.model;

const newExpertId = (): string => `expert_${NodeCrypto.randomUUID().replaceAll("-", "")}`;

const toError = (cause: unknown) =>
  new LinxStorageError({
    operation: "write",
    entity: "expert_definitions",
    category: cause instanceof Error ? cause.message : "unknown",
  });

const contentFromInput = Effect.fn("ExpertDefinitionService.contentFromInput")(function* (
  input: LinxSaveExpertInput,
) {
  const grants = [...input.mcpGrants]
    .map((grant) => ({
      connectionId: grant.connectionId,
      revision: grant.revision,
      tools: [...grant.tools].sort(),
    }))
    .sort((left, right) => left.connectionId.localeCompare(right.connectionId));
  const connectionRevisions: Record<string, number> = {};
  for (const grant of grants) {
    if (grant.tools.length === 0) {
      return yield* new LinxDependencyMissingError({
        entity: "connection",
        id: grant.connectionId,
        category: "grant-without-tools",
      });
    }
    const seen = connectionRevisions[grant.connectionId];
    if (seen !== undefined && seen !== grant.revision) {
      return yield* new LinxDependencyMissingError({
        entity: "connection",
        id: grant.connectionId,
        category: "conflicting-revisions",
      });
    }
    connectionRevisions[grant.connectionId] = grant.revision;
  }
  return {
    persona: input.persona,
    references: input.references,
    skillSelection: input.skillSelection,
    mcpGrants: grants,
    connectionRevisions,
  };
});

export class LinxExpertSkillApprovalError extends Schema.TaggedError<
  LinxExpertSkillApprovalError,
  { readonly brand: unique symbol }
>()("LinxExpertSkillApprovalError", { preview: LinxExpertSkillPreviewSchema }) {
  override get message(): string {
    return "The Expert revision or Skill assembly has changed. Review the updated preview before publishing.";
  }
}

type ExpertSkillPreviewError =
  | LinxDefinitionArchivedError
  | LinxDefinitionMissingError
  | LinxSkillIntegrityError
  | LinxSkillResolutionError
  | LinxSnapshotIntegrityError
  | LinxStorageError
  | SqlError.SqlError;

type ExpertWriteError =
  | ExpertSkillPreviewError
  | LinxDependencyMissingError
  | LinxRevisionConflictError
  | LinxSkillInputError
  | LinxExpertSkillApprovalError
  | LinxSnapshotConflictError
  | LinxResourcePathError
  | PlatformError.PlatformError;

type ExpertSaveResult = Effect.Effect<LinxExpertDefinition, ExpertWriteError>;

export class ExpertDefinitionService extends Context.Service<
  ExpertDefinitionService,
  {
    readonly save: (input: LinxSaveExpertInput) => ExpertSaveResult;
    readonly previewSkills: (
      input: LinxPreviewExpertSkillsInput,
    ) => Effect.Effect<LinxExpertSkillPreview, ExpertSkillPreviewError>;
    readonly publishSkills: (input: LinxPublishExpertSkillsInput) => ExpertSaveResult;
    readonly publishV2: (
      input: LinxPublishExpertV2Input,
      actor: ExpertMutationActor | undefined,
    ) => Effect.Effect<
      LinxExpertDefinitionV2,
      ExpertWriteError | LinxExpertWriteForbiddenError | LinxIdempotencyConflictError
    >;
    readonly updateMetadata: (
      input: {
        readonly expertId: string;
        readonly expectedMetadataRevision: number;
        readonly clientRequestId: string;
        readonly icon?: LinxIdentityIcon | null;
        readonly preferredModel?: LinxExpertPreferredModel | null;
      },
      actor: ExpertMutationActor | undefined,
    ) => Effect.Effect<
      LinxExpertDefinitionV2,
      | ExpertWriteError
      | LinxExpertWriteForbiddenError
      | LinxIdempotencyConflictError
      | LinxRevisionConflictError
      | LinxDefinitionMissingError
      | LinxDefinitionArchivedError
    >;
    readonly getV2: (
      expertId: string,
    ) => Effect.Effect<
      LinxExpertDefinitionV2 | null,
      LinxSnapshotIntegrityError | LinxStorageError | SqlError.SqlError
    >;
    readonly getRevisionV2: (
      expertId: string,
      revision: number,
    ) => Effect.Effect<
      LinxExpertRevisionV2 | null,
      LinxSnapshotIntegrityError | LinxStorageError | SqlError.SqlError
    >;
    readonly archiveV2: (
      expertId: string,
      expectedRevision: number,
      actor: ExpertMutationActor | undefined,
      transition?: Partial<LinxArchiveExpertInput>,
    ) => Effect.Effect<LinxExpertDefinitionV2, ExpertWriteError | LinxExpertWriteForbiddenError>;
    readonly get: (
      expertId: string,
    ) => Effect.Effect<
      LinxExpertDefinition | null,
      LinxSnapshotIntegrityError | LinxStorageError | SqlError.SqlError
    >;
    readonly list: () => Effect.Effect<
      ReadonlyArray<LinxExpertDefinitionSummary>,
      LinxSnapshotIntegrityError | LinxStorageError | SqlError.SqlError
    >;
    readonly archive: (
      expertId: string,
      expectedRevision: number,
    ) => Effect.Effect<
      LinxExpertDefinitionSummary,
      | LinxDefinitionMissingError
      | LinxRevisionConflictError
      | LinxSkillInputError
      | LinxSnapshotIntegrityError
      | LinxStorageError
      | SqlError.SqlError
    >;
    /** Display metadata only; unlike `get`, it never reads the current revision's snapshot. */
    readonly identity: (expertId: string) => Effect.Effect<
      {
        readonly title: string;
        readonly icon: LinxIdentityIcon | null;
        readonly preferredModel: LinxExpertPreferredModel | null;
      } | null,
      LinxStorageError | SqlError.SqlError
    >;
    readonly assertSelectable: (
      expertId: string,
    ) => Effect.Effect<
      void,
      | LinxDefinitionMissingError
      | LinxDefinitionArchivedError
      | LinxStorageError
      | SqlError.SqlError
    >;
  }
>()("t3/linx/expert/ExpertDefinitionService") {}

export const layer = Layer.effect(
  ExpertDefinitionService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const snapshots = yield* ExpertSnapshotService;
    const resources = yield* LinxResourceStore;
    const skills = yield* SkillPackageService;
    const connections = yield* Effect.serviceOption(McpConnectionService);

    const selectDefinition = (expertId: string) =>
      sql<DefinitionRow>`
        SELECT expert_id, current_revision, metadata_revision, CAST(title AS BLOB) AS title_utf8,
               archived_at, deleted_at, created_at, updated_at, icon_json, preferred_model_json
        FROM expert_definitions WHERE expert_id = ${expertId}
      `;

    const selectRevision = (expertId: string, revision: number) =>
      sql<RevisionRow>`
        SELECT r.expert_id, r.revision, r.snapshot_id, r.created_at, r.assembly_hash, s.schema_version
        FROM expert_revisions AS r JOIN expert_snapshots AS s ON s.snapshot_id = r.snapshot_id
        WHERE r.expert_id = ${expertId} AND r.revision = ${revision}
      `;

    const selectCurrentRevision = Effect.fn("ExpertDefinitionService.selectCurrentRevision")(
      function* (row: DefinitionRow) {
        const [revision] = yield* selectRevision(row.expert_id, row.current_revision);
        if (revision === undefined) {
          return yield* new LinxStorageError({
            operation: "query",
            entity: "expert_revisions",
            category: "current-revision-missing",
          });
        }
        return revision;
      },
    );

    const readRevision = Effect.fn("ExpertDefinitionService.readRevision")(function* (
      row: RevisionRow,
    ) {
      const snapshot = yield* snapshots.getById(row.snapshot_id);
      if (
        snapshot === null ||
        snapshot.expertId !== row.expert_id ||
        snapshot.revision !== row.revision ||
        (snapshot.assemblyHash ?? null) !== row.assembly_hash
      ) {
        return yield* new LinxSnapshotIntegrityError({ snapshotId: row.snapshot_id });
      }
      return snapshot;
    });

    const previewFor = Effect.fn("ExpertDefinitionService.previewFor")(function* (
      roots: ReadonlyArray<LinxSkillRef>,
      row?: DefinitionRow,
    ) {
      let previous: ReadonlyArray<LinxSkillRef> = [];
      if (row !== undefined) {
        const revision = yield* selectCurrentRevision(row);
        const snapshot = yield* readRevision(revision);
        previous =
          revision.assembly_hash === null
            ? snapshot.skillSelection
            : yield* readExpertAssemblyNodes(sql, revision.assembly_hash);
      }
      return yield* previewExpertSkills(skills, roots, previous, row?.current_revision ?? null);
    });

    const readP1Head = Effect.fn("ExpertDefinitionService.readP1Head")(function* (
      expertId: string,
    ) {
      const [latest] = yield* sql<{ readonly snapshot_id: string }>`
        SELECT snapshot_id FROM expert_snapshots WHERE expert_id = ${expertId}
        ORDER BY revision DESC LIMIT 1
      `;
      if (latest === undefined)
        return yield* new LinxDefinitionMissingError({ entity: "expert", id: expertId });
      const snapshot = yield* snapshots.getById(latest.snapshot_id);
      if (
        snapshot === null ||
        snapshot.schemaVersion === 2 ||
        snapshot.assemblyHash !== undefined
      ) {
        return yield* new LinxSnapshotIntegrityError({ snapshotId: latest.snapshot_id });
      }
      return snapshot;
    });

    const previewSkills = Effect.fn("ExpertDefinitionService.previewSkills")(function* (
      input: LinxPreviewExpertSkillsInput,
    ) {
      return yield* readOnly(
        sql.withTransaction(
          Effect.gen(function* () {
            if (input.expertId === undefined) return yield* previewFor(input.skillRoots);
            const [row] = yield* selectDefinition(input.expertId);
            if (row === undefined) {
              const snapshot = yield* readP1Head(input.expertId);
              return yield* previewExpertSkills(
                skills,
                input.skillRoots,
                snapshot.skillSelection,
                snapshot.revision,
              );
            }
            if (row.archived_at !== null) {
              return yield* new LinxDefinitionArchivedError({
                entity: "expert",
                id: input.expertId,
              });
            }
            return yield* previewFor(input.skillRoots, row);
          }),
        ),
      );
    });

    type Approval = Pick<LinxPublishExpertSkillsInput, "skillRoots" | "approvedAssemblyHash">;
    const freezeApproved = Effect.fn("ExpertDefinitionService.freezeApproved")(function* (
      approval: Approval,
      row?: DefinitionRow,
    ) {
      const preview = yield* previewFor(approval.skillRoots, row);
      const assembly = preview.assembly;
      if (assembly.assemblyHash !== approval.approvedAssemblyHash) {
        return yield* new LinxExpertSkillApprovalError({ preview });
      }
      yield* freezeExpertAssembly(sql, assembly);
      return { assemblyHash: assembly.assemblyHash, skillRoots: assembly.roots };
    });

    const freezeForSave = Effect.fn("ExpertDefinitionService.freezeForSave")(function* (
      approval: Approval | undefined,
      row?: DefinitionRow,
    ) {
      if (approval !== undefined) return yield* freezeApproved(approval, row);
      if (row !== undefined && (yield* selectCurrentRevision(row)).assembly_hash !== null) {
        return yield* new LinxSkillInputError({
          location: "expert skillRoots",
          reason: "This expert requires an approved Skill assembly.",
        });
      }
      return {};
    });

    const validateReferences = Effect.fn("ExpertDefinitionService.validateReferences")(function* (
      references: LinxSaveExpertInput["references"],
    ) {
      for (const reference of references) {
        const filename = reference.relativePath.split("/").at(-1);
        if (filename?.split(".", 1)[0] !== reference.sha256) {
          return yield* new LinxDependencyMissingError({
            entity: "reference",
            id: reference.relativePath,
            category: "hash-path-mismatch",
          });
        }
        yield* resources.read(reference.relativePath);
      }
    });

    const validateContent = Effect.fn("ExpertDefinitionService.validateContent")(function* (
      input: LinxSaveExpertInput,
    ) {
      yield* validateReferences(input.references);
      for (const skill of input.skillSelection) {
        const installed = yield* skills.get(skill.packageId, skill.revision);
        if (installed === null) {
          return yield* new LinxDependencyMissingError({
            entity: "skill",
            id: skill.packageId,
            category: "revision-missing",
          });
        }
        const revision = installed.revisions.find((entry) => entry.revision === skill.revision);
        if (revision === undefined || revision.contentHash !== skill.contentHash) {
          return yield* new LinxDependencyMissingError({
            entity: "skill",
            id: skill.packageId,
            category: "hash-mismatch",
          });
        }
        if (revision.schemaVersion === 2) {
          return yield* new LinxDependencyMissingError({
            entity: "skill",
            id: skill.packageId,
            category: "skill-v2-assembly-required",
          });
        }
      }
    });

    // Some supported Node SQLite releases truncate TEXT reads at an embedded NUL.
    const definitionTitle = (row: Pick<DefinitionRow, "title_utf8">) =>
      Buffer.from(row.title_utf8).toString("utf8");

    const definitionFrom = (
      row: DefinitionRow,
      snapshot: LinxExpertSnapshot,
    ): LinxExpertDefinition => ({
      expertId: row.expert_id,
      title: definitionTitle(row),
      currentRevision: row.current_revision,
      metadataRevision: row.metadata_revision,
      preferredModel: parsePreferredModel(row.preferred_model_json),
      snapshotId: snapshot.snapshotId,
      contentHash: snapshot.contentHash,
      archived: row.archived_at !== null,
      updatedAt: row.updated_at,
      persona: snapshot.persona,
      references: snapshot.references,
      skillSelection: snapshot.skillSelection,
      ...(snapshot.assemblyHash === undefined ? {} : { assemblyHash: snapshot.assemblyHash }),
      ...(snapshot.skillRoots === undefined ? {} : { skillRoots: snapshot.skillRoots }),
      mcpGrants: snapshot.mcpGrants,
      createdAt: row.created_at,
      icon: parseStoredIcon(row.icon_json),
    });

    const readDefinition = Effect.fn("ExpertDefinitionService.read")(function* (expertId: string) {
      const [row] = yield* selectDefinition(expertId);
      if (row === undefined) return null;
      const current = yield* selectCurrentRevision(row);
      return definitionFrom(row, yield* readRevision(current));
    });

    const findDefinition = Effect.fn("ExpertDefinitionService.findDefinition")(function* (
      expertId: string,
    ) {
      const [row] = yield* selectDefinition(expertId);
      if (row === undefined)
        return yield* new LinxDefinitionMissingError({ entity: "expert", id: expertId });
      return row;
    });

    const revisionConflict = (expected: number | undefined, row: DefinitionRow) =>
      new LinxRevisionConflictError({
        entity: "expert",
        expectedRevision: expected ?? row.current_revision,
        actualRevision: row.current_revision,
      });

    const checkActive = Effect.fn("ExpertDefinitionService.checkActive")(function* (
      row: DefinitionRow,
    ) {
      if (row.archived_at !== null) {
        return yield* new LinxDefinitionArchivedError({ entity: "expert", id: row.expert_id });
      }
    });

    const validateV2Write = (actor: ExpertMutationActor | undefined) =>
      actor?.canManageExperts === true
        ? Effect.succeed(actor)
        : Effect.fail(new LinxExpertWriteForbiddenError());

    const versionError = new LinxSkillInputError({
      location: "expert schemaVersion",
      reason: "Use the matching Expert version's configuration API",
    });

    const writeRevision = Effect.fn("ExpertDefinitionService.writeRevision")(function* <
      Snapshot extends LinxExpertSnapshot,
      E,
    >(
      row: DefinitionRow | undefined,
      title: string,
      icon: LinxIdentityIcon | null | undefined,
      revisionStrategy: "next" | "after-snapshots" | "next-available",
      createSnapshot: (expertId: string, revision: number) => Effect.Effect<Snapshot, E>,
    ) {
      const expertId = row?.expert_id ?? newExpertId();
      let revision = (row?.current_revision ?? 0) + 1;
      if (row !== undefined && revisionStrategy !== "next") {
        const occupied = yield* sql<{ readonly revision: number }>`
          SELECT revision FROM expert_snapshots
          WHERE expert_id = ${expertId} AND revision >= ${revision}
          ORDER BY revision
        `;
        if (revisionStrategy === "after-snapshots") {
          revision = (occupied.at(-1)?.revision ?? row.current_revision) + 1;
        } else {
          for (const existing of occupied) {
            if (existing.revision !== revision) break;
            revision++;
          }
        }
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      const iconJson =
        icon === undefined
          ? (row?.icon_json ?? null)
          : icon === null
            ? null
            : encodeStoredIcon(icon);
      const preferredJson = row?.preferred_model_json ?? null;
      if (icon != null && iconJson !== row?.icon_json) yield* validateIconForSave(icon, resources);
      if (row === undefined) {
        yield* sql`
          INSERT INTO expert_definitions
            (expert_id, current_revision, metadata_revision, title, archived_at, created_at, updated_at,
             icon_json, preferred_model_json)
          VALUES (${expertId}, ${revision}, 1, ${title}, NULL, ${now}, ${now}, ${iconJson}, ${preferredJson})
        `;
      }
      const snapshot = yield* createSnapshot(expertId, revision);
      yield* sql`
        INSERT INTO expert_revisions (expert_id, revision, snapshot_id, created_at, assembly_hash)
        VALUES (${expertId}, ${revision}, ${snapshot.snapshotId}, ${now}, ${snapshot.assemblyHash ?? null})
      `;
      if (row !== undefined) {
        const updated = yield* sql<{ readonly revision: number }>`
          UPDATE expert_definitions
          SET current_revision = ${revision}, title = ${title}, updated_at = ${now}, icon_json = ${iconJson}
          WHERE expert_id = ${expertId} AND current_revision = ${row.current_revision}
          RETURNING current_revision AS revision
        `;
        if (updated.length === 0) return yield* revisionConflict(row.current_revision, row);
      }
      return { row: yield* findDefinition(expertId), snapshot };
    });

    const save = Effect.fn("ExpertDefinitionService.save")(function* (
      input: LinxSaveExpertInput,
      approval?: Pick<LinxPublishExpertSkillsInput, "skillRoots" | "approvedAssemblyHash">,
    ) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row =
              input.expertId === undefined ? undefined : yield* findDefinition(input.expertId);
            if (row !== undefined) {
              yield* checkActive(row);
              if ((yield* selectCurrentRevision(row)).schema_version === 2)
                return yield* versionError;
              if (input.expectedRevision !== row.current_revision) {
                if (approval !== undefined) {
                  return yield* new LinxExpertSkillApprovalError({
                    preview: yield* previewFor(approval.skillRoots, row),
                  });
                }
                return yield* revisionConflict(input.expectedRevision, row);
              }
            }
            const content = yield* contentFromInput(input);
            yield* validateContent(input);
            const frozen = yield* freezeForSave(approval, row);
            const saved = yield* writeRevision(
              row,
              input.title.trim(),
              input.icon,
              approval === undefined ? "next" : "after-snapshots",
              (expertId, revision) =>
                snapshots.create({ ...content, ...frozen, expertId, revision }),
            );
            return definitionFrom(saved.row, saved.snapshot);
          }),
        )
        .pipe(Effect.mapError((cause) => (cause._tag === "SqlError" ? toError(cause) : cause)));
    });

    const publishSkills = Effect.fn("ExpertDefinitionService.publishSkills")(function* (
      input: LinxPublishExpertSkillsInput,
    ) {
      if ((input.expertId === undefined) !== (input.expectedRevision === undefined)) {
        return yield* new LinxSkillInputError({
          location: "expert expectedRevision",
          reason: "Updates require both expertId and expectedRevision",
        });
      }
      return yield* save({ ...input, skillSelection: [] }, input);
    });

    const v2Definition = (
      snapshot: LinxExpertSnapshotV2,
      metadata: Pick<DefinitionRow, "metadata_revision" | "preferred_model_json"> & {
        readonly archived_at?: string | null;
      },
      archived: boolean,
      iconJson: string | null,
    ): LinxExpertDefinitionV2 => ({
      schemaVersion: 2,
      expertId: snapshot.expertId,
      currentRevision: snapshot.revision,
      metadataRevision: metadata.metadata_revision,
      preferredModel: parsePreferredModel(metadata.preferred_model_json),
      archived,
      ...(archived && metadata.archived_at ? { archivedAt: metadata.archived_at } : {}),
      icon: parseStoredIcon(iconJson),
      snapshotId: snapshot.snapshotId,
      contentHash: snapshot.contentHash,
      assemblyHash: snapshot.assemblyHash,
      configuration: snapshot.configuration,
    });

    // The surrounding write transaction serializes this transition with legacy createSnapshot.
    const upgradeP1Head = Effect.fn("ExpertDefinitionService.upgradeP1Head")(function* (
      expertId: string,
      expectedRevision: number | undefined,
    ) {
      const p1 = yield* readP1Head(expertId);
      if (expectedRevision !== p1.revision) {
        return yield* new LinxRevisionConflictError({
          entity: "expert",
          expectedRevision: expectedRevision ?? 0,
          actualRevision: p1.revision,
        });
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO expert_definitions
          (expert_id, current_revision, metadata_revision, title, created_at, updated_at,
           preferred_model_json)
        VALUES (${expertId}, ${p1.revision}, 1, ${expertId}, ${p1.createdAt}, ${now}, 'null')
      `;
      yield* sql`
        INSERT INTO expert_revisions (expert_id, revision, snapshot_id, created_at)
        SELECT expert_id, revision, snapshot_id, created_at FROM expert_snapshots
        WHERE expert_id = ${expertId} AND schema_version = 1
      `;
      return yield* findDefinition(expertId);
    });

    const publishV2 = Effect.fn("ExpertDefinitionService.publishV2")(function* (
      request: LinxPublishExpertV2Input,
      authority: ExpertMutationActor | undefined,
    ) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const { environmentId, actor } = yield* validateV2Write(authority);
            const invalid = new LinxSkillInputError({
              location: "expert configuration",
              reason: "The v2 publication does not match the Expert configuration schema",
            });
            const input = yield* decodePublishV2(request).pipe(Effect.mapError(() => invalid));
            if ((input.expertId === undefined) !== (input.expectedRevision === undefined)) {
              return yield* new LinxSkillInputError({
                location: "expert expectedRevision",
                reason: "Updates require both expertId and expectedRevision",
              });
            }
            const { configuration, requestHash } = yield* Effect.try({
              try: () => {
                const configuration = normalizeExpertV2Configuration(input.configuration);
                const canonical = canonicalExpertV2Json([
                  input.expertId ?? null,
                  input.expectedRevision ?? null,
                  configuration,
                  input.approvedAssemblyHash,
                  input.icon === undefined ? [] : [input.icon],
                  input.preferredModel === undefined ? [] : [input.preferredModel],
                  // Keep the original digest for receipts created before dual concurrency checks.
                  ...(input.expectedMetadataRevision === undefined
                    ? []
                    : [input.expectedMetadataRevision]),
                ]);
                const requestHash = NodeCrypto.createHash("sha256")
                  .update(`linx-expert-publish/2\0${canonical}`)
                  .digest("hex");
                return { configuration, requestHash };
              },
              catch: () => invalid,
            });

            const [receipt] = yield* sql<PublicationReceipt>`
          SELECT request_hash, expert_id, revision, icon_json, metadata_revision,
                 preferred_model_json
          FROM expert_publish_receipts
          WHERE environment_id = ${environmentId} AND actor = ${actor}
            AND client_request_id = ${input.clientRequestId}
        `;
            if (receipt !== undefined) {
              if (receipt.request_hash !== requestHash) {
                return yield* new LinxIdempotencyConflictError({
                  idempotencyKey: input.clientRequestId,
                });
              }
              const [revision] = yield* selectRevision(receipt.expert_id, receipt.revision);
              if (revision === undefined || revision.schema_version !== 2) {
                return yield* new LinxStorageError({
                  operation: "read",
                  entity: "expert_publish_receipts",
                  category: "publication-revision-missing",
                });
              }
              const snapshot = yield* readRevision(revision);
              if (snapshot.schemaVersion !== 2) {
                return yield* new LinxSnapshotIntegrityError({ snapshotId: revision.snapshot_id });
              }
              const [definition] = yield* selectDefinition(receipt.expert_id);
              if (definition === undefined)
                return yield* new LinxStorageError({
                  operation: "read",
                  entity: "expert_definitions",
                  category: "publication-definition-missing",
                });
              return v2Definition(
                snapshot,
                {
                  metadata_revision: receipt.metadata_revision ?? definition.metadata_revision,
                  preferred_model_json:
                    receipt.preferred_model_json ?? definition.preferred_model_json,
                },
                false,
                receipt.icon_json,
              );
            }

            let row: DefinitionRow | undefined;
            if (input.expertId !== undefined) {
              [row] = yield* selectDefinition(input.expertId);
              if (row === undefined)
                row = yield* upgradeP1Head(input.expertId, input.expectedRevision);
            }
            if (row !== undefined) {
              yield* checkActive(row);
              if (row.current_revision !== input.expectedRevision) {
                return yield* revisionConflict(input.expectedRevision, row);
              }
            }
            if (row && (input.icon !== undefined || input.preferredModel !== undefined)) {
              if (input.expectedMetadataRevision === undefined) {
                return yield* new LinxSkillInputError({
                  location: "expectedMetadataRevision",
                  reason:
                    "Upgrade the client and reload preferences before publishing a mixed update",
                });
              }
              if (input.expectedMetadataRevision !== row.metadata_revision) {
                return yield* new LinxRevisionConflictError({
                  entity: "expert metadata",
                  expectedRevision: input.expectedMetadataRevision,
                  actualRevision: row.metadata_revision,
                });
              }
            }
            for (const reference of configuration.references) {
              yield* readExpertReference(resources, reference);
            }
            for (const tool of configuration.nativeTools) {
              if (expertNativeToolCapability(tool) === undefined) {
                return yield* new LinxSkillInputError({
                  location: "expert nativeTools",
                  reason:
                    tool === "skill-script"
                      ? "Frozen Skill script grants were removed. Refresh Studio before publishing"
                      : "The selected host tool cannot be confined to the Expert thread",
                });
              }
            }
            for (const grant of configuration.mcpGrants) {
              const connection = Option.isSome(connections)
                ? yield* connections.value.resolveCurrentGrant(grant.connectionId, grant.revision)
                : null;
              if (
                connection === null ||
                !grant.tools.every((name) => connection.tools.some((tool) => tool.name === name))
              ) {
                return yield* new LinxDependencyMissingError({
                  entity: "connection",
                  id: grant.connectionId,
                  category: "grant-stale-or-outside-current-catalog",
                });
              }
            }
            const { assemblyHash } = yield* freezeApproved(
              {
                skillRoots: configuration.skillRoots,
                approvedAssemblyHash: input.approvedAssemblyHash,
              },
              row,
            );
            const currentMetadataRevision = row?.metadata_revision ?? 1;
            const currentPreferredModel = parsePreferredModel(row?.preferred_model_json ?? null);
            const preferredModel =
              input.preferredModel === undefined ? currentPreferredModel : input.preferredModel;
            const iconChanged =
              row !== undefined &&
              input.icon !== undefined &&
              (input.icon === null
                ? row.icon_json !== null
                : encodeStoredIcon(input.icon) !== row.icon_json);
            const preferredChanged =
              row !== undefined &&
              input.preferredModel !== undefined &&
              !samePreferredModel(currentPreferredModel, preferredModel);
            const advanceMetadata = iconChanged || preferredChanged;
            const saved = yield* writeRevision(
              row,
              configuration.title,
              input.icon,
              "next-available",
              (expertId, revision) =>
                snapshots.createV2({ expertId, revision, configuration, assemblyHash }),
            );
            let resultingMetadataRevision = currentMetadataRevision;
            let resultingPreferredModelJson = row?.preferred_model_json ?? "null";
            if (input.preferredModel !== undefined) {
              resultingPreferredModelJson = preferredModelJson(preferredModel);
            }
            if (advanceMetadata) {
              const metadata = yield* sql<{ readonly metadata_revision: number }>`
                UPDATE expert_definitions
                SET preferred_model_json = ${resultingPreferredModelJson},
                    metadata_revision = metadata_revision + 1,
                    updated_at = ${DateTime.formatIso(yield* DateTime.now)}
                WHERE expert_id = ${saved.row.expert_id}
                  AND metadata_revision = ${input.expectedMetadataRevision!}
                RETURNING metadata_revision
              `;
              if (metadata.length === 0) {
                return yield* revisionConflict(input.expectedRevision, saved.row);
              }
              resultingMetadataRevision = metadata[0]!.metadata_revision;
            } else if (
              input.preferredModel !== undefined &&
              preferredModelJson(preferredModel) !== (row?.preferred_model_json ?? "null")
            ) {
              yield* sql`
                UPDATE expert_definitions
                SET preferred_model_json = ${resultingPreferredModelJson},
                    updated_at = ${DateTime.formatIso(yield* DateTime.now)}
                WHERE expert_id = ${saved.row.expert_id}
              `;
            }
            yield* sql`
          INSERT INTO expert_publish_receipts
            (environment_id, actor, client_request_id, request_hash, expert_id, revision,
             icon_json, metadata_revision, preferred_model_json)
          VALUES (${environmentId}, ${actor}, ${input.clientRequestId}, ${requestHash},
            ${saved.snapshot.expertId}, ${saved.snapshot.revision}, ${saved.row.icon_json},
            ${resultingMetadataRevision}, ${resultingPreferredModelJson})
        `;
            return v2Definition(
              saved.snapshot,
              {
                metadata_revision: resultingMetadataRevision,
                preferred_model_json: resultingPreferredModelJson,
              },
              false,
              saved.row.icon_json,
            );
          }),
        )
        .pipe(Effect.mapError((cause) => (cause._tag === "SqlError" ? toError(cause) : cause)));
    });

    const getV2 = Effect.fn("ExpertDefinitionService.getV2")(function* (expertId: string) {
      return yield* readOnly(
        sql.withTransaction(
          Effect.gen(function* () {
            const [row] = yield* selectDefinition(expertId);
            if (row === undefined) return null;
            const revision = yield* selectCurrentRevision(row);
            const snapshot = yield* readRevision(revision);
            return snapshot.schemaVersion === 2
              ? v2Definition(snapshot, row, row.archived_at !== null, row.icon_json)
              : null;
          }),
        ),
      );
    });

    const getRevisionV2 = Effect.fn("ExpertDefinitionService.getRevisionV2")(function* (
      expertId: string,
      revision: number,
    ) {
      const [row] = yield* selectRevision(expertId, revision);
      if (row === undefined || row.schema_version !== 2) return null;
      const snapshot = yield* readRevision(row);
      if (snapshot.schemaVersion !== 2) {
        return yield* new LinxSnapshotIntegrityError({ snapshotId: row.snapshot_id });
      }
      return {
        schemaVersion: 2,
        expertId,
        revision,
        snapshotId: snapshot.snapshotId,
        assemblyHash: snapshot.assemblyHash,
        contentHash: snapshot.contentHash,
        configuration: snapshot.configuration,
        createdAt: snapshot.createdAt,
      } satisfies LinxExpertRevisionV2;
    });

    const updateMetadata = Effect.fn("ExpertDefinitionService.updateMetadata")(function* (
      input: {
        readonly expertId: string;
        readonly expectedMetadataRevision: number;
        readonly clientRequestId: string;
        readonly icon?: LinxIdentityIcon | null;
        readonly preferredModel?: LinxExpertPreferredModel | null;
      },
      authority: ExpertMutationActor | undefined,
    ) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const { environmentId, actor } = yield* validateV2Write(authority);
            const [row] = yield* selectDefinition(input.expertId);
            if (row === undefined) {
              return yield* new LinxDefinitionMissingError({
                entity: "expert",
                id: input.expertId,
              });
            }
            const requestHash = NodeCrypto.createHash("sha256")
              .update(
                `linx-expert-metadata/1\0${canonicalExpertV2Json({
                  expertId: input.expertId,
                  expectedMetadataRevision: input.expectedMetadataRevision,
                  ...(input.icon === undefined ? {} : { icon: input.icon }),
                  ...(input.preferredModel === undefined
                    ? {}
                    : { preferredModel: input.preferredModel }),
                })}`,
              )
              .digest("hex");
            const [receipt] = yield* sql<MetadataReceipt>`
              SELECT request_hash, expert_id, resulting_metadata_revision
              FROM expert_metadata_receipts
              WHERE environment_id = ${environmentId} AND actor = ${actor}
                AND client_request_id = ${input.clientRequestId}
            `;
            if (receipt !== undefined) {
              if (receipt.request_hash !== requestHash) {
                return yield* new LinxIdempotencyConflictError({
                  idempotencyKey: input.clientRequestId,
                });
              }
              const [current] = yield* selectDefinition(input.expertId);
              if (current === undefined) {
                return yield* new LinxDefinitionMissingError({
                  entity: "expert",
                  id: input.expertId,
                });
              }
              const revision = yield* selectCurrentRevision(current);
              const snapshot = yield* readRevision(revision);
              if (snapshot.schemaVersion !== 2) {
                return yield* new LinxSnapshotIntegrityError({
                  snapshotId: revision.snapshot_id,
                });
              }
              return v2Definition(
                snapshot,
                current,
                current.archived_at !== null,
                current.icon_json,
              );
            }
            yield* checkActive(row);
            const iconJson =
              input.icon === undefined
                ? row.icon_json
                : input.icon === null
                  ? null
                  : encodeStoredIcon(input.icon);
            const currentIcon = parseStoredIcon(row.icon_json);
            if (
              input.icon !== undefined &&
              input.icon !== null &&
              input.icon.kind === "image" &&
              !(currentIcon?.kind === "image" && currentIcon.assetPath === input.icon.assetPath)
            ) {
              yield* validateIconForSave(input.icon, resources);
            }
            if (row.metadata_revision !== input.expectedMetadataRevision) {
              return yield* new LinxRevisionConflictError({
                entity: "expert metadata",
                expectedRevision: input.expectedMetadataRevision,
                actualRevision: row.metadata_revision,
              });
            }
            const changed =
              iconJson !== row.icon_json ||
              (input.preferredModel !== undefined &&
                !samePreferredModel(
                  parsePreferredModel(row.preferred_model_json),
                  input.preferredModel,
                ));
            let resultingRevision = row.metadata_revision;
            if (changed) {
              const updated = yield* sql<{ readonly metadata_revision: number }>`
              UPDATE expert_definitions
              SET metadata_revision = metadata_revision + 1,
                  icon_json = ${iconJson},
                  preferred_model_json = ${
                    input.preferredModel === undefined
                      ? row.preferred_model_json
                      : preferredModelJson(input.preferredModel)
                  },
                  updated_at = ${DateTime.formatIso(yield* DateTime.now)}
              WHERE expert_id = ${input.expertId}
                AND metadata_revision = ${input.expectedMetadataRevision}
              RETURNING metadata_revision
            `;
              if (updated.length === 0) {
                return yield* new LinxRevisionConflictError({
                  entity: "expert metadata",
                  expectedRevision: input.expectedMetadataRevision,
                  actualRevision: row.metadata_revision,
                });
              }
              resultingRevision = updated[0]!.metadata_revision;
            }
            yield* sql`
              INSERT INTO expert_metadata_receipts
                (environment_id, actor, client_request_id, expert_id, request_hash,
                 resulting_metadata_revision, created_at)
              VALUES (${environmentId}, ${actor}, ${input.clientRequestId}, ${input.expertId},
                ${requestHash}, ${resultingRevision},
                ${DateTime.formatIso(yield* DateTime.now)})
            `;
            const [current] = yield* selectDefinition(input.expertId);
            if (current === undefined) {
              return yield* new LinxDefinitionMissingError({
                entity: "expert",
                id: input.expertId,
              });
            }
            const revision = yield* selectCurrentRevision(current);
            const snapshot = yield* readRevision(revision);
            if (snapshot.schemaVersion !== 2) {
              return yield* new LinxSnapshotIntegrityError({ snapshotId: revision.snapshot_id });
            }
            return v2Definition(snapshot, current, current.archived_at !== null, current.icon_json);
          }),
        )
        .pipe(Effect.mapError((cause) => (cause._tag === "SqlError" ? toError(cause) : cause)));
    });

    const get = Effect.fn("ExpertDefinitionService.get")(function* (expertId: string) {
      return yield* readDefinition(expertId);
    });

    const list = Effect.fn("ExpertDefinitionService.list")(function* () {
      const rows = yield* sql<
        DefinitionRow & {
          readonly snapshot_id: string;
          readonly content_hash: string;
          readonly role_type: string | null;
        }
      >`
        SELECT d.expert_id, d.current_revision, d.metadata_revision, CAST(d.title AS BLOB) AS title_utf8,
               d.archived_at, d.deleted_at, d.created_at, d.updated_at, d.icon_json, d.preferred_model_json,
               r.snapshot_id, s.content_hash,
               CASE WHEN s.schema_version = 2 AND json_valid(s.content_json)
                    THEN json_extract(s.content_json, '$[0].roleType') END AS role_type
        FROM expert_definitions AS d
        INNER JOIN expert_revisions AS r
          ON r.expert_id = d.expert_id AND r.revision = d.current_revision
        INNER JOIN expert_snapshots AS s ON s.snapshot_id = r.snapshot_id
        ORDER BY d.title, d.expert_id
      `;
      return rows.map((row) => ({
        expertId: row.expert_id,
        title: definitionTitle(row),
        currentRevision: row.current_revision,
        metadataRevision: row.metadata_revision,
        preferredModel: parsePreferredModel(row.preferred_model_json),
        ...(row.role_type === "coordinator" || row.role_type === "specialist"
          ? { roleType: row.role_type }
          : {}),
        snapshotId: row.snapshot_id,
        contentHash: row.content_hash,
        archived: row.archived_at !== null,
        ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
        ...(row.deleted_at === null ? {} : { deleted: true }),
        updatedAt: row.updated_at,
        icon: parseStoredIcon(row.icon_json),
      }));
    });

    const archiveRevision = Effect.fn("ExpertDefinitionService.archiveRevision")(function* (
      expertId: string,
      expectedRevision: number,
      schemaVersion: 1 | 2,
      transition: Partial<LinxArchiveExpertInput> = {},
    ) {
      const row = yield* findDefinition(expertId);
      const current = yield* selectCurrentRevision(row);
      if (current.schema_version !== schemaVersion) return yield* versionError;
      if (row.current_revision !== expectedRevision)
        return yield* revisionConflict(expectedRevision, row);
      const snapshot = yield* readRevision(current);
      const now = DateTime.formatIso(yield* DateTime.now);
      const action = transition.action;
      if (action !== undefined) {
        if (
          transition.expectedArchivedAt !== undefined &&
          transition.expectedArchivedAt !== row.archived_at
        ) {
          return yield* revisionConflict(expectedRevision, row);
        }
        const archivedAt = action === "delete" ? now : null;
        const deletedAt = action === "delete" ? now : null;
        yield* sql`
          UPDATE expert_definitions
          SET archived_at = ${archivedAt}, deleted_at = ${deletedAt}, updated_at = ${now}
          WHERE expert_id = ${expertId} AND current_revision = ${expectedRevision}
        `;
        return {
          row: { ...row, archived_at: archivedAt, deleted_at: deletedAt, updated_at: now },
          snapshot,
        };
      }
      const archived = transition.archived ?? true;
      if (schemaVersion === 2 && archived === (row.archived_at !== null)) return { row, snapshot };
      if (
        (!archived || transition.expectedArchivedAt !== undefined) &&
        transition.expectedArchivedAt !== row.archived_at
      )
        return yield* revisionConflict(expectedRevision, row);
      yield* sql`
        UPDATE expert_definitions
        SET archived_at = ${archived ? now : null}, updated_at = ${now}
        WHERE expert_id = ${expertId} AND current_revision = ${expectedRevision} AND archived_at IS ${row.archived_at}
      `;
      return { row: { ...row, archived_at: archived ? now : null, updated_at: now }, snapshot };
    });

    const archive = Effect.fn("ExpertDefinitionService.archive")(function* (
      expertId: string,
      expectedRevision: number,
    ) {
      const { row, snapshot } = yield* sql.withTransaction(
        archiveRevision(expertId, expectedRevision, 1),
      );
      return {
        expertId,
        title: definitionTitle(row),
        currentRevision: row.current_revision,
        metadataRevision: row.metadata_revision,
        preferredModel: parsePreferredModel(row.preferred_model_json),
        snapshotId: snapshot.snapshotId,
        contentHash: snapshot.contentHash,
        archived: true,
        updatedAt: row.updated_at,
        icon: parseStoredIcon(row.icon_json),
      };
    });

    const archiveV2 = Effect.fn("ExpertDefinitionService.archiveV2")(function* (
      expertId: string,
      expectedRevision: number,
      actor: ExpertMutationActor | undefined,
      transition?: Partial<LinxArchiveExpertInput>,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* validateV2Write(actor);
          const { row, snapshot } = yield* archiveRevision(
            expertId,
            expectedRevision,
            2,
            transition,
          );
          if (snapshot.schemaVersion !== 2) {
            return yield* new LinxSnapshotIntegrityError({ snapshotId: snapshot.snapshotId });
          }
          return v2Definition(snapshot, row, row.archived_at !== null, row.icon_json);
        }),
      );
    });

    const identity = Effect.fn("ExpertDefinitionService.identity")(function* (expertId: string) {
      const rows = yield* sql<
        Pick<DefinitionRow, "title_utf8" | "icon_json" | "preferred_model_json">
      >`
        SELECT CAST(title AS BLOB) AS title_utf8, icon_json, preferred_model_json
        FROM expert_definitions WHERE expert_id = ${expertId}
      `;
      const row = rows[0];
      return row === undefined
        ? null
        : {
            title: definitionTitle(row),
            icon: parseStoredIcon(row.icon_json),
            preferredModel: parsePreferredModel(row.preferred_model_json),
          };
    });

    const assertSelectable = Effect.fn("ExpertDefinitionService.assertSelectable")(function* (
      expertId: string,
    ) {
      const row = (yield* selectDefinition(expertId))[0];
      // P1 snapshots predate definitions and stay selectable until they are saved again.
      if (row === undefined) return;
      if (row.archived_at !== null) {
        return yield* new LinxDefinitionArchivedError({ entity: "expert", id: expertId });
      }
    });

    return ExpertDefinitionService.of({
      save,
      previewSkills,
      publishSkills,
      publishV2,
      updateMetadata,
      getV2,
      getRevisionV2,
      archiveV2,
      get,
      list,
      archive,
      identity,
      assertSelectable,
    });
  }),
);
