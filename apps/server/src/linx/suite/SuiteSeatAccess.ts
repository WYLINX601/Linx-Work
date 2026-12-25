import type { LinxSuiteV2Configuration, LinxSuiteContextScope } from "@t3tools/contracts";

type Policy = Pick<LinxSuiteV2Configuration["policy"], "sandbox" | "workspaceIsolation">;

export const seatAccess = (
  policy: Policy,
  seat: { readonly sandbox?: Policy["sandbox"]; readonly runtimeMode?: string },
  scope: LinxSuiteContextScope["kind"],
  canWrite: boolean | undefined,
) => {
  const sandbox = policy.sandbox ?? "read-only";
  const workspaceIsolation = policy.workspaceIsolation ?? "shared";
  const writable = sandbox === "workspace-write";
  if (
    workspaceIsolation !== (writable ? "worktree" : "shared") ||
    (!writable && seat.sandbox === "workspace-write") ||
    seat.runtimeMode === "auto" ||
    seat.runtimeMode === "full-access"
  )
    return null;
  // Project worktree preferences never grant a writable root in Scratch.
  if (scope === "scratch")
    return seat.runtimeMode === "auto-accept-edits" ? null : "managed-scratch";
  if ((seat.sandbox ?? sandbox) === "workspace-write") return canWrite ? "worktree" : null;
  if (seat.runtimeMode === "auto-accept-edits") return null;
  return "root";
};
