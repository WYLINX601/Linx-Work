import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SqlError } from "effect/sql/SqlError";

import type { LinxStorageError } from "../persistence/Errors.ts";
import { LinxResourceStore } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";

const retentionDelayMillis = Duration.toMillis(Duration.hours(1));

export class SuiteResourceRetention extends Context.Service<
  SuiteResourceRetention,
  {
    readonly sweep: () => Effect.Effect<void, SqlError | LinxStorageError>;
    /**
     * Assembly hashes that Skill/Lock GC must treat as live roots. Historical gate/draft
     * tables stay out of this set but remain protected by their own read-only references.
     */
    readonly retentionRoots: () => Effect.Effect<ReadonlySet<string>, SqlError>;
  }
>()("t3/linx/suite/SuiteResourceRetention") {}

export const layer = Layer.effect(
  SuiteResourceRetention,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const resources = yield* LinxResourceStore;

    const retentionRoots = Effect.fn("SuiteResourceRetention.retentionRoots")(function* () {
      const rows = yield* sql<{ assembly_hash: string | null }>`
        SELECT assembly_hash FROM expert_revisions WHERE assembly_hash IS NOT NULL
        UNION SELECT assembly_hash FROM run_skill_assemblies
        UNION SELECT assembly_hash FROM suite_v2_workflow_assemblies
        UNION SELECT workflow_assembly_hash AS assembly_hash FROM thread_expert_bindings
          WHERE workflow_assembly_hash IS NOT NULL
        UNION SELECT workflow_assembly_hash AS assembly_hash FROM suite_v2_run_receipts
          WHERE workflow_assembly_hash IS NOT NULL
        UNION SELECT json_extract(value, '$.assemblyHash') AS assembly_hash
          FROM suite_snapshots, json_each(suite_snapshots.content_json, '$.resolvedWorkflows')
          WHERE json_valid(suite_snapshots.content_json)
            AND json_extract(value, '$.assemblyHash') IS NOT NULL
      `;
      return new Set(
        rows.flatMap(({ assembly_hash }) => (assembly_hash === null ? [] : [assembly_hash])),
      );
    });

    const sweep = Effect.fn("SuiteResourceRetention.sweep")(function* () {
      const candidates = new Set(yield* resources.listSuiteResources());

      // Publishing these resource kinds takes the same SQLite writer lock until references commit.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const references = yield* sql<{ resource_path: string }>`
            SELECT resource_path FROM suite_context_references WHERE resource_path IS NOT NULL
            UNION SELECT resource_path FROM suite_v2_reference_reads
            UNION SELECT resource_path FROM suite_v2_delegated_refs
            UNION SELECT resource_path FROM suite_drafts
            UNION SELECT resource_path FROM suite_artifact_versions
            UNION SELECT json_extract(file.value, '$.resourcePath') AS resource_path
              FROM skill_package_revisions AS revision,
                   json_each(revision.manifest_json, '$.files') AS file
              WHERE json_extract(file.value, '$.resourcePath') LIKE 'suite-manual/%'
          `;
          for (const { resource_path } of references) candidates.delete(resource_path);

          const now = yield* DateTime.now;
          const nowMillis = DateTime.toEpochMillis(now);
          const marks = yield* sql<{ resource_path: string; seen_at: string }>`
            SELECT resource_path, seen_at FROM suite_resource_gc_marks
          `;
          for (const mark of marks) {
            const orphan = candidates.delete(mark.resource_path);
            if (orphan) {
              const seen = Date.parse(mark.seen_at);
              if (Number.isFinite(seen) && nowMillis - seen < retentionDelayMillis) continue;
              if (Number.isFinite(seen)) {
                yield* resources.removeSuiteResource(mark.resource_path, seen);
              }
            }
            yield* sql`DELETE FROM suite_resource_gc_marks WHERE resource_path = ${mark.resource_path}`;
          }

          const seen = DateTime.formatIso(now);
          for (const candidate of candidates) {
            yield* sql`
              INSERT INTO suite_resource_gc_marks (resource_path, seen_at) VALUES (${candidate}, ${seen})
            `;
          }
        }),
      );
    });

    return SuiteResourceRetention.of({ sweep, retentionRoots });
  }),
);
