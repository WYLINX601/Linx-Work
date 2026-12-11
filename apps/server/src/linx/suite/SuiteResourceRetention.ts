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
  { readonly sweep: () => Effect.Effect<void, SqlError | LinxStorageError> }
>()("t3/linx/suite/SuiteResourceRetention") {}

export const layer = Layer.effect(
  SuiteResourceRetention,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const resources = yield* LinxResourceStore;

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

    return SuiteResourceRetention.of({ sweep });
  }),
);
