import type {
  CommandId,
  EnvironmentId,
  ModelSelection,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  RunId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

/** Supplied by the server-side reservation owner after authorizing native submission. */
export interface SuiteV2DelegationPermit {
  /** After this point a failed call may still have a durable native receipt. */
  readonly onDispatchStart?: () => void;
  readonly commandId: CommandId;
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly parentWorktreePath: string | null;
  readonly childThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly workspaceStrategy: Extract<
    OrchestrationV2ThreadLaunchWorkspaceStrategy,
    { type: "root" | "worktree" | "existing_worktree" }
  >;
}

export const SuiteV2DelegationAuthority = Context.Reference<SuiteV2DelegationPermit | undefined>(
  "t3/linx/SuiteV2DelegationAuthority",
  { defaultValue: () => undefined },
);

export function matchesSuiteV2DelegationWorkspace(
  expected: SuiteV2DelegationPermit["workspaceStrategy"],
  actual: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
): boolean {
  if (actual?.type !== expected.type || actual.branch !== expected.branch) return false;
  if (expected.type === "root") return true;
  if (expected.type === "existing_worktree") {
    return actual.type === "existing_worktree" && actual.worktreePath === expected.worktreePath;
  }
  if (actual.type !== "worktree") return false;
  return (
    actual.baseRef === expected.baseRef &&
    actual.startFromOrigin === expected.startFromOrigin &&
    actual.repositories !== undefined &&
    actual.repositories.length === 0
  );
}

/** Free-form output stays in the child. The parent gets Suite-authorized handoff evidence. */
export function suiteV2TaskOutcome(status: string): string | null {
  switch (status) {
    case "completed":
      return "Suite task completed. Check the Suite handoff for delivery evidence.";
    case "failed":
      return "Suite task failed.";
    case "cancelled":
      return "Suite task was cancelled.";
    case "interrupted":
      return "Suite task was interrupted.";
    default:
      return null;
  }
}
