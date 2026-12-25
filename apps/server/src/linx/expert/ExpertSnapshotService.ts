// @effect-diagnostics nodeBuiltinImport:off - snapshot ids and hashes use node:crypto directly.
// @effect-diagnostics globalJsonInEffect:off - stored content is parsed under Effect.try.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";
import {
  LinxSkillRef,
  type LinxExpertConfiguration,
  type LinxExpertSummary,
} from "@t3tools/contracts";

import { canonicalExpertV2Json, normalizeExpertV2Configuration } from "./ExpertV2Fingerprint.ts";

import {
  LinxSkillInputError,
  LinxSnapshotConflictError,
  LinxSnapshotIntegrityError,
  LinxStorageError,
} from "../persistence/Errors.ts";
import { parseStoredIcon } from "../persistence/IdentityIcon.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";

export interface LinxSnapshotReference {
  readonly name: string;
  readonly relativePath: string;
  readonly sha256: string;
}

export interface LinxSnapshotSkillSelection {
  readonly packageId: string;
  readonly revision: number;
  readonly contentHash: string;
}

export interface LinxSnapshotMcpGrant {
  readonly connectionId: string;
  readonly revision: number;
  readonly tools: ReadonlyArray<string>;
}

export interface LinxExpertSnapshotContent {
  readonly persona: string;
  readonly references: ReadonlyArray<LinxSnapshotReference>;
  readonly skillSelection: ReadonlyArray<LinxSnapshotSkillSelection>;
  readonly mcpGrants: ReadonlyArray<LinxSnapshotMcpGrant>;
  readonly connectionRevisions: Readonly<Record<string, number>>;
  readonly assemblyHash?: string;
  readonly skillRoots?: ReadonlyArray<LinxSkillRef>;
}

interface SnapshotMetadata {
  readonly snapshotId: string;
  readonly expertId: string;
  readonly revision: number;
  readonly contentHash: string;
  readonly createdAt: string;
}

export interface LinxExpertSnapshotV2 extends LinxExpertSnapshotContent, SnapshotMetadata {
  readonly schemaVersion: 2;
  readonly configuration: LinxExpertConfiguration;
  readonly assemblyHash: string;
  readonly skillRoots: ReadonlyArray<LinxSkillRef>;
}

export type LinxExpertSnapshot = LinxExpertSnapshotV2;

interface CreateExpertSnapshotV2Input {
  readonly expertId: string;
  readonly revision: number;
  readonly configuration: LinxExpertConfiguration;
  readonly assemblyHash: string;
}

const sha256 = (value: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const snapshotIdFor = (expertId: string, revision: number, contentHash: string): string =>
  `snap_${sha256(`${expertId}\0${revision}\0${contentHash}`).slice(0, 32)}`;

interface SnapshotRow {
  readonly snapshot_id: string;
  readonly expert_id: string;
  readonly revision: number;
  readonly schema_version: number;
  readonly content_json: string;
  readonly content_hash: string;
  readonly created_at: string;
  readonly title?: string;
  readonly icon_json?: string | null;
  readonly preferred_model_json?: string | null;
}

const metadata = (row: SnapshotRow): SnapshotMetadata => ({
  snapshotId: row.snapshot_id,
  expertId: row.expert_id,
  revision: row.revision,
  contentHash: row.content_hash,
  createdAt: row.created_at,
});

const isAssemblyHash = Schema.is(LinxSkillRef.fields.contentHash);

const v2Content = (config: LinxExpertConfiguration, assemblyHash: string): string => {
  if (!isAssemblyHash(assemblyHash)) throw new Error("The Skill assembly hash is invalid.");
  return canonicalExpertV2Json([config, assemblyHash]);
};

const v2Hash = (contentJson: string): string => sha256(`linx-expert/2\0${contentJson}`);

const verifiedSnapshot = (row: SnapshotRow) =>
  Effect.try({
    try: (): LinxExpertSnapshot => {
      if (
        row.schema_version !== 2 ||
        !Number.isSafeInteger(row.revision) ||
        row.revision < 1 ||
        !row.expert_id.isWellFormed() ||
        v2Hash(row.content_json) !== row.content_hash ||
        snapshotIdFor(row.expert_id, row.revision, row.content_hash) !== row.snapshot_id
      ) {
        throw new Error("The Expert Snapshot identity or content hash is invalid.");
      }
      const parsed: unknown = JSON.parse(row.content_json);
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[1] !== "string") {
        throw new Error(
          "The Expert Snapshot content must be a configuration and assembly hash pair.",
        );
      }
      const assemblyHash = parsed[1];
      const configuration = normalizeExpertV2Configuration(parsed[0]);
      const canonical = v2Content(configuration, assemblyHash);
      if (canonical !== row.content_json) {
        throw new Error("The Expert Snapshot content is not canonical.");
      }
      return {
        ...metadata(row),
        schemaVersion: 2,
        configuration,
        persona: configuration.persona,
        references: configuration.references,
        skillSelection: [],
        assemblyHash,
        skillRoots: configuration.skillRoots,
        mcpGrants: configuration.mcpGrants,
        connectionRevisions: Object.fromEntries(
          configuration.mcpGrants.map(({ connectionId, revision }) => [connectionId, revision]),
        ),
      };
    },
    catch: () => new LinxSnapshotIntegrityError({ snapshotId: row.snapshot_id }),
  });

export class ExpertSnapshotService extends Context.Service<
  ExpertSnapshotService,
  {
    readonly createV2: (
      input: CreateExpertSnapshotV2Input,
    ) => Effect.Effect<
      LinxExpertSnapshotV2,
      | LinxSkillInputError
      | LinxSnapshotConflictError
      | LinxSnapshotIntegrityError
      | LinxStorageError
      | SqlError.SqlError
    >;
    readonly getById: (
      snapshotId: string,
    ) => Effect.Effect<
      LinxExpertSnapshot | null,
      LinxSnapshotIntegrityError | LinxStorageError | SqlError.SqlError
    >;
    readonly getByRevision: (
      expertId: string,
      revision: number,
    ) => Effect.Effect<
      LinxExpertSnapshot | null,
      LinxSnapshotIntegrityError | LinxStorageError | SqlError.SqlError
    >;
    readonly listLatest: (
    ) => Effect.Effect<
      ReadonlyArray<LinxExpertSummary>,
      LinxSnapshotIntegrityError | SqlError.SqlError
    >;
  }
>()("t3/linx/expert/ExpertSnapshotService") {}

export const layer = Layer.effect(
  ExpertSnapshotService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;

    const selectByRevision = (expertId: string, revision: number) =>
      sql<SnapshotRow>`
        SELECT snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at
        FROM expert_snapshots
        WHERE expert_id = ${expertId} AND revision = ${revision}
      `;

    const persistSnapshot = Effect.fn("ExpertSnapshotService.persistSnapshot")(function* (
      input: { expertId: string; revision: number },
      contentJson: string,
      contentHash: string,
    ) {
      const snapshotId = snapshotIdFor(input.expertId, input.revision, contentHash);
      const createdAt = DateTime.formatIso(yield* DateTime.now);

      const existing = yield* selectByRevision(input.expertId, input.revision);
      if (existing[0] !== undefined) {
        if (
          existing[0].content_hash !== contentHash ||
          existing[0].schema_version !== 2 ||
          existing[0].content_json !== contentJson
        ) {
          return yield* new LinxSnapshotConflictError({
            expertId: input.expertId,
            revision: input.revision,
          });
        }
        return yield* verifiedSnapshot(existing[0]);
      }

      const inserted = yield* sql`
        INSERT INTO expert_snapshots
          (snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at)
        SELECT ${snapshotId}, ${input.expertId}, ${input.revision}, 2,
               ${contentJson}, ${contentHash}, ${createdAt}
        ON CONFLICT DO NOTHING
        RETURNING snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at
      `.pipe(
        Effect.map((rows) => rows as unknown as ReadonlyArray<SnapshotRow>),
        Effect.orElseSucceed(() => [] as ReadonlyArray<SnapshotRow>),
      );
      if (inserted[0] !== undefined) return yield* verifiedSnapshot(inserted[0]);

      const raced = yield* selectByRevision(input.expertId, input.revision);
      const row = raced[0];
      if (row === undefined) {
        return yield* new LinxStorageError({
          operation: "write",
          entity: "expert_snapshots",
          category: "insert-failed",
        });
      }
      if (
        row.content_hash !== contentHash ||
        row.schema_version !== 2 ||
        row.content_json !== contentJson
      ) {
        return yield* new LinxSnapshotConflictError({
          expertId: input.expertId,
          revision: input.revision,
        });
      }
      return yield* verifiedSnapshot(row);
    });

    const createV2 = Effect.fn("ExpertSnapshotService.createV2")(function* (
      input: CreateExpertSnapshotV2Input,
    ) {
      const contentJson = yield* Effect.try({
        try: () => {
          if (
            !Number.isSafeInteger(input.revision) ||
            input.revision < 1 ||
            !input.expertId.isWellFormed()
          ) {
            throw new Error("Invalid Expert Snapshot identity.");
          }
          return v2Content(normalizeExpertV2Configuration(input.configuration), input.assemblyHash);
        },
        catch: () =>
          new LinxSkillInputError({
            location: "expert configuration",
            reason: "Invalid Expert v2 Snapshot identity, configuration, or assembly hash.",
          }),
      });
      const snapshot = yield* persistSnapshot(input, contentJson, v2Hash(contentJson));
      return snapshot;
    });

    const getById = Effect.fn("ExpertSnapshotService.getById")(function* (snapshotId: string) {
      const rows = yield* sql<SnapshotRow>`
        SELECT snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at
        FROM expert_snapshots
        WHERE snapshot_id = ${snapshotId}
      `;
      const row = rows[0];
      if (row === undefined) return null;
      return yield* verifiedSnapshot(row);
    });

    const getByRevision = Effect.fn("ExpertSnapshotService.getByRevision")(function* (
      expertId: string,
      revision: number,
    ) {
      const row = (yield* selectByRevision(expertId, revision))[0];
      if (row === undefined) return null;
      return yield* verifiedSnapshot(row);
    });

    const listLatest = Effect.fn("ExpertSnapshotService.listLatest")(function* () {
      const rows = yield* sql<SnapshotRow>`
        SELECT snapshot.snapshot_id, snapshot.expert_id, snapshot.revision,
               snapshot.schema_version, snapshot.content_json, snapshot.content_hash, snapshot.created_at,
               COALESCE(definition.title, snapshot.expert_id) AS title,
               definition.icon_json, definition.preferred_model_json
        FROM expert_snapshots AS snapshot
        INNER JOIN (
          SELECT expert_id AS expert, MAX(revision) AS latest
          FROM expert_snapshots
          GROUP BY expert_id
        ) ON snapshot.expert_id = expert AND snapshot.revision = latest
        LEFT JOIN expert_definitions AS definition ON definition.expert_id = snapshot.expert_id
        WHERE definition.archived_at IS NULL
          AND snapshot.schema_version = 2
            AND EXISTS (
              SELECT 1 FROM expert_revisions AS published
              WHERE published.expert_id = definition.expert_id
                AND published.revision = definition.current_revision
                AND published.snapshot_id = snapshot.snapshot_id
            )
        ORDER BY snapshot.expert_id
      `;
      const summaries: LinxExpertSummary[] = [];
      for (const row of rows) {
        const snapshot = yield* verifiedSnapshot(row);
        const { expertId, snapshotId, revision, contentHash, persona } = snapshot;
        summaries.push({
          expertId,
          title: snapshot.configuration.title,
          snapshotId,
          revision,
          contentHash,
          schemaVersion: 2,
          preferredModel: row.preferred_model_json === null || row.preferred_model_json === undefined
            ? null
            : (() => {
                const parsed = Schema.decodeUnknownOption(
                  Schema.fromJsonString(Schema.Struct({ instanceId: Schema.String, model: Schema.String })),
                )(row.preferred_model_json);
                return parsed._tag === "Some" ? parsed.value : null;
              })(),
          personaPreview: persona.slice(0, 160),
          icon: parseStoredIcon(row.icon_json ?? null),
        });
      }
      return summaries;
    });

    return ExpertSnapshotService.of({ createV2, getById, getByRevision, listLatest });
  }),
);
