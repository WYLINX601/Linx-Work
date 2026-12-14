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
  inspectSprintStatusArtifact,
  sha256Hex,
  SUITE_ARTIFACT_EVIDENCE_MAX_STORY_KEYS,
  suiteWriteArtifactFromTurnItem,
  type SuiteArtifactEvidenceInput,
} from "./SuiteArtifactEvidence.ts";

const digest = (value: string) => sha256Hex(value);

const valid = (): SuiteArtifactEvidenceInput => {
  const after = digest("sprint-status.yaml\n");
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
      relativePath: "sprint-status.yaml",
      expectedBeforeSha256: null,
      recordedAfterSha256: after,
      observedAfterSha256: after,
      withinAuthorizedRoot: true,
      producedOrUpdated: true,
      sprintStatus: { projectKey: "john", storyKeys: ["1-1", "1-2"] },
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
        validationReasons: ["sprint-status-project-key-mismatch"],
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

it("parses and compares sprint-status project and story keys", () => {
  const document = [
    "valid: true",
    "project:",
    "  key: john",
    "stories:",
    "  - key: '1-1'",
    "  - key: '1-2'",
  ].join("\n");
  const matching = inspectSprintStatusArtifact(document, {
    projectKey: "john",
    storyKeys: ["1-2", "1-1"],
  });
  assert.deepEqual(matching.reasons, []);
  assert.deepEqual(matching.artifact, {
    valid: true,
    projectName: "john",
    projectKey: "john",
    storyKeys: ["1-1", "1-2"],
  });
  assert.deepEqual(
    inspectSprintStatusArtifact(document, {
      projectKey: "other",
      storyKeys: ["1-1"],
    }).reasons,
    ["sprint-status-project-key-mismatch", "sprint-status-story-keys-mismatch"],
  );
  assert.deepEqual(inspectSprintStatusArtifact("valid: false\n").reasons, [
    "sprint-status-invalid",
    "sprint-status-project-name-missing",
    "sprint-status-story-keys-missing",
  ]);
  const bmad = [
    "generated: 12-14-2026 20:00",
    "last_updated: 12-14-2026 20:00",
    "project: LinxWorkOS",
    "project_key: NOKEY",
    "development_status:",
    "  epic-1: in-progress",
    "  1-1-foundation: review",
    "  1-2-runtime: in-progress",
    "  epic-1-retrospective: optional",
  ].join("\n");
  assert.deepEqual(
    inspectSprintStatusArtifact(bmad, {
      projectName: "LinxWorkOS",
      projectKey: "NOKEY",
      storyKeys: ["1-1-foundation", "1-2-runtime"],
    }),
    {
      artifact: {
        valid: true,
        projectName: "LinxWorkOS",
        projectKey: "NOKEY",
        storyKeys: ["1-1-foundation", "1-2-runtime"],
      },
      reasons: [],
    },
  );
  const oversizedStoryList = [
    "valid: true",
    "project: LinxWorkOS",
    "development_status:",
    ...Array.from(
      { length: SUITE_ARTIFACT_EVIDENCE_MAX_STORY_KEYS + 1 },
      (_, index) => `  ${index}-1-story: todo`,
    ),
  ].join("\n");
  const oversized = inspectSprintStatusArtifact(oversizedStoryList);
  assert.lengthOf(oversized.artifact?.storyKeys ?? [], SUITE_ARTIFACT_EVIDENCE_MAX_STORY_KEYS);
  assert.include(oversized.reasons, "sprint-status-story-keys-too-many");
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
