// @effect-diagnostics nodeBuiltinImport:off - verifies that an artifact symlink cannot escape its root.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { sha256Hex, SUITE_ARTIFACT_EVIDENCE_MAX_CALLS } from "./SuiteArtifactEvidence.ts";
import {
  deriveSuiteArtifactEvidence,
  type SuiteArtifactEvidenceAuditInput,
} from "./SuiteArtifactEvidenceAudit.ts";

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");
const providerTurnId = ProviderTurnId.make("turn-1");
const at = DateTime.makeUnsafe("2026-12-14T00:00:00.000Z");

const base = {
  id: TurnItemId.make("item-1"),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: ProviderThreadId.make("provider-thread-1"),
  providerTurnId,
  nativeItemRef: {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "call-1",
    strength: "strong" as const,
  },
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
};

const writeItem = (input: {
  readonly relativePath: string;
  readonly contents: string;
  readonly expectedSha256: string | null;
  readonly recordedSha256: string;
  readonly toolName?: string;
}): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> => ({
  ...base,
  type: "dynamic_tool",
  toolName: input.toolName ?? "t3-code.linx_write_worktree_file",
  input: {
    relativePath: input.relativePath,
    contents: input.contents,
    expectedSha256: input.expectedSha256,
  },
  output: {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          relativePath: input.relativePath,
          sha256: input.recordedSha256,
          byteLength: Buffer.byteLength(input.contents),
        }),
      },
    ],
  },
});

const commandItem = (
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
  ...base,
  type: "command_execution",
  input: "python scripts/sprint_plan.py generate",
  cwd: "/workspace",
  cwdSource: "native",
  output: '{"ok":true,"action":"generate"}',
  exitCode: 0,
  ...overrides,
});

const auditInput = (
  root: string,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  overrides: Partial<SuiteArtifactEvidenceAuditInput["expected"]> = {},
): SuiteArtifactEvidenceAuditInput => ({
  threadId,
  runId,
  worktreePath: root,
  workspaceRoot: null,
  turnItems,
  turns: [
    {
      turnId: "turn-1",
      driver: "codex",
      instanceId: "instance-1",
      model: "gpt-test",
      status: "completed",
    },
  ],
  expected: {
    driver: "codex",
    providerInstanceId: "instance-1",
    model: "gpt-test",
    ...overrides,
  },
  replay: false,
});

const sprintStatus = [
  "generated: 12-14-2026 20:00",
  "last_updated: 12-14-2026 20:00",
  "project: LinxWorkOS",
  "project_key: NOKEY",
  "tracking_system: file-system",
  "story_location: _bmad-output/implementation-artifacts",
  "development_status:",
  "  epic-1: in-progress",
  "  1-1-foundation: review",
  "  1-2-runtime: in-progress",
  "  epic-1-retrospective: optional",
].join("\n");

it.effect("re-reads and binds a server-owned Suite artifact to its native call", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const relativePath = "_bmad-output/implementation-artifacts/sprint-status.yaml";
    const target = path.join(root, relativePath);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, sprintStatus);
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [
        writeItem({
          relativePath,
          contents: sprintStatus,
          expectedSha256: null,
          recordedSha256: sha256Hex(sprintStatus),
        }),
      ]),
    );
    assert.equal(result.deliveryClassification, "commandResult");
    assert.lengthOf(result.calls, 1);
    assert.lengthOf(result.artifacts, 1);
    assert.equal(result.calls[0]?.binding, "verified");
    assert.equal(result.artifacts[0]?.verification, "verified");
    assert.deepEqual(result.artifacts[0]?.sprintStatus, {
      valid: true,
      projectName: "LinxWorkOS",
      projectKey: "NOKEY",
      storyKeys: ["1-1-foundation", "1-2-runtime"],
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects an artifact whose bytes changed after the recorded write", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const relativePath = "sprint-status.yaml";
    const target = path.join(root, relativePath);
    const recorded = sprintStatus;
    yield* fs.writeFileString(target, recorded);
    const item = writeItem({
      relativePath,
      contents: recorded,
      expectedSha256: null,
      recordedSha256: sha256Hex(recorded),
    });
    yield* fs.writeFileString(
      target,
      sprintStatus.replace("1-1-foundation: review", "1-1-foundation: done"),
    );
    const result = yield* deriveSuiteArtifactEvidence(auditInput(root, [item]));
    assert.equal(result.artifacts[0]?.verification, "mismatch");
    assert.include(result.artifacts[0]?.reasons ?? [], "target-reread-mismatch");
    assert.equal(result.deliveryClassification, "commandResult");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects an artifact symlink that resolves outside the authorized root", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-root-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-outside-" });
    const outsideTarget = path.join(outside, "sprint-status.yaml");
    yield* fs.writeFileString(outsideTarget, sprintStatus);
    NodeFS.symlinkSync(outsideTarget, path.join(root, "sprint-status.yaml"));
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [
        writeItem({
          relativePath: "sprint-status.yaml",
          contents: sprintStatus,
          expectedSha256: null,
          recordedSha256: sha256Hex(sprintStatus),
        }),
      ]),
    );
    assert.equal(result.artifacts[0]?.verification, "unavailable");
    assert.include(result.artifacts[0]?.reasons ?? [], "artifact-outside-root");
    assert.include(result.artifacts[0]?.reasons ?? [], "target-outside-root");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not treat an unchanged pre-existing artifact as produced by the run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const relativePath = "sprint-status.yaml";
    const digest = sha256Hex(sprintStatus);
    yield* fs.writeFileString(path.join(root, relativePath), sprintStatus);
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [
        writeItem({
          relativePath,
          contents: sprintStatus,
          expectedSha256: digest,
          recordedSha256: digest,
        }),
      ]),
    );
    assert.isFalse(result.artifacts[0]?.producedOrUpdated);
    assert.equal(result.artifacts[0]?.verification, "mismatch");
    assert.include(result.artifacts[0]?.reasons ?? [], "target-not-produced-by-call");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ignores model prose and lookalike tools that were not the Suite writer", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    yield* fs.writeFileString(path.join(root, "sprint-status.yaml"), sprintStatus);
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [
        writeItem({
          relativePath: "sprint-status.yaml",
          contents: sprintStatus,
          expectedSha256: null,
          recordedSha256: sha256Hex(sprintStatus),
          toolName: "mcp__other__linx_write_worktree_file",
        }),
      ]),
    );
    assert.lengthOf(result.calls, 0);
    assert.lengthOf(result.artifacts, 0);
    assert.equal(result.deliveryClassification, "not_verified");
    assert.include(result.reasons, "target-artifact-not-observed");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects a call whose run model does not match the frozen run identity", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [commandItem({ cwd: root })], { model: "other-model" }),
    );
    assert.equal(result.calls[0]?.binding, "rejected");
    assert.include(result.calls[0]?.reasons ?? [], "model-mismatch");
    assert.equal(result.deliveryClassification, "not_verified");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps policy-derived cwd as an ordinary command result", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [
        commandItem({
          cwd: root,
          cwdSource: "policy",
        }),
      ]),
    );
    assert.equal(result.calls[0]?.binding, "verified");
    assert.equal(result.calls[0]?.classification, "commandResult");
    assert.include(result.calls[0]?.reasons ?? [], "cwd-not-native");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not bind a command whose cwd cannot be resolved", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [commandItem({ cwd: path.join(root, "missing-cwd") })]),
    );
    assert.equal(result.calls[0]?.binding, "rejected");
    assert.include(result.calls[0]?.reasons ?? [], "cwd-missing");
    assert.equal(result.deliveryClassification, "not_verified");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not bind a relative command cwd", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const result = yield* deriveSuiteArtifactEvidence(
      auditInput(root, [commandItem({ cwd: "relative-cwd" })]),
    );
    assert.equal(result.calls[0]?.binding, "rejected");
    assert.include(result.calls[0]?.reasons ?? [], "cwd-missing");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("flags truncated native-call evidence", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-artifact-" });
    const items = Array.from({ length: SUITE_ARTIFACT_EVIDENCE_MAX_CALLS + 1 }, (_, index) =>
      commandItem({
        cwd: root,
        nativeItemRef: {
          ...base.nativeItemRef,
          nativeId: `call-${index}`,
        },
      }),
    );
    const result = yield* deriveSuiteArtifactEvidence(auditInput(root, items));
    assert.lengthOf(result.calls, SUITE_ARTIFACT_EVIDENCE_MAX_CALLS);
    assert.isTrue(result.truncated);
    assert.include(result.reasons, "native-call-evidence-truncated");
  }).pipe(Effect.provide(NodeServices.layer)),
);
