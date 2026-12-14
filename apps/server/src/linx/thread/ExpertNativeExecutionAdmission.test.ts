import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../../config.ts";
import packageJson from "../../../package.json" with { type: "json" };
import {
  EXPERT_NATIVE_EXECUTION_BUILD,
  EXPERT_NATIVE_EXECUTION_IMPLEMENTATION,
  evaluateExpertNativeExecution,
  type ExpertNativeExecutionFacts,
  type ExpertNativeExecutionManifest,
} from "./ExpertNativeExecutionAdmission.ts";
import { resolveExpertNativeExecution } from "./ExpertNativeExecution.ts";
import type { LinxThreadBinding } from "./ThreadBindingRepository.ts";

const facts = {
  build: EXPERT_NATIVE_EXECUTION_BUILD,
  os: "darwin",
  arch: "arm64",
  driver: "codex",
  driverVersion: "0.177.3",
  entry: "standalone",
  scope: "project",
} as const satisfies ExpertNativeExecutionFacts;

const NOW = Date.parse("2026-12-14T00:00:00Z");

const record = (
  overrides: Partial<ExpertNativeExecutionManifest["records"][number]> = {},
): ExpertNativeExecutionManifest["records"][number] => ({
  build: facts.build,
  os: facts.os,
  arch: facts.arch,
  driver: facts.driver,
  driverVersion: facts.driverVersion,
  entry: facts.entry,
  scope: facts.scope,
  implementationVersion: EXPERT_NATIVE_EXECUTION_IMPLEMENTATION,
  evidence: "w0-codex.json",
  ...overrides,
});

const manifest = (
  records: ExpertNativeExecutionManifest["records"],
): ExpertNativeExecutionManifest => ({ version: 1, records });

describe("evaluateExpertNativeExecution", () => {
  it("admits only an exact live record for this build and implementation", () => {
    assert.deepEqual(evaluateExpertNativeExecution(null, facts, NOW), {
      admitted: false,
      reason: "no-manifest",
    });
    assert.deepEqual(evaluateExpertNativeExecution(manifest([record()]), facts, NOW), {
      admitted: true,
      reason: "admitted",
    });
    assert.equal(
      evaluateExpertNativeExecution(manifest([record({ driverVersion: "0.177.2" })]), facts, NOW)
        .reason,
      "no-matching-record",
    );
    assert.equal(
      evaluateExpertNativeExecution(manifest([record({ implementationVersion: "0" })]), facts, NOW)
        .reason,
      "implementation-mismatch",
    );
  });

  it("fails closed for revocation, expiry, evidence-free and unsupported hosts", () => {
    const now = Date.parse("2026-12-14T00:00:00Z");
    assert.equal(
      evaluateExpertNativeExecution(manifest([record({ revoked: true })]), facts, now).reason,
      "revoked",
    );
    assert.equal(
      evaluateExpertNativeExecution(
        manifest([record({ validUntil: "2026-12-13T00:00:00Z" })]),
        facts,
        now,
      ).reason,
      "outside-validity",
    );
    assert.equal(
      evaluateExpertNativeExecution(manifest([record({ evidence: " " })]), facts, now).reason,
      "no-matching-record",
    );
    assert.equal(
      evaluateExpertNativeExecution(manifest([record()]), { ...facts, os: "win32" }, now).reason,
      "host-unsupported",
    );
  });

  it("requires measured credential and bridge isolation for Claude and Pi", () => {
    const now = Date.parse("2026-12-14T00:00:00Z");
    assert.equal(
      evaluateExpertNativeExecution(
        manifest([record({ driver: "claudeAgent" })]),
        { ...facts, driver: "claudeAgent" },
        now,
      ).reason,
      "credential-isolation-unproven",
    );
    assert.equal(
      evaluateExpertNativeExecution(
        manifest([record({ driver: "claudeAgent", credentialIsolation: "verified" })]),
        { ...facts, driver: "claudeAgent" },
        now,
      ).admitted,
      true,
    );
    assert.equal(
      evaluateExpertNativeExecution(
        manifest([record({ driver: "pi" })]),
        { ...facts, driver: "pi" },
        now,
      ).reason,
      "bridge-isolation-unproven",
    );
    assert.equal(
      evaluateExpertNativeExecution(
        manifest([record({ driver: "pi", bridgeIsolation: "verified" })]),
        { ...facts, driver: "pi" },
        now,
      ).admitted,
      true,
    );
  });
});

const binding = (overrides: Partial<LinxThreadBinding> = {}): LinxThreadBinding => ({
  threadId: "linx:standalone-expert:test",
  snapshotId: "snapshot-1",
  projectId: "project-1",
  runId: null,
  parentThreadId: null,
  suiteSnapshotId: null,
  memberKey: null,
  workflowId: null,
  workflowSkillRefJson: null,
  workflowAssemblyHash: null,
  commandPolicyVersion: 2,
  nativeExecutionUnlockedAt: null,
  createdAt: "2026-12-14T00:00:00Z",
  ...overrides,
});

const policy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/project",
} as const;

const testLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "expert-admission-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const resolve = (input: Parameters<typeof resolveExpertNativeExecution>[0]) =>
  resolveExpertNativeExecution(input).pipe(Effect.provide(testLayer));

const resolveInput = {
  driver: "codex",
  driverVersion: "0.177.3",
  entry: "standalone" as const,
  scope: "project" as const,
  now: Date.parse("2026-12-14T00:00:00Z"),
};

describe("resolveExpertNativeExecution", () => {
  it.effect(
    "keeps a pre-upgrade binding on the read-only Toolkit even with a matching record",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        yield* fs.writeFileString(
          config.expertNativeExecutionAdmissionPath,
          JSON.stringify(manifest([record()])),
          { mode: 0o600 },
        );
        assert.deepEqual(
          yield* resolve({
            ...resolveInput,
            binding: binding({ commandPolicyVersion: 1 }),
            policy,
          }),
          { mode: "toolkit", reason: "pre-upgrade-binding" },
        );
        assert.equal(
          (yield* resolve({ ...resolveInput, binding: binding(), policy })).mode,
          "native",
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("admits only after a pre-upgrade binding records an explicit unlock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        config.expertNativeExecutionAdmissionPath,
        JSON.stringify(manifest([record()])),
        { mode: 0o600 },
      );
      assert.deepEqual(
        yield* resolve({
          ...resolveInput,
          binding: binding({ commandPolicyVersion: 1 }),
          policy,
        }),
        { mode: "toolkit", reason: "pre-upgrade-binding" },
      );
      assert.equal(
        (yield* resolve({
          ...resolveInput,
          binding: binding({
            commandPolicyVersion: 1,
            nativeExecutionUnlockedAt: "2026-12-14T18:00:00.000Z",
          }),
          policy,
        })).mode,
        "native",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails closed for replay, read-only runtime modes and missing manifests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      assert.equal(
        (yield* resolve({
          ...resolveInput,
          binding: binding(),
          policy,
        })).mode,
        "toolkit",
      );
      assert.deepEqual(
        yield* resolve({
          ...resolveInput,
          binding: binding(),
          policy: { ...policy, isolatedReplayInputSha256: "a".repeat(64) },
        }),
        { mode: "toolkit", reason: "replay" },
      );
      yield* fs.writeFileString(
        config.expertNativeExecutionAdmissionPath,
        JSON.stringify(manifest([record()])),
        { mode: 0o600 },
      );
      assert.deepEqual(
        yield* resolve({
          ...resolveInput,
          binding: binding(),
          policy: { ...policy, sandboxPolicy: { type: "readOnly" } },
        }),
        { mode: "toolkit", reason: "read-only-runtime-mode" },
      );
    }).pipe(Effect.provide(testLayer)),
  );
});

it("records this package as both admitted build and implementation owner", () => {
  assert.equal(EXPERT_NATIVE_EXECUTION_BUILD, packageJson.version);
});
