import { assert, it } from "@effect/vitest";
import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  isStandaloneExpertBindingIdentity,
  isStandaloneExpertThreadIdentity,
} from "./StandaloneExpertPolicy.ts";
import type { LinxThreadBinding } from "./ThreadBindingRepository.ts";

const threadId = ThreadId.make("linx:standalone-expert:test");

const makeBinding = (overrides: Partial<LinxThreadBinding> = {}): LinxThreadBinding => ({
  threadId,
  snapshotId: "snap-1",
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
  taskPermissionJson: null,
  taskPermission: null,
  createdAt: "2026-12-14T00:00:00Z",
  ...overrides,
});

const makeThread = (
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => {
  const now = DateTime.makeUnsafe("2026-12-14T00:00:00Z");
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    providerInstanceId: "pi" as never,
    modelSelection: { instanceId: "pi" as never, model: "probe" },
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    createdBy: "user",
    creationSource: "web",
    title: "Standalone Expert",
    runtimeMode: "full-access",
    interactionMode: "default",
    activeProviderThreadId: null,
    branch: null,
    worktreePath: null,
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    lastVisitedAt: null,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    ...overrides,
  };
};

it("accepts only a standalone root binding and rejects Suite, workflow, parent, and malformed identity", () => {
  assert.isTrue(isStandaloneExpertBindingIdentity(makeBinding(), "project-1"));
  assert.isFalse(isStandaloneExpertBindingIdentity(makeBinding(), "other-project"));
  for (const binding of [
    makeBinding({ snapshotId: "" }),
    makeBinding({ suiteSnapshotId: "suite-snapshot" }),
    makeBinding({ suiteContextId: "suite-context" }),
    makeBinding({ memberKey: "member" }),
    makeBinding({ parentThreadId: "parent" }),
    makeBinding({ workflowId: "workflow" }),
    makeBinding({ workflowSkillRefJson: "{}" }),
    makeBinding({ workflowAssemblyHash: "hash" }),
    makeBinding({ taskPermissionJson: "{", taskPermission: null }),
  ]) {
    assert.isFalse(isStandaloneExpertBindingIdentity(binding, "project-1"));
  }
  assert.isFalse(isStandaloneExpertBindingIdentity(null));
});

it("accepts only a pure standalone root thread and rejects side chats, workflow steps, forks, and delegations", () => {
  assert.isTrue(isStandaloneExpertThreadIdentity(makeThread()));
  for (const thread of [
    makeThread({
      lineage: {
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
        rootThreadId: threadId,
      },
    }),
    makeThread({
      lineage: { parentThreadId: null, relationshipToParent: "fork", rootThreadId: threadId },
    }),
    makeThread({
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("other-root"),
      },
    }),
    makeThread({
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
        sideChat: true,
      },
    }),
    makeThread({
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
        workflowStep: true,
      },
    }),
    makeThread({
      forkedFrom: { type: "run", threadId: ThreadId.make("source"), runId: "run" as never },
    }),
    makeThread({
      delegatedFrom: { environmentId: "env", threadId: "parent", title: "Parent" } as never,
    }),
    makeThread({ workflowRun: { workflowId: "workflow" } as never }),
  ]) {
    assert.isFalse(isStandaloneExpertThreadIdentity(thread));
  }
});
