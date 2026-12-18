import { useAtomValue } from "@effect/atom-react";
import {
  type LinxSuiteContextState,
  type LinxSuiteMergeContextToMainResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { mergeLinxSuiteContextToMain } from "../../state/linx";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

function MergeContextToMainAction({
  environmentId,
  state,
}: {
  environmentId: EnvironmentId;
  state: LinxSuiteContextState;
}) {
  const gt = useGT();
  const allowed = useAtomValue(mergeLinxSuiteContextToMain.permissionAtom(environmentId));
  const merge = useAtomCommand(mergeLinxSuiteContextToMain);
  const [mergeState, setMergeState] = useState<
    "idle" | "pending" | { readonly error: string } | LinxSuiteMergeContextToMainResult
  >("idle");
  if (!allowed) return null;
  const leaseBusy = state.writeLeaseThreadId != null;
  const start = async () => {
    setMergeState("pending");
    const result = await merge({
      environmentId,
      input: { suiteContextId: state.suiteContextId, strategy: "squash" },
    });
    if (result._tag === "Success") {
      setMergeState(result.value);
      return;
    }
    const cause = result.cause as { readonly message?: unknown } | undefined;
    setMergeState({
      error:
        typeof cause?.message === "string"
          ? cause.message
          : gt("Failed to merge Suite changes to main."),
    });
  };
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        disabled={mergeState === "pending" || leaseBusy}
        onClick={() => void start()}
      >
        {mergeState === "pending" ? gt("Merging…") : gt("Merge to main")}
      </Button>
      {typeof mergeState === "string" ? null : "error" in mergeState ? (
        <span className="text-destructive">{mergeState.error}</span>
      ) : mergeState.status === "merged" ? (
        <span>
          {gt("Merged into {branch} ({sha})", {
            branch: mergeState.targetBranch ?? "main",
            sha: (mergeState.commitSha ?? "").slice(0, 8),
          })}
        </span>
      ) : mergeState.status === "noop" ? (
        <span>
          {gt("Already up to date with {branch}", { branch: mergeState.targetBranch ?? "main" })}
        </span>
      ) : mergeState.status === "dirty-main" ? (
        <span>{gt("Main workspace has uncommitted changes; commit or stash them first")}</span>
      ) : (
        <span className="text-destructive">
          {gt("Merge conflict in: {files}", {
            files: mergeState.conflictingFiles.join(", "),
          })}
        </span>
      )}
    </>
  );
}

export function SuiteThreadLifecycle({
  environmentId,
  worktreePath,
  readOnly,
  state,
  replay,
}: {
  environmentId?: EnvironmentId | undefined;
  worktreePath: string | null;
  readOnly: boolean;
  state: LinxSuiteContextState | null;
  replay: boolean;
}) {
  const gt = useGT();
  if (replay)
    return (
      <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">
        {gt("Historical replay · Read-only")}
      </p>
    );
  if (state === null) return null;
  if (state.status !== "open") {
    return (
      <p className="px-3 pb-2 text-xs text-muted-foreground" role="status">
        {state.status === "draining"
          ? gt("Closing workspace. {runs} runs and {tasks} delegated tasks remain.", {
              runs: state.pendingRuns,
              tasks: state.pendingDelegations,
            })
          : gt("This Suite workspace is closed. Thread history is read-only.")}
      </p>
    );
  }
  const mode =
    readOnly || !worktreePath
      ? gt("Read-only")
      : worktreePath === state.contextWorktreePath
        ? gt("Shared serial worktree")
        : gt("Isolated parallel worktree");
  const pendingParallel = state.pendingParallelMerges ?? 0;

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs text-muted-foreground"
    >
      <span>{mode}</span>
      {state.contextBranch ? (
        <code className="truncate font-mono text-foreground">{state.contextBranch}</code>
      ) : null}
      {state.contextHeadSha ? (
        <code className="font-mono">{state.contextHeadSha.slice(0, 8)}</code>
      ) : null}
      {state.writeLeaseThreadId != null ? <span>{gt("Write lock active")}</span> : null}
      {pendingParallel > 0 ? (
        <span>{gt("{count} parallel branches pending merge", { count: pendingParallel })}</span>
      ) : null}
      {state.mainWorkspaceDirty ? (
        <span>{gt("Created from clean HEAD: main workspace had uncommitted changes")}</span>
      ) : null}
      {environmentId !== undefined && state.contextBranch != null ? (
        <MergeContextToMainAction environmentId={environmentId} state={state} />
      ) : null}
    </div>
  );
}
