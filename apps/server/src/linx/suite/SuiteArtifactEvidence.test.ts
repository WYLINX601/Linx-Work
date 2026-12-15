import {
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  evaluateSuiteArtifactEvidence,
  sha256Hex,
  suiteWriteArtifactFromTurnItem,
  type SuiteArtifactEvidenceInput,
} from "./SuiteArtifactEvidence.ts";

const digest = (value: string) => sha256Hex(value);

const valid = (): SuiteArtifactEvidenceInput => {
  const after = digest("deliverable.md\n");
  return {
    call: {
      kind: "command",
      threadId: "thread-1",
      runId: "run-1",
      providerTurnId: "turn-1",
      nativeCallId: "call-1",
      nativeRefStrength: "strong",
      nativeRefDriver: "codex",
      driver: "codex",
      providerInstanceId: "codex-instance",
      model: "gpt-test",
      cwd: "/project/worktree",
      cwdSource: "native",
      commandSha256: digest("python scripts/john.py"),
      terminalStatus: "completed",
      exitCode: 0,
    },
    expected: {
      threadId: "thread-1",
      runId: "run-1",
      providerTurnId: "turn-1",
      driver: "codex",
      providerInstanceId: "codex-instance",
      model: "gpt-test",
      authorizedRoot: "/project/worktree",
    },
    replay: false,
    projection: {
      immutableReadProof: true,
      assemblyHashMatches: true,
      scriptPath: "scripts/john.py",
      scriptSha256Matches: true,
      argumentsSha256Matches: true,
    },
    artifact: {
      relativePath: "deliverable.md",
      expectedBeforeSha256: null,
      recordedAfterSha256: after,
      observedAfterSha256: after,
      withinAuthorizedRoot: true,
      producedOrUpdated: true,
      validationReasons: [],
    },
  };
};

it("admits frozen delivery only when identity, immutable projection and re-read artifact all bind", () => {
  assert.equal(evaluateSuiteArtifactEvidence(valid()).classification, "frozenSkillDelivery");
});

it("rejects a call whose run, turn, driver, model, cwd or native ID does not bind", () => {
  const cases = [
    { ...valid(), call: { ...valid().call, runId: "other-run" } },
    { ...valid(), call: { ...valid().call, providerTurnId: "other-turn" } },
    { ...valid(), call: { ...valid().call, driver: "claudeAgent" } },
    { ...valid(), call: { ...valid().call, model: "other-model" } },
    { ...valid(), call: { ...valid().call, cwd: "/outside" } },
    { ...valid(), call: { ...valid().call, nativeCallId: null } },
    { ...valid(), call: { ...valid().call, nativeRefStrength: "weak" as const } },
    { ...valid(), call: { ...valid().call, nativeRefDriver: "claudeAgent" } },
  ];
  for (const input of cases) {
    assert.equal(evaluateSuiteArtifactEvidence(input).classification, "not_verified");
  }
});

it("reports a verified command result when frozen-delivery proof is unavailable", () => {
  const cases: ReadonlyArray<SuiteArtifactEvidenceInput> = [
    { ...valid(), projection: null },
    {
      ...valid(),
      projection: { ...valid().projection!, immutableReadProof: false },
    },
    {
      ...valid(),
      projection: { ...valid().projection!, scriptSha256Matches: false },
    },
    { ...valid(), artifact: null },
    {
      ...valid(),
      artifact: {
        ...valid().artifact!,
        observedAfterSha256: digest("changed"),
      },
    },
    {
      ...valid(),
      artifact: { ...valid().artifact!, withinAuthorizedRoot: false },
    },
    {
      ...valid(),
      artifact: { ...valid().artifact!, producedOrUpdated: false },
    },
    { ...valid(), replay: true },
    { ...valid(), call: { ...valid().call, exitCode: 1 } },
    {
      ...valid(),
      artifact: {
        ...valid().artifact!,
        validationReasons: ["artifact-validation-failed"],
      },
    },
  ];
  for (const input of cases) {
    const decision = evaluateSuiteArtifactEvidence(input);
    assert.equal(decision.classification, "commandResult");
    assert.isTrue(decision.commandResultVerified);
  }
  assert.equal(
    evaluateSuiteArtifactEvidence({
      ...valid(),
      call: { ...valid().call, exitCode: null },
    }).classification,
    "not_verified",
  );
});

it("extracts only a strong completed Suite artifact write result", () => {
  const at = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");
  const item = {
    type: "dynamic_tool",
    id: TurnItemId.make("item-1"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: ProviderThreadId.make("provider-thread-1"),
    providerTurnId: ProviderTurnId.make("turn-1"),
    nativeItemRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: "call-1",
      strength: "strong",
    },
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    toolName: "linx_write_worktree_file",
    input: {
      relativePath: "sprint-status.yaml",
      contents: "valid: true\n",
      expectedSha256: null,
    },
    output: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            relativePath: "sprint-status.yaml",
            sha256: digest("valid: true\n"),
            byteLength: 12,
          }),
        },
      ],
    },
  } satisfies Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
  assert.deepEqual(suiteWriteArtifactFromTurnItem(item), {
    relativePath: "sprint-status.yaml",
    expectedBeforeSha256: null,
    recordedAfterSha256: digest("valid: true\n"),
    producedOrUpdated: true,
  });
  assert.deepEqual(
    suiteWriteArtifactFromTurnItem({
      ...item,
      toolName: "t3-code.linx_write_worktree_file",
    }),
    {
      relativePath: "sprint-status.yaml",
      expectedBeforeSha256: null,
      recordedAfterSha256: digest("valid: true\n"),
      producedOrUpdated: true,
    },
  );
  assert.equal(
    suiteWriteArtifactFromTurnItem({
      ...item,
      nativeItemRef: { ...item.nativeItemRef, strength: "weak" },
    }),
    null,
  );
  assert.equal(suiteWriteArtifactFromTurnItem({ ...item, status: "running" }), null);
});
