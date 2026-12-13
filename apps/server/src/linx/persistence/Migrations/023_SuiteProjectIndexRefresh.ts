import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_project_index_refreshes (
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      desired_revision INTEGER NOT NULL CHECK (desired_revision >= 1),
      applied_revision INTEGER NOT NULL DEFAULT 0 CHECK (applied_revision BETWEEN 0 AND desired_revision),
      applied_root TEXT,
      applied_path TEXT,
      PRIMARY KEY (environment_id, project_id)
    )
  `;
  yield* sql`
    INSERT INTO suite_project_index_refreshes (environment_id, project_id, desired_revision)
    SELECT context.environment_id, context.project_id, COUNT(*)
    FROM suite_artifact_versions AS version
    JOIN suite_contexts AS context ON context.suite_context_id = version.suite_context_id
    GROUP BY context.environment_id, context.project_id
  `;
});
