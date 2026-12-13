import { LinxSuiteProjectRegistry, ProjectId, WS_METHODS } from "@t3tools/contracts";
import { hasTopLevelMarkdownHtml } from "@t3tools/shared/markdownPipeline";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { outgoingSuiteReference, validSuiteProjectRegistry } from "./SuiteProjectRegistry.ts";

const startMarker = "<!-- linx-suite-project-index:begin -->";
const endMarker = "<!-- linx-suite-project-index:end -->";
const pointer =
  "Suite publications are available through the authenticated project index " +
  "(`" +
  WS_METHODS.linxSuitesGetProjectIndex +
  "`).";

// The Markdown file is shared independently of Suite ACLs. Keep publication data in the live RPC.
export function renderSuiteProjectIndex(contents: string): string | null {
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const block = [startMarker, pointer, endMarker].join(newline);
  const start = contents.indexOf(startMarker);
  const end = contents.indexOf(endMarker);
  if (start === -1 && end === -1) {
    const separator =
      contents.length === 0 || contents.endsWith(newline + newline)
        ? ""
        : contents.endsWith(newline)
          ? newline
          : newline + newline;
    const result = contents + separator + block + newline;
    return hasTopLevelMarkdownHtml(result, contents.length + separator.length, startMarker)
      ? result
      : null;
  }

  const afterEnd = end + endMarker.length;
  if (
    start < 0 ||
    end < start ||
    contents.indexOf(startMarker, start + startMarker.length) !== -1 ||
    contents.indexOf(endMarker, afterEnd) !== -1 ||
    (start > 0 && contents[start - 1] !== "\n") ||
    (afterEnd < contents.length &&
      !contents.startsWith("\n", afterEnd) &&
      !contents.startsWith("\r\n", afterEnd))
  ) {
    return null;
  }
  const existing = contents.slice(start, afterEnd).split(/\r?\n/);
  return existing.length === 3 &&
    existing[1] === pointer &&
    hasTopLevelMarkdownHtml(contents, start, startMarker)
    ? contents
    : null;
}

interface RefreshRow {
  readonly environment_id: string;
  readonly project_id: string;
  readonly desired_revision: number;
  readonly workspace_root: string;
  readonly registry_revision: number;
  readonly configuration_json: string;
}

const decodeRegistry = Schema.decodeUnknownOption(Schema.fromJsonString(LinxSuiteProjectRegistry), {
  onExcessProperty: "error",
});

export class SuiteProjectIndexRefresh extends Context.Service<
  SuiteProjectIndexRefresh,
  {
    readonly enqueue: (
      environmentId: string,
      projectId: ProjectId,
    ) => Effect.Effect<void, SqlError>;
    readonly refreshProject: (environmentId: string, projectId: ProjectId) => Effect.Effect<void>;
    readonly reconcile: () => Effect.Effect<void, SqlError>;
  }
>()("t3/linx/suite/SuiteProjectIndexRefresh") {}

export const layer = Layer.effect(
  SuiteProjectIndexRefresh,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const projects = yield* ProjectStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const workspace = yield* WorkspaceFileSystem;

    const enqueue = Effect.fn("SuiteProjectIndexRefresh.enqueue")(function* (
      environmentId: string,
      projectId: ProjectId,
    ) {
      // This statement runs on the publication transaction's connection.
      yield* sql`
        INSERT INTO suite_project_index_refreshes (environment_id, project_id, desired_revision)
        VALUES (${environmentId}, ${projectId}, 1)
        ON CONFLICT (environment_id, project_id)
        DO UPDATE SET desired_revision = suite_project_index_refreshes.desired_revision + 1
      `;
    });

    const selectRefreshes = (target?: {
      readonly environmentId: string;
      readonly projectId: ProjectId;
    }) => sql<RefreshRow>`
      SELECT refresh.environment_id, refresh.project_id, refresh.desired_revision,
             registry.workspace_root, registry.revision AS registry_revision,
             registry.configuration_json
      FROM suite_project_index_refreshes AS refresh
      JOIN suite_project_registry AS registry USING (environment_id, project_id)
      WHERE ${
        target === undefined
          ? sql`(
              refresh.desired_revision > refresh.applied_revision
              OR refresh.applied_root IS NOT registry.workspace_root
              OR refresh.applied_path IS NOT CASE WHEN json_valid(registry.configuration_json)
                THEN json_extract(registry.configuration_json, '$.projectIndex')
              END
            )`
          : sql`refresh.environment_id = ${target.environmentId} AND refresh.project_id = ${target.projectId}`
      }
      ORDER BY refresh.environment_id, refresh.project_id
    `;

    const refresh = Effect.fn("SuiteProjectIndexRefresh.refresh")(function* (row: RefreshRow) {
      const projectId = ProjectId.make(row.project_id);
      const registry = decodeRegistry(row.configuration_json);
      if (Option.isNone(registry) || !validSuiteProjectRegistry(registry.value)) return;
      const relativePath = registry.value.projectIndex;
      if (
        !/\.(md|markdown)$/i.test(relativePath) ||
        outgoingSuiteReference(registry.value, relativePath) !== undefined
      )
        return;
      const project = yield* projects.get(projectId);
      if (
        Option.isNone(project) ||
        project.value.archivedAt !== null ||
        project.value.deletedAt !== null ||
        (yield* fs.realPath(project.value.workspaceRoot)) !== row.workspace_root
      )
        return;
      const cwd = row.workspace_root;
      const file = yield* workspace.readFile({
        cwd,
        relativePath,
        canonicalOnly: true,
        allowMissing: true,
      });
      const expectedSha256 = file.sha256;
      if (file.exists === false || file.truncated || expectedSha256 === undefined) return;
      const contents = renderSuiteProjectIndex(file.contents);
      if (contents === null) return;

      // Registry edits use this same database. Keep the authorization check, CAS and
      // acknowledgement together so an index retarget cannot race an in-flight write.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [current] = yield* sql`
            SELECT 1 FROM suite_project_registry AS registry
            JOIN suite_project_index_refreshes AS refresh USING (environment_id, project_id)
            WHERE registry.environment_id = ${row.environment_id} AND registry.project_id = ${row.project_id}
              AND registry.workspace_root = ${cwd} AND registry.revision = ${row.registry_revision}
              AND refresh.desired_revision = ${row.desired_revision}
          `;
          if (current === undefined) return;
          if (contents !== file.contents) {
            yield* workspace.writeFile({
              cwd,
              relativePath,
              canonicalOnly: true,
              expectedSha256,
              contents,
            });
          }
          yield* sql`
            UPDATE suite_project_index_refreshes
            SET applied_revision = ${row.desired_revision}, applied_root = ${cwd}, applied_path = ${relativePath}
            WHERE environment_id = ${row.environment_id} AND project_id = ${row.project_id}
          `;
        }),
      );
    });

    // Failed writes (including CAS conflicts) leave the durable refresh pending.
    const refreshPending = (rows: ReadonlyArray<RefreshRow>) =>
      Effect.forEach(rows, (row) => refresh(row).pipe(Effect.ignore), { discard: true });

    return SuiteProjectIndexRefresh.of({
      enqueue,
      refreshProject: Effect.fn("SuiteProjectIndexRefresh.refreshProject")(
        (environmentId, projectId) =>
          selectRefreshes({ environmentId, projectId }).pipe(
            Effect.flatMap(refreshPending),
            Effect.ignore,
          ),
      ),
      reconcile: Effect.fn("SuiteProjectIndexRefresh.reconcile")(() =>
        selectRefreshes().pipe(Effect.flatMap(refreshPending)),
      ),
    });
  }),
);
