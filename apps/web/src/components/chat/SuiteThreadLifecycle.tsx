import type { EnvironmentId, LinxSuiteContextState, RunId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { linxRunAudit } from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";

export function SuiteThreadLifecycle({ state }: { state: LinxSuiteContextState | null }) {
  const gt = useGT();
  if (state === null || state.status === "open") return null;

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
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-muted-foreground">
            <dt>{gt("Run")}</dt>
            <dd className="break-all font-mono">{result.runId}</dd>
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
                  {turn.model} · {turn.instanceId}
                </dd>
              </div>
            ))}
          </dl>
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
