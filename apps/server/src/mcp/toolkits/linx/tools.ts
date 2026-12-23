import {
  LinxSuiteDelegateInput,
  LinxSuiteDelegateResult,
  LinxSuiteDiscardWorktreeInput,
  LinxSuiteDiscardWorktreeResult,
  LinxSuiteMergeWorktreeInput,
  LinxSuiteMergeWorktreeResult,
  LinxSuiteProjectRelativePath,
  LinxSuiteWorktreeStatusResult,
  Sha256Hex,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ExpertSnapshotService from "../../../linx/expert/ExpertSnapshotService.ts";
import * as ExternalMcpClient from "../../../linx/mcp/ExternalMcpClient.ts";
import * as McpConnectionService from "../../../linx/mcp/McpConnectionService.ts";
import { LinxResourceStore } from "../../../linx/persistence/LinxResourceStore.ts";
import * as SecretStore from "../../../linx/secret/SecretStore.ts";
import { SuiteDelegationRecovery } from "../../../linx/suite/SuiteDelegationRecovery.ts";
import * as SuiteDelegationService from "../../../linx/suite/SuiteDelegationService.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SkillPackageService from "../../../linx/skill/SkillPackageService.ts";
import * as ThreadBindingRepository from "../../../linx/thread/ThreadBindingRepository.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const LinxExpertContextToolkit = Toolkit.make(
  Tool.make("linx_expert_context", {
    description:
      "Read the immutable Linx expert snapshot bound to the calling thread. Call this at the start of a turn; it takes no arguments.",
    parameters: Schema.Struct({}),
    success: Schema.Struct({
      snapshotId: Schema.String,
      expertId: Schema.String,
      revision: Schema.Number,
      contentHash: Schema.String,
      persona: Schema.String,
      instructions: Schema.optionalKey(Schema.String),
      roleType: Schema.optionalKey(Schema.Literals(["coordinator", "specialist"])),
      assemblyHash: Schema.optionalKey(Schema.String),
      references: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          relativePath: Schema.optionalKey(Schema.String),
          sha256: Schema.String,
        }),
      ),
      suiteReferences: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            versionPolicy: Schema.Literals(["pinAtOpen", "follow"]),
          }),
        ),
      ),
      skillSelection: Schema.Array(
        Schema.Struct({
          packageId: Schema.String,
          revision: Schema.Number,
          contentHash: Schema.String,
        }),
      ),
      mcpGrants: Schema.Array(
        Schema.Struct({
          connectionId: Schema.String,
          revision: Schema.Number,
          tools: Schema.Array(Schema.String),
        }),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ExpertSnapshotService.ExpertSnapshotService,
      ThreadBindingRepository.ThreadBindingRepository,
      SkillPackageService.SkillPackageService,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_reference_read", {
    description:
      "Read a text reference from the bound Expert snapshot, or a reference authorized for the calling Suite seat with source set to suite.",
    parameters: Schema.Struct({
      name: Schema.String,
      source: Schema.optionalKey(Schema.Literals(["expert", "suite"])),
    }),
    success: Schema.Struct({ name: Schema.String, sha256: Schema.String, content: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ExpertSnapshotService.ExpertSnapshotService,
      ThreadBindingRepository.ThreadBindingRepository,
      LinxResourceStore,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_list_context_refs", {
    description: "List references currently authorized for the calling Suite seat.",
    parameters: Schema.Struct({}),
    success: Schema.Struct({
      refs: Schema.Array(
        Schema.Struct({
          refId: Schema.String,
          versionPolicy: Schema.Literals(["pinAtOpen", "follow"]),
          version: Schema.NullOr(Schema.String),
        }),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadBindingRepository.ThreadBindingRepository,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_read_context_ref", {
    description:
      "Read authorized reference content as data. The first read fixes the version for the current Run.",
    parameters: Schema.Struct({
      refId: Schema.String,
      version: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Struct({
      refId: Schema.String,
      version: Schema.String,
      sha256: Schema.String,
      content: Schema.String,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadBindingRepository.ThreadBindingRepository,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const LinxSuiteArtifactToolkit = Toolkit.make(
  Tool.make("linx_write_worktree_file", {
    description:
      "Write UTF-8 text in this thread's private Suite worktree. Use a null expectedSha256 to create a file, or the current SHA-256 to replace it.",
    parameters: Schema.Struct({
      relativePath: LinxSuiteProjectRelativePath,
      contents: Schema.String,
      expectedSha256: Schema.NullOr(Sha256Hex),
    }),
    success: Schema.Struct({
      relativePath: LinxSuiteProjectRelativePath,
      sha256: Sha256Hex,
      byteLength: Schema.Number,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadBindingRepository.ThreadBindingRepository,
      ThreadManagementService.ThreadManagementService,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const LinxSkillToolkit = Toolkit.make(
  Tool.make("linx_skill_search", {
    description:
      "Search the Skill packages frozen for the calling thread. Suite Coordinators also see the selected read-only Workflow Skill closure. Takes a query and an optional cursor.",
    parameters: Schema.Struct({
      query: Schema.String,
      cursor: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Struct({
      matches: Schema.Array(
        Schema.Struct({
          packageId: Schema.String,
          revision: Schema.Number,
          name: Schema.String,
          version: Schema.String,
          path: Schema.String,
          sha256: Schema.String,
        }),
      ),
      nextCursor: Schema.NullOr(Schema.String),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ExpertSnapshotService.ExpertSnapshotService,
      ThreadBindingRepository.ThreadBindingRepository,
      SkillPackageService.SkillPackageService,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_skill_read", {
    description:
      "Read one text file from a Skill package frozen for the calling thread. Suite Coordinators also see the selected read-only Workflow Skill closure. Defaults to the package entry file.",
    parameters: Schema.Struct({
      packageId: Schema.String,
      path: Schema.optionalKey(Schema.String),
    }),
    success: Schema.Struct({
      packageId: Schema.String,
      revision: Schema.Number,
      path: Schema.String,
      content: Schema.String,
      sha256: Schema.String,
      bytes: Schema.Number,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ExpertSnapshotService.ExpertSnapshotService,
      ThreadBindingRepository.ThreadBindingRepository,
      SkillPackageService.SkillPackageService,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const LinxMcpToolkit = Toolkit.make(
  Tool.make("linx_mcp_list_tools", {
    description:
      "List the external MCP tools granted to the calling thread's expert snapshot. Takes no arguments.",
    parameters: Schema.Struct({}),
    success: Schema.Struct({
      connections: Schema.Array(
        Schema.Struct({
          connectionId: Schema.String,
          name: Schema.String,
          tools: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              description: Schema.String,
            }),
          ),
        }),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ExpertSnapshotService.ExpertSnapshotService,
      ThreadBindingRepository.ThreadBindingRepository,
      McpConnectionService.McpConnectionService,
      ExternalMcpClient.ExternalMcpClient,
      SecretStore.SecretStore,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_mcp_call", {
    description:
      "Call an external MCP tool granted to the calling thread's expert snapshot. Arguments must match the approved tool schema.",
    parameters: Schema.Struct({
      connectionId: Schema.String,
      tool: Schema.String,
      arguments: Schema.Record(Schema.String, Schema.Unknown),
    }),
    success: Schema.Struct({
      connectionId: Schema.String,
      tool: Schema.String,
      text: Schema.String,
      structuredContent: Schema.Unknown,
      isError: Schema.Boolean,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ExpertSnapshotService.ExpertSnapshotService,
      ThreadBindingRepository.ThreadBindingRepository,
      McpConnectionService.McpConnectionService,
      ExternalMcpClient.ExternalMcpClient,
      SecretStore.SecretStore,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const LinxSuiteToolkit = Toolkit.make(
  Tool.make("linx_suite_members", {
    description:
      "List the frozen members of the calling Suite Lead's snapshot. Takes no arguments.",
    parameters: Schema.Struct({}),
    success: Schema.Struct({
      members: Schema.Array(
        Schema.Struct({
          memberKey: Schema.String,
          title: Schema.String,
          expertId: Schema.String,
          revision: Schema.Number,
          snapshotId: Schema.String,
        }),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      SuiteDelegationService.SuiteDelegationService,
    ],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_suite_delegate", {
    description:
      "Suite Lead only: delegate to a frozen member. Retry with the same clientRequestId for the same task.",
    parameters: LinxSuiteDelegateInput,
    success: LinxSuiteDelegateResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      SuiteDelegationService.SuiteDelegationService,
      OrchestratorMcpService,
      SuiteDelegationRecovery,
      ThreadManagementService.ThreadManagementService,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_suite_worktree_status", {
    description:
      "Suite Coordinator only: inspect the shared Suite integration worktree branch, write lease, and parallel task branches.",
    parameters: Schema.Struct({}),
    success: LinxSuiteWorktreeStatusResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_suite_merge_worktree", {
    description:
      "Suite Coordinator only: merge a settled parallel task worktree branch back into the shared Suite integration worktree and clean it up.",
    parameters: LinxSuiteMergeWorktreeInput,
    success: LinxSuiteMergeWorktreeResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("linx_suite_discard_worktree", {
    description:
      "Suite Coordinator only: discard a settled or conflicted parallel task worktree branch without merging it.",
    parameters: LinxSuiteDiscardWorktreeInput,
    success: LinxSuiteDiscardWorktreeResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Idempotent, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
