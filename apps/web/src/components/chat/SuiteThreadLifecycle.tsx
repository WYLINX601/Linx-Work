import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type {
  EnvironmentId,
  LinxReplayRunResult,
  LinxSuiteContextState,
  LinxSuiteMergeContextToMainResult,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { randomUUID } from "../../lib/utils";
import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import { linxRunAudit, mergeLinxSuiteContextToMain, replayLinxRun } from "../../state/linx";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { useEnvironmentQuery } from "../../state/query";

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

function ReplayAction({
  environmentId,
  threadId,
  runId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  runId: RunId;
}) {
  const gt = useGT();
  const enabled = resolveSuiteSessionCapabilities(
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
  ).replay;
  const allowed = useAtomValue(replayLinxRun.permissionAtom(environmentId));
  const replay = useAtomCommand(replayLinxRun);
  const [clientRequestId] = useState(randomUUID);
  const [state, setState] = useState<"ready" | "pending" | LinxReplayRunResult>("ready");
  if (!enabled || !allowed) return null;
  if (typeof state !== "string") {
    return state.status === "started" ? (
      <Link
        className="underline"
        to="/$environmentId/$threadId"
        params={{ environmentId, threadId: state.replayThreadId }}
      >
        {gt("Open replay thread")}
      </Link>
    ) : (
      <p role="status">{gt("Replay is no longer available for this run.")}</p>
    );
  }
  const start = async () => {
    setState("pending");
    const result = await replay({ environmentId, input: { threadId, runId, clientRequestId } });
    setState(result._tag === "Success" ? result.value : "ready");
  };
  return (
    <Button size="sm" variant="outline" disabled={state === "pending"} onClick={() => void start()}>
      {state === "pending" ? gt("Starting replay…") : gt("Replay in a read-only thread")}
    </Button>
  );
}

export function SuiteRunAudit({
  environmentId,
  threadId,
  runIds,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  runIds: readonly RunId[];
}) {
  const gt = useGT();
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const runId = runIds.find((id) => id === selectedRunId) ?? runIds.at(-1) ?? null;
  const audit = useEnvironmentQuery(
    runId !== null ? linxRunAudit({ environmentId, input: { threadId, runId } }) : null,
  );
  const result = audit.data;
  return (
    <div className="space-y-2 px-2 py-1">
      {runIds.length > 1 ? (
        <label className="flex items-center gap-2 text-xs">
          {gt("Run")}
          <select
            className="min-w-0 flex-1 rounded-md border border-border bg-background p-1 font-mono"
            value={runId ?? ""}
            onChange={(event) => setSelectedRunId(event.currentTarget.value)}
          >
            {runIds.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {result !== null ? (
        <div className="space-y-1 rounded-md border border-border p-2 text-xs">
          <p>
            {result.conclusion === "integrity_failure"
              ? gt("Run identity could not be verified.")
              : result.conclusion === "partial"
                ? gt("Some evidence could be verified. Exact replay is unavailable.")
                : gt("The historical input can be reconstructed.")}
          </p>
          {result.conclusion === "reconstructible" &&
          result.threadId === threadId &&
          result.runId === runId ? (
            <ReplayAction
              key={JSON.stringify([environmentId, threadId, runId])}
              environmentId={environmentId}
              threadId={threadId}
              runId={runId}
            />
          ) : null}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-muted-foreground">
            <dt>{gt("Run")}</dt>
            <dd className="break-all font-mono">{result.runId}</dd>
            {result.replayOf ? (
              <>
                <dt>{gt("Source run")}</dt>
                <dd className="break-all font-mono">
                  <Link
                    className="underline"
                    to="/$environmentId/$threadId"
                    params={{ environmentId, threadId: result.replayOf.threadId }}
                  >
                    {result.replayOf.runId}
                  </Link>
                </dd>
              </>
            ) : null}
            <dt>{gt("Expert snapshot")}</dt>
            <dd className="break-all font-mono">{result.snapshotId}</dd>
            {result.suiteSnapshotId !== null ? (
              <>
                <dt>{gt("Suite snapshot")}</dt>
                <dd className="break-all font-mono">{result.suiteSnapshotId}</dd>
              </>
            ) : null}
            {result.memberKey !== null ? (
              <>
                <dt>{gt("Member key")}</dt>
                <dd className="break-all font-mono">{result.memberKey}</dd>
              </>
            ) : null}
            {result.assemblyHash !== null ? (
              <>
                <dt>{gt("Assembly hash")}</dt>
                <dd className="break-all font-mono">{result.assemblyHash}</dd>
              </>
            ) : null}
            {result.sandbox !== null ? (
              <>
                <dt>{gt("Execution policy")}</dt>
                <dd>{result.sandbox === "read-only" ? gt("Read-only") : gt("Workspace write")}</dd>
              </>
            ) : null}
            {result.providerInputEvidence !== undefined ? (
              <>
                <dt>{gt("Recorded model calls")}</dt>
                <dd>{result.providerInputEvidence.invocations}</dd>
              </>
            ) : null}
            {result.continuationOfRunId !== null ? (
              <>
                <dt>{gt("Continues run")}</dt>
                <dd className="break-all font-mono">{result.continuationOfRunId}</dd>
              </>
            ) : null}
            {result.providerVersion !== null ? (
              <>
                <dt>{gt("Provider version")}</dt>
                <dd>{result.providerVersion}</dd>
              </>
            ) : null}
            {result.turns.map((turn) => (
              <div key={turn.turnId} className="contents">
                <dt>{gt("Executed model")}</dt>
                <dd className="break-all">
                  {turn.driver ? turn.driver + " · " : ""}
                  {turn.model} · {turn.instanceId}
                </dd>
              </div>
            ))}
          </dl>
          {result.artifactEvidence !== undefined ? (
            <section className="space-y-1 border-t border-border pt-2">
              <p className="font-medium">
                {result.artifactEvidence.deliveryClassification === "frozenSkillDelivery"
                  ? gt("Verified frozen Skill delivery")
                  : result.artifactEvidence.deliveryClassification === "commandResult"
                    ? gt("Command result only")
                    : gt("Artifact delivery not verified")}
              </p>
              <p className="text-muted-foreground">
                {gt("{verified} of {total} native calls bound", {
                  verified: result.artifactEvidence.calls.filter(
                    ({ binding }) => binding === "verified",
                  ).length,
                  total: result.artifactEvidence.calls.length,
                })}
              </p>
              {result.artifactEvidence.artifacts.length > 0 ? (
                <ul className="space-y-1">
                  {result.artifactEvidence.artifacts.map((artifact) => (
                    <li key={artifact.nativeCallId}>
                      <code className="break-all">{artifact.relativePath}</code>
                      <span className="text-muted-foreground">
                        {" · "}
                        {artifact.verification === "verified"
                          ? gt("Verified")
                          : artifact.verification === "mismatch"
                            ? gt("Mismatch")
                            : artifact.verification === "rejected"
                              ? gt("Rejected")
                              : gt("Unavailable")}
                      </span>
                      <code className="block break-all text-muted-foreground">
                        {artifact.observedSha256 ?? artifact.recordedSha256}
                      </code>
                    </li>
                  ))}
                </ul>
              ) : null}
              {result.artifactEvidence.reasons.length > 0 ? (
                <p className="break-words text-muted-foreground">
                  {result.artifactEvidence.reasons.join(", ")}
                </p>
              ) : null}
            </section>
          ) : null}
          {result.gaps.includes("reference_evidence_unavailable") ? (
            <p className="text-muted-foreground" role="status">
              {gt("Some reference evidence is unavailable with the current access.")}
            </p>
          ) : null}
          {result.references.length > 0 ? (
            <ul>
              {result.references.map((reference) => (
                <li key={`${reference.refId}:${reference.version}`}>
                  {reference.refId} · {reference.version} ·{" "}
                  {reference.verification === "verified" ? gt("Verified") : gt("Unavailable")}
                  <code className="block break-all text-muted-foreground">{reference.sha256}</code>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : audit.error !== null ? (
        <p className="text-xs text-destructive" role="status">
          {audit.error}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground" role="status">
          {gt("Loading run audit.")}
        </p>
      )}
    </div>
  );
}
