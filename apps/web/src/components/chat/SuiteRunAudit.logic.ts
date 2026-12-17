import type { LinxRunAudit, RunId, ThreadId } from "@t3tools/contracts";

export type RunAuditSummaryState = "loading" | "error" | LinxRunAudit["conclusion"];

export type RunAuditViewState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "loaded"; readonly audit: LinxRunAudit };

export function resolveRunId(selectedRunId: RunId | null, runIds: readonly RunId[]): RunId | null {
  return runIds.find((id) => id === selectedRunId) ?? runIds.at(-1) ?? null;
}

export function resolveRunAuditViewState(
  data: LinxRunAudit | null,
  error: string | null,
): RunAuditViewState {
  if (data !== null) return { kind: "loaded", audit: data };
  return error !== null ? { kind: "error", message: error } : { kind: "loading" };
}

export function canReplayRunAudit(
  audit: LinxRunAudit,
  threadId: ThreadId,
  runId: RunId | null,
): boolean {
  return (
    audit.conclusion === "reconstructible" &&
    audit.threadId === threadId &&
    runId !== null &&
    audit.runId === runId
  );
}

export function runOptionLabel(index: number): string {
  return `#${index + 1}`;
}
