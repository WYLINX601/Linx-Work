import type {
  LinxRunArtifactEvidence,
  LinxRunNativeCallEvidence,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import {
  evaluateSuiteArtifactEvidence,
  inspectSprintStatusArtifact,
  isSafeArtifactRelativePath,
  sha256Hex,
  suiteWriteArtifactFromTurnItem,
  SUITE_ARTIFACT_EVIDENCE_MAX_CALLS,
} from "./SuiteArtifactEvidence.ts";

const encodeEvidenceInput = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const MAX_ARTIFACT_BYTES = 256 * 1024;

export interface SuiteArtifactEvidenceTurn {
  readonly turnId: string;
  readonly driver?: string;
  readonly instanceId: string;
  readonly model: string;
  readonly status: string;
}

export interface SuiteArtifactEvidenceAuditInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly worktreePath: string | null;
  readonly workspaceRoot: string | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly turns: ReadonlyArray<SuiteArtifactEvidenceTurn>;
  readonly expected: {
    readonly driver: string | null;
    readonly providerInstanceId: string | null;
    readonly model: string | null;
  };
  readonly replay: boolean;
}

export interface SuiteArtifactEvidenceAudit {
  readonly deliveryClassification: "not_verified" | "commandResult" | "frozenSkillDelivery";
  readonly calls: ReadonlyArray<LinxRunNativeCallEvidence>;
  readonly artifacts: ReadonlyArray<LinxRunArtifactEvidence>;
  readonly reasons: ReadonlyArray<string>;
  readonly truncated: boolean;
}

export const deriveSuiteArtifactEvidence = Effect.fn("SuiteArtifactEvidence.derive")(function* (
  input: SuiteArtifactEvidenceAuditInput,
): Effect.fn.Return<SuiteArtifactEvidenceAudit, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = input.worktreePath ?? input.workspaceRoot;
  const authorizedRoot =
    root === null ? null : Option.getOrNull(yield* fs.realPath(root).pipe(Effect.option));
  const turnById = new Map(input.turns.map((turn) => [turn.turnId, turn] as const));
  const calls: Array<LinxRunNativeCallEvidence> = [];
  const artifacts: Array<LinxRunArtifactEvidence> = [];
  let truncated = false;

  for (const item of input.turnItems) {
    if (item.runId !== input.runId) continue;
    if (item.type !== "command_execution" && item.type !== "dynamic_tool") continue;
    const writeArtifact =
      item.type === "dynamic_tool" ? suiteWriteArtifactFromTurnItem(item) : null;
    if (item.type === "dynamic_tool" && writeArtifact === null) continue;
    if (calls.length >= SUITE_ARTIFACT_EVIDENCE_MAX_CALLS) {
      truncated = true;
      break;
    }

    const turn = item.providerTurnId === null ? undefined : turnById.get(item.providerTurnId);
    const nativeCallId = item.nativeItemRef?.nativeId ?? null;
    if (writeArtifact !== null && nativeCallId === null) continue;
    const reportedCwd = item.type === "command_execution" ? (item.cwd ?? null) : authorizedRoot;
    const cwd =
      reportedCwd === null || !path.isAbsolute(reportedCwd)
        ? null
        : Option.getOrNull(yield* fs.realPath(reportedCwd).pipe(Effect.option));
    const cwdSource =
      item.type === "command_execution"
        ? (item.cwdSource ?? (item.cwd === undefined ? null : "policy"))
        : authorizedRoot === null
          ? null
          : "verified-root";
    const commandSha256 =
      item.type === "command_execution"
        ? sha256Hex(item.input)
        : sha256Hex(encodeEvidenceInput(item.input));

    let artifactProof = null;
    let artifactRecord: LinxRunArtifactEvidence | null = null;
    if (writeArtifact !== null) {
      let observedSha256: string | null = null;
      let withinAuthorizedRoot = false;
      const reasons: string[] = [];
      let sprintStatus:
        | {
            readonly valid: boolean;
            readonly projectName: string | null;
            readonly projectKey: string | null;
            readonly storyKeys: ReadonlyArray<string>;
          }
        | undefined;

      if (authorizedRoot === null) {
        reasons.push("artifact-root-unavailable");
      } else if (!isSafeArtifactRelativePath(writeArtifact.relativePath)) {
        reasons.push("artifact-path-invalid");
      } else {
        const target = path.resolve(authorizedRoot, writeArtifact.relativePath);
        const resolved = yield* fs.realPath(target).pipe(Effect.option);
        if (Option.isNone(resolved)) {
          reasons.push("artifact-file-missing");
        } else {
          withinAuthorizedRoot = isWithinRoot(path, resolved.value, authorizedRoot);
          if (!withinAuthorizedRoot) {
            reasons.push("artifact-outside-root");
          } else {
            const stat = yield* fs.stat(resolved.value).pipe(Effect.option);
            if (
              Option.isNone(stat) ||
              stat.value.type !== "File" ||
              Number(stat.value.size) > MAX_ARTIFACT_BYTES
            ) {
              reasons.push("artifact-file-unreadable");
            } else {
              const bytes = yield* fs.readFile(resolved.value).pipe(Effect.option);
              if (Option.isNone(bytes)) {
                reasons.push("artifact-file-unreadable");
              } else {
                observedSha256 = sha256Hex(bytes.value);
                if (path.basename(writeArtifact.relativePath) === "sprint-status.yaml") {
                  const inspected = inspectSprintStatusArtifact(bytes.value);
                  sprintStatus = inspected.artifact ?? undefined;
                  reasons.push(...inspected.reasons);
                }
              }
            }
          }
        }
      }

      const verification =
        reasons.length > 0
          ? withinAuthorizedRoot
            ? observedSha256 === writeArtifact.recordedAfterSha256
              ? ("rejected" as const)
              : ("mismatch" as const)
            : ("unavailable" as const)
          : observedSha256 === writeArtifact.recordedAfterSha256 &&
              withinAuthorizedRoot &&
              writeArtifact.producedOrUpdated
            ? ("verified" as const)
            : observedSha256 === null
              ? ("unavailable" as const)
              : ("mismatch" as const);
      artifactProof = {
        relativePath: writeArtifact.relativePath,
        expectedBeforeSha256: writeArtifact.expectedBeforeSha256,
        recordedAfterSha256: writeArtifact.recordedAfterSha256,
        observedAfterSha256: observedSha256,
        withinAuthorizedRoot,
        producedOrUpdated: writeArtifact.producedOrUpdated,
        validationReasons: reasons,
      };
      artifactRecord = {
        nativeCallId: nativeCallId!,
        relativePath: writeArtifact.relativePath,
        expectedSha256: writeArtifact.expectedBeforeSha256,
        recordedSha256: writeArtifact.recordedAfterSha256,
        observedSha256,
        producedOrUpdated: writeArtifact.producedOrUpdated,
        verification,
        classification: "not_verified",
        ...(sprintStatus === undefined ? {} : { sprintStatus }),
        reasons,
      };
    }

    const decision = evaluateSuiteArtifactEvidence({
      call: {
        kind: item.type === "command_execution" ? "command" : "tool",
        threadId: item.threadId,
        runId: input.runId,
        providerTurnId: item.providerTurnId,
        nativeCallId,
        nativeRefStrength: item.nativeItemRef?.strength ?? "none",
        nativeRefDriver: item.nativeItemRef?.driver ?? null,
        driver: turn?.driver ?? null,
        providerInstanceId: turn?.instanceId ?? null,
        model: turn?.model ?? null,
        cwd,
        cwdSource,
        commandSha256,
        terminalStatus: item.status,
        exitCode: item.type === "command_execution" ? (item.exitCode ?? null) : null,
      },
      expected: {
        threadId: input.threadId,
        runId: input.runId,
        providerTurnId: item.providerTurnId ?? "",
        driver: input.expected.driver,
        providerInstanceId: input.expected.providerInstanceId,
        model: input.expected.model,
        authorizedRoot,
      },
      replay: input.replay,
      // Turn items do not prove which immutable object the interpreter opened. Until a driver
      // reports that proof for this call, a successful command remains a command result.
      projection: null,
      artifact: artifactProof,
    });
    calls.push({
      nativeCallId,
      providerTurnId: item.providerTurnId,
      kind: item.type === "command_execution" ? "command" : "tool",
      driver: turn?.driver ?? null,
      model: turn?.model ?? null,
      cwd,
      commandSha256,
      exitCode: item.type === "command_execution" ? (item.exitCode ?? null) : null,
      binding: decision.bindingVerified ? "verified" : "rejected",
      classification: decision.classification,
      reasons: decision.reasons,
    });
    if (artifactRecord !== null) {
      artifacts.push({
        ...artifactRecord,
        classification: decision.classification,
        reasons: [...new Set([...artifactRecord.reasons, ...decision.reasons])],
      });
    }
  }

  const deliveryClassification = calls.some(
    ({ classification }) => classification === "frozenSkillDelivery",
  )
    ? ("frozenSkillDelivery" as const)
    : calls.some(({ classification }) => classification === "commandResult")
      ? ("commandResult" as const)
      : ("not_verified" as const);
  const reasons: string[] = [];
  if (
    input.expected.driver === null ||
    input.expected.providerInstanceId === null ||
    input.expected.model === null
  ) {
    reasons.push("run-identity-unavailable");
  }
  if (deliveryClassification !== "frozenSkillDelivery") {
    reasons.push("frozen-delivery-not-proven");
  }
  if (truncated) reasons.push("native-call-evidence-truncated");
  if (artifacts.length === 0) reasons.push("target-artifact-not-observed");
  if (artifacts.some(({ verification }) => verification !== "verified")) {
    reasons.push("artifact-verification-incomplete");
  }
  return {
    deliveryClassification,
    calls,
    artifacts,
    reasons,
    truncated,
  };
});
