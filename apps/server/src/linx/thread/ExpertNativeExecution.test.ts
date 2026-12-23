import { assert, describe, it } from "@effect/vitest";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { encodeTaskPermission } from "../suite/SuiteTaskPermission.ts";
import { resolveExpertNativeExecution } from "./ExpertNativeExecution.ts";
import type { LinxThreadBinding } from "./ThreadBindingRepository.ts";

const makeBinding = (overrides: Partial<LinxThreadBinding> = {}): LinxThreadBinding => ({
  threadId: "linx:standalone-expert:test",
  snapshotId: "snap-1",
  projectId: "proj-1",
  runId: null,
  parentThreadId: null,
  suiteSnapshotId: null,
  memberKey: null,
  workflowId: null,
  workflowSkillRefJson: null,
  workflowAssemblyHash: null,
  commandPolicyVersion: 2,
  nativeExecutionUnlockedAt: null,
  taskPermissionJson: null,
  taskPermission: null,
  createdAt: "2026-12-14T00:00:00Z",
  ...overrides,
});

const basePolicy: ProviderAdapterRuntimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/project",
};

describe("resolveExpertNativeExecution", () => {
  it.effect(
    "inherits the session policy across all drivers and pre-upgrade bindings without any manifest",
    () =>
      Effect.gen(function* () {
        for (const mode of [
          "approval-required",
          "auto-accept-edits",
          "auto",
          "full-access",
        ] as const) {
          const policy: ProviderAdapterRuntimePolicy = { ...basePolicy, runtimeMode: mode };
          const current = yield* resolveExpertNativeExecution({
            binding: makeBinding({ commandPolicyVersion: 2 }),
            policy,
          });
          assert.deepEqual(current, { mode: "native", policy });

          const legacy = yield* resolveExpertNativeExecution({
            binding: makeBinding({ commandPolicyVersion: 1, nativeExecutionUnlockedAt: null }),
            policy,
          });
          assert.deepEqual(legacy, { mode: "native", policy });
        }
      }),
  );

  it.effect(
    "keeps replay, unverified identity, and explicit read-only sandboxes on the Toolkit",
    () =>
      Effect.gen(function* () {
        assert.deepEqual(
          yield* resolveExpertNativeExecution({
            binding: makeBinding(),
            policy: { ...basePolicy, isolatedReplayInputSha256: "a".repeat(64) },
          }),
          { mode: "toolkit", reason: "replay" },
        );
        assert.deepEqual(
          yield* resolveExpertNativeExecution({
            binding: makeBinding({ snapshotId: "" }),
            policy: basePolicy,
          }),
          { mode: "toolkit", reason: "unverified-identity" },
        );
        assert.deepEqual(
          yield* resolveExpertNativeExecution({
            binding: makeBinding(),
            policy: { ...basePolicy, sandboxPolicy: { type: "readOnly" } },
          }),
          { mode: "toolkit", reason: "read-only-runtime-mode" },
        );
      }),
  );

  it.effect(
    "keeps historical null permissions native and requires explicit read plus project write for current rows",
    () =>
      Effect.gen(function* () {
        assert.deepEqual(
          yield* resolveExpertNativeExecution({
            binding: makeBinding(),
            policy: basePolicy,
          }),
          { mode: "native", policy: basePolicy },
        );

        const allowedPermission = {
          chat: true,
          read: true,
          scratchWrite: false,
          projectWrite: true,
          mcpTools: [],
          nativeTools: [],
        } as const;
        const allowedBinding = makeBinding({
          taskPermissionJson: encodeTaskPermission(allowedPermission),
          taskPermission: allowedPermission,
        });
        assert.deepEqual(
          yield* resolveExpertNativeExecution({
            binding: allowedBinding,
            policy: basePolicy,
          }),
          { mode: "native", policy: basePolicy },
        );

        for (const denied of [
          { ...allowedPermission, projectWrite: false },
          { ...allowedPermission, read: false },
          { ...allowedPermission, scratchWrite: true },
          { ...allowedPermission, chat: false },
        ]) {
          assert.deepEqual(
            yield* resolveExpertNativeExecution({
              binding: makeBinding({
                taskPermissionJson: encodeTaskPermission(denied),
                taskPermission: denied,
              }),
              policy: basePolicy,
            }),
            { mode: "toolkit", reason: "task-permission-denied" },
          );
        }

        assert.deepEqual(
          yield* resolveExpertNativeExecution({
            binding: makeBinding({
              taskPermissionJson: "{",
              taskPermission: null,
            }),
            policy: basePolicy,
          }),
          { mode: "toolkit", reason: "malformed-task-permission" },
        );
      }),
  );
});
