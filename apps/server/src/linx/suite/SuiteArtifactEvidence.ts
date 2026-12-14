// @effect-diagnostics nodeBuiltinImport:off - Evidence digests must match the bytes written by host tools.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { parse as parseYaml } from "yaml";

import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

export const SUITE_ARTIFACT_EVIDENCE_MAX_CALLS = 64;
export const SUITE_ARTIFACT_EVIDENCE_MAX_STORY_KEYS = 256;

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SAFE_RELATIVE_PATH =
  /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)(?!.*\/$)(?!.*\\)[^:\x00-\x1f]+$/u;

export const sha256Hex = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const isSha256Hex = (value: unknown): value is string =>
  typeof value === "string" && SHA256_HEX.test(value);

export const isSafeArtifactRelativePath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 4096 &&
  SAFE_RELATIVE_PATH.test(value) &&
  !value.startsWith("~/") &&
  !/[\u2028\u2029]/u.test(value);

export interface SprintStatusArtifact {
  readonly valid: boolean;
  readonly projectName: string | null;
  readonly projectKey: string | null;
  readonly storyKeys: ReadonlyArray<string>;
}

export interface SprintStatusExpectation {
  readonly projectName?: string;
  readonly projectKey?: string;
  readonly storyKeys: ReadonlyArray<string>;
}

export interface SprintStatusInspection {
  readonly artifact: SprintStatusArtifact | null;
  readonly reasons: ReadonlyArray<string>;
}

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const recordValue = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const projectRecord = (root: Record<string, unknown>): Record<string, unknown> | null =>
  recordValue(root.project);

const projectNameFrom = (root: Record<string, unknown>): string | null => {
  const project = projectRecord(root);
  return (
    nonEmptyString(root.project) ??
    nonEmptyString(project?.name) ??
    nonEmptyString(project?.key) ??
    nonEmptyString(project?.id)
  );
};

const projectKeyFrom = (root: Record<string, unknown>): string | null => {
  const project = projectRecord(root);
  return (
    nonEmptyString(root.projectKey) ??
    nonEmptyString(root.project_key) ??
    nonEmptyString(project?.key) ??
    nonEmptyString(project?.id)
  );
};

const STORY_STATUS_KEY = /^\d+-\d+[a-z]?(?:-|$)/u;

const storyKeysFrom = (root: Record<string, unknown>): ReadonlyArray<string> => {
  const value = root.stories ?? root.storyKeys ?? root.story_keys;
  if (Array.isArray(value)) {
    return [
      ...new Set(
        value.flatMap((entry) => {
          const direct = nonEmptyString(entry);
          if (direct !== null) return [direct];
          const record = recordValue(entry);
          const key =
            nonEmptyString(record?.key) ??
            nonEmptyString(record?.id) ??
            nonEmptyString(record?.storyKey);
          return key === null ? [] : [key];
        }),
      ),
    ].sort();
  }
  const records = recordValue(value);
  if (records !== null) return Object.keys(records).sort();
  const developmentStatus = recordValue(root.development_status);
  return developmentStatus === null
    ? []
    : Object.keys(developmentStatus)
        .filter((key) => STORY_STATUS_KEY.test(key))
        .sort();
};

/**
 * Parses the John hand-off result. This does not decide whether the keys match the requested
 * project; callers must pass the expected keys to obtain that check.
 */
export function inspectSprintStatusArtifact(
  bytes: string | Uint8Array,
  expected?: SprintStatusExpectation,
): SprintStatusInspection {
  let parsed: unknown;
  try {
    parsed = parseYaml(
      typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      { logLevel: "silent" },
    );
  } catch {
    return { artifact: null, reasons: ["sprint-status-unparseable"] };
  }
  const root = recordValue(parsed);
  if (root === null) {
    return { artifact: null, reasons: ["sprint-status-not-an-object"] };
  }
  const projectName = projectNameFrom(root);
  const projectKey = projectKeyFrom(root);
  const allStoryKeys = storyKeysFrom(root);
  const storyKeys = allStoryKeys.slice(0, SUITE_ARTIFACT_EVIDENCE_MAX_STORY_KEYS);
  const developmentStatus = recordValue(root.development_status);
  const hasStatusEntries =
    developmentStatus !== null ? Object.keys(developmentStatus).length > 0 : storyKeys.length > 0;
  const structurallyValid = projectName !== null && storyKeys.length > 0 && hasStatusEntries;
  const declaredValid = typeof root.valid === "boolean" ? root.valid : structurallyValid;
  const artifact = {
    valid: declaredValid && structurallyValid,
    projectName,
    projectKey,
    storyKeys,
  } satisfies SprintStatusArtifact;
  const reasons: string[] = [];
  if (!artifact.valid) reasons.push("sprint-status-invalid");
  if (artifact.projectName === null) reasons.push("sprint-status-project-name-missing");
  if (artifact.storyKeys.length === 0) reasons.push("sprint-status-story-keys-missing");
  if (allStoryKeys.length > SUITE_ARTIFACT_EVIDENCE_MAX_STORY_KEYS) {
    reasons.push("sprint-status-story-keys-too-many");
  }
  if (expected !== undefined) {
    if (expected.projectName !== undefined && artifact.projectName !== expected.projectName) {
      reasons.push("sprint-status-project-name-mismatch");
    }
    if (expected.projectKey !== undefined && artifact.projectKey !== expected.projectKey) {
      reasons.push("sprint-status-project-key-mismatch");
    }
    const actual = [...new Set(artifact.storyKeys)].sort();
    const wanted = [...new Set(expected.storyKeys)].sort();
    if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
      reasons.push("sprint-status-story-keys-mismatch");
    }
  }
  return { artifact, reasons };
}

export interface SuiteObservedNativeCall {
  readonly kind: "command" | "tool";
  readonly threadId: string;
  readonly runId: string;
  readonly providerTurnId: string | null;
  readonly nativeCallId: string | null;
  readonly nativeRefStrength: "strong" | "weak" | "none";
  readonly nativeRefDriver: string | null;
  readonly driver: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly cwd: string | null;
  readonly cwdSource: "native" | "policy" | "verified-root" | null;
  readonly commandSha256: string | null;
  readonly terminalStatus:
    | "idle"
    | "pending"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  readonly exitCode: number | null;
}

export interface SuiteExpectedNativeBinding {
  readonly threadId: string;
  readonly runId: string;
  readonly providerTurnId: string;
  readonly driver: string | null;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly authorizedRoot: string | null;
}

export interface SuiteFrozenProjectionProof {
  readonly immutableReadProof: boolean;
  readonly assemblyHashMatches: boolean;
  readonly scriptPath: string;
  readonly scriptSha256Matches: boolean;
  readonly argumentsSha256Matches: boolean;
}

export interface SuiteArtifactProof {
  readonly relativePath: string;
  readonly expectedBeforeSha256: string | null;
  readonly recordedAfterSha256: string | null;
  readonly observedAfterSha256: string | null;
  readonly withinAuthorizedRoot: boolean;
  readonly producedOrUpdated: boolean;
  readonly sprintStatus?: SprintStatusExpectation | undefined;
  readonly validationReasons?: ReadonlyArray<string> | undefined;
}

export interface SuiteArtifactEvidenceInput {
  readonly call: SuiteObservedNativeCall;
  readonly expected: SuiteExpectedNativeBinding;
  readonly replay: boolean;
  readonly projection: SuiteFrozenProjectionProof | null;
  readonly artifact: SuiteArtifactProof | null;
}

export type SuiteArtifactEvidenceClassification =
  | "not_verified"
  | "commandResult"
  | "frozenSkillDelivery";

export interface SuiteArtifactEvidenceDecision {
  readonly classification: SuiteArtifactEvidenceClassification;
  readonly bindingVerified: boolean;
  readonly commandResultVerified: boolean;
  readonly projectionVerified: boolean;
  readonly artifactVerified: boolean;
  readonly reasons: ReadonlyArray<string>;
}

const pathWithinRoot = (candidate: string, root: string) => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

const callBindingReasons = (
  call: SuiteObservedNativeCall,
  expected: SuiteExpectedNativeBinding,
): ReadonlyArray<string> => {
  const reasons: string[] = [];
  if (call.nativeCallId === null || call.nativeCallId.length === 0) {
    reasons.push("native-call-id-missing");
  }
  if (call.nativeRefStrength !== "strong") reasons.push("native-call-id-not-strong");
  if (call.nativeRefDriver === null) reasons.push("native-ref-driver-missing");
  if (call.providerTurnId === null) reasons.push("provider-turn-id-missing");
  if (call.threadId !== expected.threadId) reasons.push("thread-mismatch");
  if (call.runId !== expected.runId) reasons.push("run-mismatch");
  if (call.providerTurnId !== null && call.providerTurnId !== expected.providerTurnId) {
    reasons.push("provider-turn-mismatch");
  }
  if (expected.driver === null) reasons.push("expected-driver-unavailable");
  if (call.driver === null) reasons.push("driver-missing");
  else if (expected.driver !== null && call.driver !== expected.driver) {
    reasons.push("driver-mismatch");
  }
  if (
    call.nativeRefDriver !== null &&
    expected.driver !== null &&
    call.nativeRefDriver !== expected.driver
  ) {
    reasons.push("native-ref-driver-mismatch");
  }
  if (expected.providerInstanceId === null) {
    reasons.push("expected-provider-instance-unavailable");
  }
  if (call.providerInstanceId === null) reasons.push("provider-instance-missing");
  else if (
    expected.providerInstanceId !== null &&
    call.providerInstanceId !== expected.providerInstanceId
  ) {
    reasons.push("provider-instance-mismatch");
  }
  if (expected.model === null) reasons.push("expected-model-unavailable");
  if (call.model === null) reasons.push("model-missing");
  else if (expected.model !== null && call.model !== expected.model) {
    reasons.push("model-mismatch");
  }
  if (call.cwd === null) reasons.push("cwd-missing");
  else if (expected.authorizedRoot === null || !pathWithinRoot(call.cwd, expected.authorizedRoot)) {
    reasons.push(expected.authorizedRoot === null ? "authorized-root-missing" : "cwd-outside-root");
  }
  if (!isSha256Hex(call.commandSha256)) reasons.push("command-digest-missing");
  return reasons;
};

const terminalCallReasons = (call: SuiteObservedNativeCall): ReadonlyArray<string> => {
  const reasons: string[] = [];
  if (call.terminalStatus !== "completed" && call.terminalStatus !== "failed") {
    reasons.push("call-terminal-state-unavailable");
  }
  if (call.kind === "command" && (!Number.isSafeInteger(call.exitCode) || call.exitCode === null)) {
    reasons.push("exit-code-missing");
  }
  return reasons;
};

/**
 * A command result is reportable when its identity and terminal state are bound to one native
 * call. Frozen delivery is a stricter claim: success, immutable projection and a re-read
 * artifact must all be proven for that same call.
 */
export function evaluateSuiteArtifactEvidence(
  input: SuiteArtifactEvidenceInput,
): SuiteArtifactEvidenceDecision {
  const bindingReasons = callBindingReasons(input.call, input.expected);
  const terminalReasons = terminalCallReasons(input.call);
  const bindingVerified = bindingReasons.length === 0 && terminalReasons.length === 0;
  if (!bindingVerified) {
    return {
      classification: "not_verified",
      bindingVerified: false,
      commandResultVerified: false,
      projectionVerified: false,
      artifactVerified: false,
      reasons: [...bindingReasons, ...terminalReasons],
    };
  }

  const deliveryReasons: string[] = [];
  if (input.replay) deliveryReasons.push("replay-cannot-deliver");
  if (input.call.kind !== "command") deliveryReasons.push("tool-result-is-not-a-skill-script");
  if (input.call.terminalStatus !== "completed") deliveryReasons.push("call-not-successful");
  if (input.call.exitCode !== 0) deliveryReasons.push("exit-code-nonzero");
  if (input.call.cwdSource !== "native") deliveryReasons.push("cwd-not-native");

  const projection = input.projection;
  const projectionReasons: string[] = [];
  if (projection === null) {
    projectionReasons.push("projection-proof-missing");
  } else {
    if (!projection.immutableReadProof) projectionReasons.push("projection-not-immutable");
    if (!projection.assemblyHashMatches) projectionReasons.push("assembly-hash-mismatch");
    if (!isSafeArtifactRelativePath(projection.scriptPath)) {
      projectionReasons.push("interpreter-path-invalid");
    }
    if (!projection.scriptSha256Matches) projectionReasons.push("interpreter-digest-mismatch");
    if (!projection.argumentsSha256Matches) projectionReasons.push("argument-digest-mismatch");
  }

  const artifact = input.artifact;
  const artifactReasons: string[] = [];
  if (artifact === null) {
    artifactReasons.push("target-artifact-missing");
  } else {
    if (!isSafeArtifactRelativePath(artifact.relativePath)) {
      artifactReasons.push("target-path-invalid");
    }
    if (!artifact.withinAuthorizedRoot) artifactReasons.push("target-outside-root");
    if (!artifact.producedOrUpdated) artifactReasons.push("target-not-produced-by-call");
    if (!isSha256Hex(artifact.recordedAfterSha256)) {
      artifactReasons.push("target-recorded-digest-missing");
    }
    if (
      !isSha256Hex(artifact.observedAfterSha256) ||
      artifact.observedAfterSha256 !== artifact.recordedAfterSha256
    ) {
      artifactReasons.push("target-reread-mismatch");
    }
    if (
      artifact.expectedBeforeSha256 !== null &&
      artifact.expectedBeforeSha256 === artifact.observedAfterSha256
    ) {
      artifactReasons.push("target-unchanged");
    }
    artifactReasons.push(...(artifact.validationReasons ?? []));
  }

  const projectionVerified = projectionReasons.length === 0;
  const artifactVerified = artifactReasons.length === 0;
  deliveryReasons.push(...projectionReasons, ...artifactReasons);
  const classification =
    deliveryReasons.length === 0 ? "frozenSkillDelivery" : ("commandResult" as const);
  return {
    classification,
    bindingVerified: true,
    commandResultVerified: true,
    projectionVerified,
    artifactVerified,
    reasons: [...new Set(deliveryReasons)],
  };
}

export interface SuiteWriteArtifactObservation {
  readonly relativePath: string;
  readonly expectedBeforeSha256: string | null;
  readonly recordedAfterSha256: string;
  readonly producedOrUpdated: boolean;
}

const recordFrom = (value: unknown): Record<string, unknown> | null => {
  if (recordValue(value) !== null) return recordValue(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      const record = recordValue(entry);
      const text = nonEmptyString(record?.text);
      if (text === null) continue;
      try {
        const parsed = recordValue(JSON.parse(text));
        if (parsed !== null) return parsed;
      } catch {
        // Not every content block is JSON; keep looking.
      }
    }
  }
  return null;
};

const SUITE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "linx_write_worktree_file",
  "mcp__t3-code__linx_write_worktree_file",
  "mcp__t3_code__linx_write_worktree_file",
  "server.linx_write_worktree_file",
  "server__linx_write_worktree_file",
  "t3-code__linx_write_worktree_file",
  "t3_code__linx_write_worktree_file",
  "t3-code.linx_write_worktree_file",
  "t3_code.linx_write_worktree_file",
]);

const artifactResultFrom = (value: unknown, depth = 0): Record<string, unknown> | null => {
  if (depth > 4) return null;
  const record = recordValue(value);
  if (
    record !== null &&
    isSafeArtifactRelativePath(record.relativePath) &&
    isSha256Hex(record.sha256)
  ) {
    return record;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = artifactResultFrom(entry, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (record === null) return null;
  for (const key of ["content", "structuredContent", "output"]) {
    const found = artifactResultFrom(record[key], depth + 1);
    if (found !== null) return found;
  }
  const text = nonEmptyString(record.text);
  if (text !== null) {
    try {
      return artifactResultFrom(JSON.parse(text), depth + 1);
    } catch {
      return null;
    }
  }
  return null;
};

/** Reads only the server-owned Suite artifact write result, never model prose. */
export function suiteWriteArtifactFromTurnItem(
  item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
): SuiteWriteArtifactObservation | null {
  const toolName = item.toolName ?? "";
  if (
    !SUITE_WRITE_TOOL_NAMES.has(toolName) ||
    item.status !== "completed" ||
    item.nativeItemRef?.strength !== "strong" ||
    item.nativeItemRef.nativeId === null
  ) {
    return null;
  }
  const input = recordFrom(item.input);
  const output = artifactResultFrom(item.output);
  if (input === null || output === null) return null;
  const relativePath = input.relativePath;
  const expectedBeforeSha256 =
    input.expectedSha256 === null
      ? null
      : isSha256Hex(input.expectedSha256)
        ? input.expectedSha256
        : undefined;
  const recordedAfterSha256 = output.sha256;
  if (
    !isSafeArtifactRelativePath(relativePath) ||
    expectedBeforeSha256 === undefined ||
    !isSha256Hex(recordedAfterSha256) ||
    output.relativePath !== relativePath
  ) {
    return null;
  }
  return {
    relativePath,
    expectedBeforeSha256,
    recordedAfterSha256,
    producedOrUpdated:
      expectedBeforeSha256 === null || expectedBeforeSha256 !== recordedAfterSha256,
  };
}
