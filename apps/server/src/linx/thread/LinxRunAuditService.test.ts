import { assert, it } from "@effect/vitest";
import {
  auditWorkflow,
  suitePolicyAllowsReplay,
  taskPermissionAllowsReplay,
} from "./LinxRunAuditService.ts";
import { NO_WRITE_TASK_PERMISSION } from "../suite/SuiteTaskPermission.ts";

it("excludes every side-effecting task capability from replay", () => {
  assert.isTrue(taskPermissionAllowsReplay(null));
  assert.isTrue(taskPermissionAllowsReplay(undefined));
  assert.isTrue(taskPermissionAllowsReplay(NO_WRITE_TASK_PERMISSION));
  for (const permission of [
    { projectWrite: true },
    { scratchWrite: true },
    { delegate: true },
    { worktree: true },
    { chat: false },
    { nativeTools: ["read_file"] },
    { mcpTools: [{ connectionId: "mcp", tools: ["echo"] }] },
  ]) {
    assert.isFalse(taskPermissionAllowsReplay({ ...NO_WRITE_TASK_PERMISSION, ...permission }));
  }
  assert.isTrue(suitePolicyAllowsReplay(undefined));
  assert.isTrue(suitePolicyAllowsReplay({ maxActiveDelegations: 4 }));
  assert.isTrue(suitePolicyAllowsReplay({ maxActiveDelegations: 4, sandbox: "read-only" }));
  assert.isFalse(suitePolicyAllowsReplay({ maxActiveDelegations: 4, sandbox: "workspace-write" }));
  assert.isFalse(
    suitePolicyAllowsReplay({ maxActiveDelegations: 4, workspaceIsolation: "worktree" }),
  );
  assert.isFalse(
    suitePolicyAllowsReplay({
      maxActiveDelegations: 4,
      sandbox: "workspace-write",
      workspaceIsolation: "worktree",
    }),
  );
});

it("exposes the exact Workflow Ref only when all frozen evidence agrees", () => {
  const ref = { packageId: "skill_" + "a".repeat(24), revision: 2, contentHash: "b".repeat(64) };
  const workflowId = "review";
  const workflowAssemblyHash = "c".repeat(64);
  const binding = { workflowId, workflowAssemblyHash, workflowSkillRefJson: JSON.stringify(ref) };
  const receipt = { workflow_id: workflowId, workflow_assembly_hash: workflowAssemblyHash };
  const frozen = { ...ref, workflowId, assemblyHash: workflowAssemblyHash };
  assert.deepEqual(auditWorkflow(binding, workflowId, receipt, [frozen]), {
    workflowId,
    workflowAssemblyHash,
    workflowSkillRef: ref,
  });
  for (const workflows of [
    [],
    [frozen, frozen],
    [{ ...frozen, revision: 1 }],
    [{ ...frozen, contentHash: "x" }],
    [{ ...frozen, packageId: "other" }],
    [{ ...frozen, assemblyHash: "other" }],
  ]) {
    assert.isNull(auditWorkflow(binding, workflowId, receipt, workflows));
  }
  assert.isNull(auditWorkflow(binding, "wrong", receipt, [frozen]));
  assert.isNull(auditWorkflow(binding, workflowId, undefined, [frozen]));
  assert.isNull(auditWorkflow(binding, workflowId, { ...receipt, workflow_id: "other" }, [frozen]));
  assert.isNull(
    auditWorkflow(binding, workflowId, { ...receipt, workflow_assembly_hash: "other" }, [frozen]),
  );
  assert.isNull(
    auditWorkflow({ ...binding, workflowSkillRefJson: "{" }, workflowId, receipt, [frozen]),
  );
  const empty = { workflowId: null, workflowAssemblyHash: null, workflowSkillRefJson: null };
  assert.deepEqual(auditWorkflow(empty, undefined, undefined, [frozen]), {});
  assert.isNull(auditWorkflow(empty, undefined, receipt, [frozen]));
});
