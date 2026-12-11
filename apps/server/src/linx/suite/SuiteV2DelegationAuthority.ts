import type {
  CommandId,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

/** Supplied by the server-side reservation owner after authorizing native submission. */
export interface SuiteV2DelegationPermit {
  readonly commandId: CommandId;
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly childThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly modelSelection: ModelSelection;
}

export const SuiteV2DelegationAuthority = Context.Reference<SuiteV2DelegationPermit | undefined>(
  "t3/linx/SuiteV2DelegationAuthority",
  { defaultValue: () => undefined },
);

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
