import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Called inside the slot claim transaction. Released generations retain the original choice.
export const hasWorkflowConflict = (
  sql: SqlClient.SqlClient,
  contextId: string,
  coordinatorKey: string,
  workflowId: string | null,
) =>
  sql`SELECT 1 FROM suite_frontstage_slots
  WHERE suite_context_id = ${contextId} AND member_key = ${coordinatorKey}
    AND workflow_id IS NOT ${workflowId} LIMIT 1`.pipe(Effect.map((rows) => rows.length !== 0));
