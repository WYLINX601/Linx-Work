import { expect, it } from "@effect/vitest";
import { LinxSuiteV2Configuration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  decodeLegacySuiteV2Snapshot,
  fingerprintLegacySuiteV2,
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

it("verifies historical gates snapshots in place without rebuilding them", () => {
  const legacy = {
    version: 2,
    suiteId: "suite-demo",
    suiteRevision: 1,
    configuration: {
      name: "需求评审团队",
      coordinator: {
        memberKey: "lead",
        roleType: "coordinator",
        expertId: "facilitator",
        expertRevision: 3,
        enabled: true,
        title: "评审负责人",
        responsibilities: "分派工作并确认交付证据",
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
      gates: [
        {
          gateId: "requirements-review",
          action: "publish",
          producerMemberKey: "product",
          reviewerMemberKey: "lead",
          evidenceKinds: ["review-decision"],
        },
      ],
    },
    resolvedSeats,
  };
  const decoded = decodeLegacySuiteV2Snapshot(legacy);
  expect(decoded._tag).toBe("Some");
  if (decoded._tag !== "Some") throw new Error("legacy snapshot did not decode");
  const result = fingerprintLegacySuiteV2(decoded.value);
  expect(Buffer.byteLength(result.canonical)).toBe(1529);
  expect(result.contentHash).toBe(
    "d6f24b34786b091da22963a51eb268ed8c549d0920c61e434ce3eba69d7178a0",
  );
  expect(result.suiteSnapshotId).toBe("ssnap_d6f24b34786b091da22963a51eb268ed");
});

it("rejects gates in new Suite snapshots", () => {
  expect(() =>
    fingerprintSuiteV2({
      version: 2,
      suiteId: "suite-demo",
      suiteRevision: 1,
      configuration: { ...configuration, gates: [] } as never,
      resolvedSeats,
      resolvedWorkflows: [],
    }),
  ).toThrow("gates");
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
