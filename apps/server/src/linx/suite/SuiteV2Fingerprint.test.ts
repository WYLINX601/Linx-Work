import { expect, it } from "@effect/vitest";
import { LinxSuiteV2Configuration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  fingerprintSuiteV2,
  type SuiteV2SnapshotContent,
} from "./SuiteV2Fingerprint.ts";

const configuration: SuiteV2SnapshotContent["configuration"] = {
  name: "需求评审团队",
  coordinator: {
    memberKey: "lead",
    roleType: "coordinator",
    expertId: "facilitator",
    expertRevision: 3,
    enabled: true,
    title: "评审负责人",
    responsibilities: "按工作流手册分派任务并汇总交付",
  },
  specialists: [
    {
      memberKey: "product",
      roleType: "specialist",
      expertId: "product-manager",
      expertRevision: 5,
      enabled: true,
      title: "产品经理",
      responsibilities: "编写需求与验收条件",
    },
  ],
  instructions: "对需求的修改须标出依据和影响范围。",
  workflows: [
    {
      workflowId: "requirements-review",
      title: "需求评审流",
      description: "产品经理起草需求并经独立复核后汇报确认",
      skillRef: {
        packageId: "skill_dddddddddddddddddddddddd",
        revision: 1,
        contentHash: "d".repeat(64),
      },
    },
  ],
  referenceSelectors: [
    {
      key: "requirements-standard",
      base: "project",
      relativePath: "resources/references/需求规范.md",
      versionPolicy: "pinAtOpen",
      requiredFor: ["product"],
    },
  ],
  policy: {
    maxActiveDelegations: 2,
    sandbox: "read-only",
    workspaceIsolation: "shared",
    approval: "never",
  },
};

const resolvedSeats = [
  {
    memberKey: "product",
    expertId: "product-manager",
    revision: 5,
    snapshotId: "fixture-b",
    contentHash: "b".repeat(64),
    assemblyHash: "c".repeat(64),
  },
  {
    memberKey: "lead",
    expertId: "facilitator",
    revision: 3,
    snapshotId: "fixture-a",
    contentHash: "a".repeat(64),
    assemblyHash: "c".repeat(64),
  },
] as const;

const isSuiteConfiguration = Schema.is(LinxSuiteV2Configuration);

it("matches the approved Suite v2 workflow fingerprint vector regardless of seat order", () => {
  const result = fingerprintSuiteV2({
    version: 2,
    suiteId: "suite-demo",
    suiteRevision: 1,
    configuration,
    resolvedSeats,
    resolvedWorkflows: [
      {
        workflowId: "requirements-review",
        packageId: "skill_dddddddddddddddddddddddd",
        revision: 1,
        contentHash: "d".repeat(64),
        assemblyHash: "e".repeat(64),
      },
    ],
  });
  expect(Buffer.byteLength(result.canonical)).toBe(1969);
  expect(result.contentHash).toBe(
    "b288ede58d76f14e9bbc94571dd3366452078c970c72a593a06b891af538c757",
  );
  expect(result.suiteSnapshotId).toBe("ssnap_b288ede58d76f14e9bbc94571dd33664");
});

it("enforces a single Coordinator and read-only seat narrowing in the Schema", () => {
  expect(
    isSuiteConfiguration({
      ...configuration,
      policy: {
        ...configuration.policy,
        sandbox: "workspace-write",
        workspaceIsolation: "worktree",
      },
      specialists: [{ ...configuration.specialists[0]!, sandbox: "read-only" }],
    }),
  ).toBe(true);
  expect(
    isSuiteConfiguration({
      ...configuration,
      specialists: [{ ...configuration.specialists[0]!, runtimeMode: "auto" }],
    }),
  ).toBe(false);
  expect(
    isSuiteConfiguration({
      ...configuration,
      specialists: [{ ...configuration.specialists[0]!, runtimeMode: "auto-accept-edits" }],
    }),
  ).toBe(false);
  expect(
    isSuiteConfiguration({
      ...configuration,
      policy: {
        ...configuration.policy,
        sandbox: "workspace-write",
        workspaceIsolation: "worktree",
      },
      specialists: [
        {
          ...configuration.specialists[0]!,
          sandbox: "workspace-write",
          runtimeMode: "auto-accept-edits",
        },
      ],
    }),
  ).toBe(true);
});
