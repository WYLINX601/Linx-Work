import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  RunId,
  type LinxRunAudit as LinxRunAuditResult,
  type LinxReplayRunResult,
  type LinxSuiteContextState,
  type LinxSuiteMergeContextToMainResult,
  type ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleXIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { useId, useRef, useState, type ReactNode, type RefObject } from "react";

import { cn, randomUUID } from "../../lib/utils";
import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import { linxRunAudit, mergeLinxSuiteContextToMain, replayLinxRun } from "../../state/linx";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { useEnvironmentQuery } from "../../state/query";
import {
  canReplayRunAudit,
  resolveRunAuditViewState,
  resolveRunId,
  runOptionLabel,
  type RunAuditSummaryState,
  type RunAuditViewState,
} from "./SuiteRunAudit.logic";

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
        onClick={(event) => event.stopPropagation()}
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
    <Button
      size="sm"
      variant="outline"
      disabled={state === "pending"}
      onClick={(event) => {
        event.stopPropagation();
        void start();
      }}
    >
      {state === "pending" ? gt("Starting replay…") : gt("Replay in a read-only thread")}
    </Button>
  );
}

type RunAuditDetailsState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string; readonly retry: () => void }
  | { readonly kind: "loaded"; readonly audit: LinxRunAuditResult };

function RunAuditStatusIcon({ state }: { state: RunAuditSummaryState }) {
  switch (state) {
    case "reconstructible":
      return <CircleCheckIcon aria-hidden className="size-3.5 shrink-0 text-success-foreground" />;
    case "partial":
      return <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />;
    case "integrity_failure":
      return <CircleXIcon aria-hidden className="size-3.5 shrink-0 text-destructive-foreground" />;
    case "error":
      return (
        <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-destructive-foreground" />
      );
    case "loading":
      return <LoaderCircleIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
  }
}

function RunAuditSummary({
  buttonRef,
  state,
  detailsOpen,
  detailsId,
  onToggle,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  state: RunAuditSummaryState;
  detailsOpen: boolean;
  detailsId: string;
  onToggle: () => void;
}) {
  const gt = useGT();
  const label =
    state === "loading"
      ? gt("Loading run record…")
      : state === "error"
        ? gt("Run record unavailable")
        : state === "partial"
          ? gt("Some evidence verified")
          : state === "integrity_failure"
            ? gt("Run identity unverified")
            : gt("Historical input is reconstructible");
  const Chevron = detailsOpen ? ChevronDownIcon : ChevronRightIcon;
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-expanded={detailsOpen}
      aria-controls={detailsId}
      onClick={onToggle}
      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left text-xs transition-colors hover:bg-black/[0.035] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 dark:hover:bg-white/[0.08]"
    >
      <RunAuditStatusIcon state={state} />
      <span aria-live="polite" className="min-w-0 truncate text-foreground/90">
        {label}
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-0.5 text-muted-foreground">
        {detailsOpen ? gt("Hide details") : gt("View details")}
        <Chevron aria-hidden className="size-3.5 shrink-0" />
      </span>
    </button>
  );
}

function AuditField({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all">{children}</dd>
    </>
  );
}

function RunAuditOverview({
  audit,
  environmentId,
  replay,
}: {
  readonly audit: LinxRunAuditResult;
  readonly environmentId: EnvironmentId;
  readonly replay: ReactNode;
}) {
  const gt = useGT();
  return (
    <section className="space-y-1.5">
      <h4 className="text-2xs font-medium text-muted-foreground">{gt("Run overview")}</h4>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
        <AuditField label={gt("Run")}>
          <span className="font-mono">{audit.runId}</span>
        </AuditField>
        {audit.replayOf ? (
          <AuditField label={gt("Source run")}>
            <Link
              className="break-all font-mono underline"
              to="/$environmentId/$threadId"
              params={{ environmentId, threadId: audit.replayOf.threadId }}
              onClick={(event) => event.stopPropagation()}
            >
              {audit.replayOf.runId}
            </Link>
          </AuditField>
        ) : null}
        {audit.sandbox !== null ? (
          <AuditField label={gt("Execution policy")}>
            {audit.sandbox === "read-only" ? gt("Read-only") : gt("Workspace write")}
          </AuditField>
        ) : null}
        {audit.continuationOfRunId !== null ? (
          <AuditField label={gt("Continues run")}>
            <span className="font-mono">{audit.continuationOfRunId}</span>
          </AuditField>
        ) : null}
      </dl>
      {replay}
    </section>
  );
}

function RunAuditEvidence({ audit }: { readonly audit: LinxRunAuditResult }) {
  const gt = useGT();
  return (
    <section className="space-y-1.5 border-t border-border pt-2">
      <h4 className="text-2xs font-medium text-muted-foreground">{gt("Evidence and model")}</h4>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
        <AuditField label={gt("Expert snapshot")}>
          <span className="font-mono">{audit.snapshotId}</span>
        </AuditField>
        {audit.suiteSnapshotId !== null ? (
          <AuditField label={gt("Suite snapshot")}>
            <span className="font-mono">{audit.suiteSnapshotId}</span>
          </AuditField>
        ) : null}
        {audit.memberKey !== null ? (
          <AuditField label={gt("Member key")}>
            <span className="font-mono">{audit.memberKey}</span>
          </AuditField>
        ) : null}
        {audit.assemblyHash !== null ? (
          <AuditField label={gt("Assembly hash")}>
            <span className="font-mono">{audit.assemblyHash}</span>
          </AuditField>
        ) : null}
        {audit.providerVersion !== null ? (
          <AuditField label={gt("Provider version")}>{audit.providerVersion}</AuditField>
        ) : null}
        {audit.providerInputEvidence !== undefined ? (
          <AuditField label={gt("Recorded model calls")}>
            {audit.providerInputEvidence.invocations}
          </AuditField>
        ) : null}
        {audit.turns.map((turn) => (
          <AuditField key={turn.turnId} label={gt("Executed model")}>
            {turn.driver ? `${turn.driver} · ` : ""}
            {turn.model} · {turn.instanceId}
          </AuditField>
        ))}
      </dl>
    </section>
  );
}

function describeAuditGap(gap: string, gt: ReturnType<typeof useGT>): string {
  switch (gap) {
    case "actual_model_mismatch":
      return gt("Recorded model does not match the executed model.");
    case "run_receipt_missing":
      return gt("Run receipt is missing.");
    case "frozen_identity_unverified":
      return gt("Frozen Expert or Suite identity could not be verified.");
    case "provider_input_receipt_conflict":
      return gt("Provider input receipts conflict.");
    case "native_branch_unavailable":
      return gt("Native execution branch evidence is missing.");
    case "provider_input_receipts_gap":
      return gt("Provider input receipts are incomplete.");
    case "actual_provider_turn_unverified":
      return gt("Executed provider turns could not be verified.");
    case "provider_version_unavailable":
      return gt("Provider version is unavailable.");
    case "native_message_missing":
      return gt("Native completion message is missing.");
    case "reference_evidence_unavailable":
      return gt("Some reference evidence is unavailable with the current access.");
    case "ordered_provider_input_unavailable":
      return gt("Ordered provider input cannot be reconstructed.");
    case "frozen_skill_delivery_unproven":
      return gt("Frozen Skill delivery could not be proven.");
    default:
      return gap;
  }
}

function RunAuditArtifacts({ audit }: { readonly audit: LinxRunAuditResult }) {
  const gt = useGT();
  const evidence = audit.artifactEvidence;
  return (
    <section className="space-y-2 border-t border-border pt-2">
      <h4 className="text-2xs font-medium text-muted-foreground">
        {gt("Artifacts and references")}
      </h4>
      {evidence !== undefined ? (
        <div className="space-y-1">
          <p className="font-medium">
            {evidence.deliveryClassification === "frozenSkillDelivery"
              ? gt("Verified frozen Skill delivery")
              : evidence.deliveryClassification === "commandResult"
                ? gt("Command result only")
                : gt("Artifact delivery not verified")}
          </p>
          <p className="text-muted-foreground">
            {gt("{verified} of {total} native calls bound", {
              verified: evidence.calls.filter(({ binding }) => binding === "verified").length,
              total: evidence.calls.length,
            })}
          </p>
          {evidence.artifacts.length > 0 ? (
            <ul className="space-y-1">
              {evidence.artifacts.map((artifact) => (
                <li key={artifact.nativeCallId} className="min-w-0">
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
          {evidence.reasons.length > 0 ? (
            <p className="break-words text-muted-foreground">{evidence.reasons.join(", ")}</p>
          ) : null}
        </div>
      ) : null}
      {audit.gaps.length > 0 ? (
        <div className="space-y-1">
          <p className="text-muted-foreground">{gt("Missing evidence")}</p>
          <ul className="space-y-1 text-muted-foreground">
            {audit.gaps.map((gap) => (
              <li key={gap} className="break-words">
                {describeAuditGap(gap, gt)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {audit.references.length > 0 ? (
        <div className="space-y-1">
          <p className="text-muted-foreground">{gt("References")}</p>
          <ul className="space-y-1">
            {audit.references.map((reference) => (
              <li key={`${reference.refId}:${reference.version}`} className="min-w-0 break-all">
                <span className="break-all">{reference.refId}</span> · {reference.version} ·{" "}
                {reference.verification === "verified" ? gt("Verified") : gt("Unavailable")}
                <code className="block break-all text-muted-foreground">{reference.sha256}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function RunAuditDetails({
  id,
  open,
  state,
  environmentId,
  threadId,
  runId,
}: {
  readonly id: string;
  readonly open: boolean;
  readonly state: RunAuditDetailsState;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
}) {
  const gt = useGT();
  return (
    <div
      id={id}
      hidden={!open}
      className={cn(
        "max-h-[min(24rem,50dvh)] overflow-x-hidden overflow-y-auto overscroll-contain",
        open && state.kind !== "loading" && "rounded-md border border-border",
      )}
    >
      {open && state.kind === "loaded" ? (
        <div className="space-y-3 p-2 text-xs">
          <RunAuditOverview
            audit={state.audit}
            environmentId={environmentId}
            replay={
              canReplayRunAudit(state.audit, threadId, runId) ? (
                <ReplayAction
                  key={JSON.stringify([environmentId, threadId, runId])}
                  environmentId={environmentId}
                  threadId={threadId}
                  runId={state.audit.runId}
                />
              ) : null
            }
          />
          <RunAuditEvidence audit={state.audit} />
          <RunAuditArtifacts audit={state.audit} />
        </div>
      ) : null}
      {open && state.kind === "error" ? (
        <div className="space-y-2 p-2 text-xs">
          <p className="break-words text-destructive">{state.message}</p>
          <Button
            size="xs"
            variant="outline"
            onClick={(event) => {
              event.stopPropagation();
              state.retry();
            }}
          >
            {gt("Retry")}
          </Button>
        </div>
      ) : null}
    </div>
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
  const [selectedRunId, setSelectedRunId] = useState<RunId | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const summaryRef = useRef<HTMLButtonElement>(null);
  const runId = resolveRunId(selectedRunId, runIds);
  const audit = useEnvironmentQuery(
    runId !== null ? linxRunAudit({ environmentId, input: { threadId, runId } }) : null,
  );
  const resolved: RunAuditViewState = resolveRunAuditViewState(audit.data, audit.error);
  const state: RunAuditDetailsState =
    resolved.kind === "error" ? { ...resolved, retry: audit.refresh } : resolved;
  const summaryState: RunAuditSummaryState =
    resolved.kind === "loaded" ? resolved.audit.conclusion : resolved.kind;
  return (
    <div
      className="space-y-2 px-2 py-1"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !detailsOpen) return;
        event.stopPropagation();
        setDetailsOpen(false);
        summaryRef.current?.focus();
      }}
    >
      <div className="flex min-w-0 items-center gap-2">
        <RunAuditSummary
          buttonRef={summaryRef}
          state={summaryState}
          detailsOpen={detailsOpen}
          detailsId={detailsId}
          onToggle={() => setDetailsOpen((open) => !open)}
        />
        {runIds.length > 1 ? (
          <label className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <span>{gt("Run")}</span>
            <select
              className="h-6 min-w-10 rounded-md border border-border bg-background px-1 font-mono text-xs"
              value={runId ?? ""}
              onChange={(event) => setSelectedRunId(RunId.make(event.currentTarget.value))}
            >
              {runIds.map((id, index) => (
                <option key={id} value={id}>
                  {runOptionLabel(index)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <RunAuditDetails
        id={detailsId}
        open={detailsOpen}
        state={state}
        environmentId={environmentId}
        threadId={threadId}
        runId={runId}
      />
    </div>
  );
}
