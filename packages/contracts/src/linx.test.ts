import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { expect, it } from "vite-plus/test";

import {
  LinxPreviewSuiteManualsInput,
  LinxPublishSuiteManualsInput,
  LinxExpertConfiguration,
  LinxExpertDefinitionV2,
  LinxExpertRevisionV2,
  LinxLaunchSuiteInput,
  LinxLaunchThreadInput,
  LinxPublishExpertV2Input,
} from "./linx.ts";
import { LinxWsRpcGroup, WS_METHODS, WsRpcGroup } from "./rpc.ts";

it("registers the Linx RPCs on the native WebSocket group", () => {
  for (const method of [
    WS_METHODS.linxExpertsCreateSnapshot,
    WS_METHODS.linxExpertsPublishV2,
    WS_METHODS.linxExpertsGetV2,
    WS_METHODS.linxExpertsGetRevisionV2,
    WS_METHODS.linxExpertsArchiveV2,
    WS_METHODS.linxThreadsLaunch,
    WS_METHODS.linxExpertsList,
    WS_METHODS.linxThreadsGetBinding,
  ]) {
    expect(WsRpcGroup.requests.get(method)).toBeDefined();
    expect(WsRpcGroup.requests.get(method)?.payloadSchema).toBe(
      LinxWsRpcGroup.requests.get(method)?.payloadSchema,
    );
  }
});

it("does not accept a client-specified launch identity", () => {
  const input = {
    clientRequestId: "request",
    snapshotId: "snapshot",
    projectId: "project",
    title: "Test",
    modelSelection: { instanceId: "codex", model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "Hello" },
  };
  const decode = Schema.decodeUnknownSync(LinxLaunchThreadInput);
  expect(decode(input)).toEqual(input);
  expect(decode({ ...input, threadId: "forged", commandId: "forged" })).toEqual(input);
  expect(decode({ ...input, initialMessage: { text: "Hello", messageId: "forged" } })).toEqual(
    input,
  );
});

const analyst = {
  title: "需求分析师",
  description: "整理用户需求和验收条件",
  roleType: "specialist",
  persona: "从产品经理的角度识别需求、约束和待确认事项。",
  instructions: "把用户原话和推断分开记录。每项需求给出一个可观察的验收条件。",
  roleSource: null,
  skillRoots: [],
  references: [],
  nativeTools: [],
  mcpGrants: [],
} as const;

const contentHash = "e2f8f823b29a5d45e110762519d1c84bce82329a3634880654e15d3d7270a596";
const assemblyHash = "2a8cda2d583841aae2bb54a580932a5610f2413ddbbff4e6c2605d3e46ffe2b4";
const publish = {
  clientRequestId: "request",
  configuration: analyst,
  approvedAssemblyHash: assemblyHash,
};
const strict = { onExcessProperty: "error" } as const;
const decodeConfiguration = Schema.decodeUnknownSync(LinxExpertConfiguration, strict);
const decodePublish = Schema.decodeUnknownSync(LinxPublishExpertV2Input, strict);
const decodeDefinition = Schema.decodeUnknownSync(LinxExpertDefinitionV2, strict);
const decodeRevision = Schema.decodeUnknownSync(LinxExpertRevisionV2, strict);

it("decodes the published Expert configuration vector without changing its Unicode text", () => {
  expect(decodeConfiguration(analyst)).toEqual(analyst);
  const configuration = { ...analyst, description: "  e\u0301  ", instructions: "🧭\n" };
  expect(decodeConfiguration(configuration)).toEqual(configuration);
  expect(() => decodeConfiguration({ ...analyst, persona: " \n\t" })).toThrow();
  expect(() => decodeConfiguration({ ...analyst, instructions: "\uD800" })).toThrow();

  const common = {
    schemaVersion: 2,
    expertId: "expert",
    snapshotId: "snapshot",
    configuration: analyst,
    assemblyHash,
    contentHash,
  };
  const definition = {
    ...common,
    currentRevision: 1,
    metadataRevision: 1,
    preferredModel: null,
    icon: null,
    archived: false,
  };
  expect(decodeDefinition(definition)).toEqual(definition);
  const revision = { ...common, revision: 1, createdAt: "2026-12-10T08:00:00Z" };
  expect(decodeRevision(revision)).toEqual(revision);
});

it("requires explicit nullable fields and keeps client-supplied authority out of Expert v2", () => {
  const { roleSource: _roleSource, ...withoutSource } = analyst;
  expect(() => decodeConfiguration(withoutSource)).toThrow();
  expect(() => decodeConfiguration({ ...analyst, preferredModel: null })).toThrow();
  expect(decodePublish(publish)).toEqual(publish);

  expect(() => decodePublish({ ...publish, actor: "forged" })).toThrow();
  expect(() =>
    decodePublish({
      ...publish,
      configuration: { ...analyst, roleSource: { label: "Role", sha256: contentHash, path: "x" } },
    }),
  ).toThrow();
  expect(() => decodePublish({ ...publish, expectedRevision: 1 })).toThrow();
  expect(() => decodePublish({ ...publish, expertId: "expert" })).toThrow();
  expect(() =>
    decodePublish({
      ...publish,
      expertId: "expert",
      expectedRevision: Number.MAX_SAFE_INTEGER + 1,
    }),
  ).toThrow();

  for (const method of [
    WS_METHODS.linxExpertsPublishV2,
    WS_METHODS.linxExpertsGetV2,
    WS_METHODS.linxExpertsGetRevisionV2,
    WS_METHODS.linxExpertsArchiveV2,
  ]) {
    const rpc = LinxWsRpcGroup.requests.get(method);
    expect(rpc && Context.get(rpc.annotations, Rpc.ParseOptions)).toMatchObject({
      onExcessProperty: "error",
    });
  }
});

it("rejects repeated Expert capability identifiers even when the rest of their records differ", () => {
  const root = { packageId: "skill_" + "a".repeat(24), revision: 1, contentHash };
  const reference = {
    name: "review",
    relativePath: ["expert", contentHash.slice(0, 2), contentHash + ".md"].join("/"),
    sha256: contentHash,
  };
  const grant = { connectionId: "mcp", revision: 1, tools: ["read"] };
  const valid = {
    ...analyst,
    roleType: "coordinator",
    roleSource: { label: "Role", sha256: contentHash },
    skillRoots: [root],
    references: [reference],
    mcpGrants: [grant],
    nativeTools: ["inspect"],
  };
  expect(decodeConfiguration(valid)).toEqual(valid);
  for (const patch of [
    { skillRoots: [root, { ...root }] },
    { references: [reference, { ...reference, sourceLabel: "variant" }] },
    { mcpGrants: [grant, { ...grant, revision: 2 }] },
    { mcpGrants: [{ ...grant, tools: ["read", "read"] }] },
    { mcpGrants: [{ ...grant, tools: [] }] },
    { nativeTools: ["inspect", "inspect"] },
    { references: [{ ...reference, relativePath: "../outside.md" }] },
  ]) {
    expect(() => decodeConfiguration({ ...valid, ...patch })).toThrow();
  }
});

it("rejects v2 routing fields on the legacy Suite launch RPC", () => {
  const rpc = LinxWsRpcGroup.requests.get(WS_METHODS.linxSuitesLaunch)!;
  const decode = Schema.decodeUnknownSync(
    LinxLaunchSuiteInput,
    Context.get(rpc.annotations, Rpc.ParseOptions),
  );
  const input = {
    clientRequestId: "request",
    suiteId: "suite",
    projectId: "project",
    title: "Suite",
    modelSelection: { instanceId: "codex", model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "Hello" },
  };
  expect(decode(input)).toEqual(input);
  expect(() => decode({ ...input, memberKey: "member" })).toThrow();
  expect(() => decode({ ...input, suiteContextId: "context" })).toThrow();
  expect(() => decode({ ...input, schemaVersion: 2 })).toThrow();
});

it("keeps Suite manual RPCs strict and requires confirmation for publication", () => {
  const preview = LinxWsRpcGroup.requests.get(WS_METHODS.linxSuitesPreviewSuiteManuals)!;
  const publish = LinxWsRpcGroup.requests.get(WS_METHODS.linxSuitesPublishSuiteManuals)!;
  const decode = Schema.decodeUnknownSync(
    LinxPreviewSuiteManualsInput,
    Context.get(preview.annotations, Rpc.ParseOptions),
  );
  const confirm = Schema.decodeUnknownSync(
    LinxPublishSuiteManualsInput,
    Context.get(publish.annotations, Rpc.ParseOptions),
  );
  const seat = {
    enabled: true,
    expertRevision: 1,
    title: "Reviewer",
    responsibilities: "Review changes",
  };
  const configuration = {
    name: "Team",
    instructions: "Review changes",
    referenceSelectors: [],
    coordinator: { ...seat, memberKey: "lead", expertId: "lead", roleType: "coordinator" },
    specialists: [{ ...seat, memberKey: "reviewer", expertId: "reviewer", roleType: "specialist" }],
    policy: {
      maxActiveDelegations: 4,
      sandbox: "read-only",
      workspaceIsolation: "shared",
      approval: "never",
    },
  };
  const manual = {
    kind: "create",
    workflowId: "review",
    title: "Review",
    description: "Review changes",
    logicalName: "review",
    entryText: "Read the diff.",
  };
  const input = { configuration, manuals: [manual] };
  expect(decode(input)).toEqual(input);
  expect(() => decode({ ...input, configuration: { ...configuration, workflows: [] } })).toThrow();
  expect(() => decode({ ...input, manuals: [{ ...manual, kind: "fork" }] })).toThrow();
  expect(() => confirm(input)).toThrow();
  expect(
    confirm({ ...input, previewHash: "a".repeat(64), clientRequestId: "publish" }).manuals,
  ).toEqual([manual]);
});
