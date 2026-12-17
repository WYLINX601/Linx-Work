import { RunId, ThreadId, type LinxRunAudit } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canReplayRunAudit,
  resolveRunAuditViewState,
  resolveRunId,
  runOptionLabel,
} from "./SuiteRunAudit.logic";

const threadId = ThreadId.make("suite-thread");
const runId = RunId.make("suite-run");

function audit(overrides: Partial<LinxRunAudit> = {}): LinxRunAudit {
  return {
    threadId,
    runId,
    runStatus: "succeeded",
    conclusion: "reconstructible",
    snapshotId: "frozen-expert",
    assemblyHash: null,
    suiteContextId: null,
    suiteSnapshotId: null,
    memberKey: null,
    sandbox: null,
    providerVersion: null,
    modelSelection: null,
    continuationOfRunId: null,
    turns: [],
    items: [],
    references: [],
    gaps: [],
    ...overrides,
  };
}

describe("SuiteRunAudit logic", () => {
  it("keeps a selected run when it is still listed, otherwise selects the latest", () => {
    const earlier = RunId.make("earlier-run");
    const latest = RunId.make("latest-run");
    expect(resolveRunId(earlier, [earlier, latest])).toBe(earlier);
    expect(resolveRunId(latest, [earlier])).toBe(earlier);
    expect(resolveRunId(null, [earlier, latest])).toBe(latest);
    expect(resolveRunId(earlier, [])).toBeNull();
  });

  it("derives view state from data before error before loading", () => {
    expect(resolveRunAuditViewState(audit({ conclusion: "partial" }), "stale error")).toEqual({
      kind: "loaded",
      audit: audit({ conclusion: "partial" }),
    });
    expect(resolveRunAuditViewState(null, "offline")).toEqual({
      kind: "error",
      message: "offline",
    });
    expect(resolveRunAuditViewState(null, null)).toEqual({ kind: "loading" });
  });

  it("allows replay only for reconstructible matching thread and run", () => {
    expect(canReplayRunAudit(audit(), threadId, runId)).toBe(true);
    expect(canReplayRunAudit(audit({ conclusion: "partial" }), threadId, runId)).toBe(false);
    expect(canReplayRunAudit(audit({ conclusion: "integrity_failure" }), threadId, runId)).toBe(
      false,
    );
    expect(canReplayRunAudit(audit(), ThreadId.make("other-thread"), runId)).toBe(false);
    expect(canReplayRunAudit(audit(), threadId, RunId.make("other-run"))).toBe(false);
    expect(canReplayRunAudit(audit(), threadId, null)).toBe(false);
  });

  it("numbers run options compactly", () => {
    expect(runOptionLabel(0)).toBe("#1");
    expect(runOptionLabel(2)).toBe("#3");
  });
});
