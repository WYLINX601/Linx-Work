import { expect, it } from "@effect/vitest";
import { fingerprintSuiteV2, type SuiteV2SnapshotContent } from "./SuiteV2Fingerprint.ts";

it("matches the approved Suite v2 fingerprint vector regardless of resolved seat order", () => {
  const configuration: SuiteV2SnapshotContent["configuration"] = {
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
  };
  const result = fingerprintSuiteV2({
    version: 2,
    suiteId: "suite-demo",
    suiteRevision: 1,
    configuration,
    resolvedSeats: [configuration.specialists[0]!, configuration.coordinator].map((seat, index) => {
      const marker = index === 0 ? "b" : "a";
      return {
        memberKey: seat.memberKey,
        expertId: seat.expertId,
        revision: seat.expertRevision,
        snapshotId: "fixture-" + marker,
        contentHash: marker.repeat(64),
        assemblyHash: "c".repeat(64),
      };
    }),
  });
  expect(Buffer.byteLength(result.canonical)).toBe(1529);
  expect(result.contentHash).toBe(
    "d6f24b34786b091da22963a51eb268ed8c549d0920c61e434ce3eba69d7178a0",
  );
  expect(result.suiteSnapshotId).toBe("ssnap_d6f24b34786b091da22963a51eb268ed");
});
