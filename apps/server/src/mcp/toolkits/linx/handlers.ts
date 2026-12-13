// @effect-diagnostics globalJsonInEffect:off - structuredContent came from JSON.parse and cannot cycle.
import {
  OrchestratorMcpFailure,
  type LinxFailure,
  type LinxSuiteDelegateInput,
} from "@t3tools/contracts";
import { Ajv } from "ajv";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { readExpertReference } from "../../../linx/expert/ExpertReference.ts";
import { LinxResourceStore } from "../../../linx/persistence/LinxResourceStore.ts";
import * as ExpertSnapshotService from "../../../linx/expert/ExpertSnapshotService.ts";
import * as ExternalMcpClient from "../../../linx/mcp/ExternalMcpClient.ts";
import * as McpConnectionService from "../../../linx/mcp/McpConnectionService.ts";
import {
  LinxMcpTransportError,
  type LinxSkillIntegrityError,
} from "../../../linx/persistence/Errors.ts";
import * as SecretStore from "../../../linx/secret/SecretStore.ts";
import { draftGateTarget, SuiteArtifactService } from "../../../linx/suite/SuiteArtifactService.ts";
import { isSuiteWorktreeFile } from "../../../linx/suite/SuiteWorktree.ts";
import { SUITE_DRAFT_MAX_BYTES, SuiteDraftStore } from "../../../linx/suite/SuiteDraftStore.ts";
import { SuiteGateStore, type SuiteGateReviewer } from "../../../linx/suite/SuiteGateStore.ts";
import { SuiteV2DelegationService } from "../../../linx/suite/SuiteV2DelegationService.ts";
import { SuiteDelegationRecovery } from "../../../linx/suite/SuiteDelegationRecovery.ts";
import * as SuiteDelegationService from "../../../linx/suite/SuiteDelegationService.ts";
import { SuiteExecutionPolicy, suiteThreadRole } from "../../../linx/suite/SuiteExecutionPolicy.ts";
import {
  SuiteV2ExecutionPolicy,
  suiteV2ThreadRole,
} from "../../../linx/suite/SuiteV2ExecutionPolicy.ts";
import type { LinxExpertSnapshot } from "../../../linx/expert/ExpertSnapshotService.ts";
import * as SkillPackageService from "../../../linx/skill/SkillPackageService.ts";
import * as ThreadBindingRepository from "../../../linx/thread/ThreadBindingRepository.ts";
import { WorkspaceFileSystem } from "../../../workspace/WorkspaceFileSystem.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import {
  LinxExpertContextToolkit,
  LinxMcpToolkit,
  LinxSkillToolkit,
  LinxSuiteArtifactToolkit,
  LinxSuiteToolkit,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const PAGE_SIZE = 20;

const isSuiteCaller = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  return (
    thread !== undefined &&
    (suiteThreadRole(thread.threadId) !== undefined ||
      suiteV2ThreadRole(thread.threadId) !== undefined)
  );
});

const resolveContext = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* invalid("This tool requires a Linx thread.");
  }
  if (suiteV2ThreadRole(scope.thread.threadId) !== undefined) {
    const policy = yield* Effect.serviceOption(SuiteV2ExecutionPolicy);
    if (Option.isNone(policy)) return yield* invalid("The Suite thread identity is unavailable.");
    yield* policy.value
      .validateCaller(scope.thread.threadId, scope.thread.providerInstanceId)
      .pipe(Effect.mapError(() => invalid("The Suite thread identity is unavailable.")));
  } else if (suiteThreadRole(scope.thread.threadId) !== undefined) {
    const policy = yield* Effect.serviceOption(SuiteExecutionPolicy);
    if (Option.isNone(policy)) return yield* invalid("The Suite thread identity is unavailable.");
    yield* policy.value
      .validateCaller(scope.thread.threadId, scope.thread.providerInstanceId)
      .pipe(Effect.mapError(() => invalid("The Suite thread identity is unavailable.")));
  }
  const bindings = yield* ThreadBindingRepository.ThreadBindingRepository;
  const binding = yield* bindings
    .getBinding(scope.thread.threadId)
    .pipe(Effect.mapError(() => invalid("The Linx thread binding could not be read.")));
  if (binding === null) {
    return yield* invalid("This thread has no Linx expert binding.");
  }
  const snapshots = yield* ExpertSnapshotService.ExpertSnapshotService;
  const snapshot = yield* snapshots
    .getById(binding.snapshotId)
    .pipe(
      Effect.mapError((error) =>
        error._tag === "LinxSnapshotIntegrityError"
          ? invalid("The Linx expert snapshot failed its integrity check.")
          : invalid("The Linx expert snapshot could not be read."),
      ),
    );
  if (snapshot === null) {
    return yield* invalid("The Linx expert snapshot no longer exists.");
  }
  return snapshot satisfies LinxExpertSnapshot;
});

const suiteReferenceCaller = Effect.gen(function* () {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const policy = yield* Effect.serviceOption(SuiteV2ExecutionPolicy);
  if (
    thread === undefined ||
    suiteV2ThreadRole(thread.threadId) === undefined ||
    Option.isNone(policy)
  )
    return yield* invalid("The Suite reference is unavailable.");
  return { thread, policy: policy.value };
});

const boundSkills = Effect.fn("linx.boundSkills")(function* (snapshot: LinxExpertSnapshot) {
  if (snapshot.assemblyHash === undefined) return snapshot.skillSelection;
  const skills = yield* SkillPackageService.SkillPackageService;
  return yield* skills
    .frozenNodes(snapshot.assemblyHash)
    .pipe(Effect.mapError(() => invalid("The frozen skill assembly could not be verified.")));
});

interface SkillMatch {
  readonly packageId: string;
  readonly revision: number;
  readonly name: string;
  readonly version: string;
  readonly path: string;
  readonly sha256: string;
}

const legacySearchPackage = Effect.fn("linx.legacySearchPackage")(function* (
  choice: LinxExpertSnapshot["skillSelection"][number],
) {
  const skills = yield* SkillPackageService.SkillPackageService;
  const installed = yield* skills.get(choice.packageId, choice.revision);
  const revision = installed?.revisions.find((entry) => entry.revision === choice.revision);
  if (installed === null || revision === undefined || revision.contentHash !== choice.contentHash) {
    return yield* invalid("A selected skill package is missing or its hash changed.");
  }
  const files = yield* skills.filesFor(choice.packageId, choice.revision, choice.contentHash);
  return { name: installed.name, version: revision.version, entryPath: revision.entryPath, files };
});

const searchSkills = Effect.fn("linx.skillSearch")(function* (input: {
  readonly query: string;
  readonly cursor?: string;
}) {
  const query = input.query.trim();
  if (query.length === 0 || query.length > 128) {
    return yield* invalid("The skill search query must be between 1 and 128 characters.");
  }
  const offsetText = input.cursor === undefined || input.cursor === "" ? "0" : input.cursor;
  if (!/^\d{1,6}$/.test(offsetText)) {
    return yield* invalid("The skill search cursor is invalid.");
  }
  const offset = Number(offsetText);
  const snapshot = yield* resolveContext;
  const skills = yield* SkillPackageService.SkillPackageService;
  const needle = query.toLowerCase();
  const matches = new Map<
    string,
    { match: SkillMatch; verify?: (path: string) => Effect.Effect<void, LinxSkillIntegrityError> }
  >();
  const selection = yield* boundSkills(snapshot);
  for (const choice of selection) {
    const frozen = snapshot.assemblyHash !== undefined;
    const invalidPackage = Effect.mapError(() =>
      invalid("A selected skill package is missing or its hash changed."),
    );
    const pkg = frozen
      ? yield* skills.frozenPackage(choice).pipe(invalidPackage)
      : yield* legacySearchPackage(choice).pipe(invalidPackage);
    const packageMatches =
      pkg.name.toLowerCase().includes(needle) ||
      pkg.version.toLowerCase().includes(needle) ||
      choice.packageId.toLowerCase().includes(needle);
    for (const file of pkg.files) {
      const entryMatch = packageMatches && file.path === pkg.entryPath;
      if (
        !entryMatch &&
        ((!frozen && packageMatches) || !file.path.toLowerCase().includes(needle))
      ) {
        continue;
      }
      matches.set(`${choice.packageId}\0${file.path}`, {
        match: {
          packageId: choice.packageId,
          revision: choice.revision,
          name: pkg.name,
          version: pkg.version,
          path: file.path,
          sha256: file.sha256,
        },
        ...("verifyFile" in pkg ? { verify: pkg.verifyFile } : {}),
      });
    }
  }
  const ordered = [...matches.values()].sort(
    ({ match: left }, { match: right }) =>
      left.packageId.localeCompare(right.packageId) || left.path.localeCompare(right.path),
  );
  const page = yield* Effect.forEach(
    ordered.slice(offset, offset + PAGE_SIZE),
    ({ match, verify }) =>
      (verify?.(match.path) ?? Effect.void).pipe(
        Effect.mapError(() => invalid("A selected skill file is missing or its hash changed.")),
        Effect.as(match),
      ),
  );
  const next = offset + PAGE_SIZE < ordered.length ? String(offset + PAGE_SIZE) : null;
  return { matches: page, nextCursor: next };
});

const readSkill = Effect.fn("linx.skillRead")(function* (input: {
  readonly packageId: string;
  readonly path?: string;
}) {
  const snapshot = yield* resolveContext;
  const selection = yield* boundSkills(snapshot);
  const choice = selection.find((entry) => entry.packageId === input.packageId);
  if (choice === undefined) {
    return yield* invalid("This skill package is not selected by the thread's expert snapshot.");
  }
  const skills = yield* SkillPackageService.SkillPackageService;
  const file = yield* skills
    .readFile({
      packageId: choice.packageId,
      revision: choice.revision,
      contentHash: choice.contentHash,
      verifyFrozen: snapshot.assemblyHash !== undefined,
      ...(input.path === undefined ? {} : { relativePath: input.path }),
    })
    .pipe(
      Effect.mapError((error) => {
        if (error._tag === "LinxDependencyMissingError") {
          if (error.category === "file-not-in-package")
            return invalid("The skill file is not in the selected package.");
          if (error.category === "not-text")
            return invalid("Skill text must be UTF-8 without NUL bytes.");
          if (error.category === "file-too-large-to-read")
            return invalid("The skill file exceeds the 262144-byte text limit.");
        }
        if (error._tag === "SqlError" || error._tag === "LinxStorageError")
          return invalid("The skill file could not be read.");
        return invalid("The selected skill file failed integrity verification.");
      }),
    );
  return {
    packageId: choice.packageId,
    revision: choice.revision,
    path: file.path,
    content: file.content,
    sha256: file.sha256,
    bytes: file.bytes,
  };
});

export const layer = McpToolAccess.toLayer(LinxExpertContextToolkit, {
  linx_expert_context: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const snapshot = yield* resolveContext;
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      let suiteReferences;
      if (thread !== undefined && suiteV2ThreadRole(thread.threadId) !== undefined) {
        const policy = yield* Effect.serviceOption(SuiteV2ExecutionPolicy);
        if (Option.isNone(policy))
          return yield* invalid("The Suite thread identity is unavailable.");
        suiteReferences = yield* policy.value
          .listReferences(thread.threadId, thread.providerInstanceId)
          .pipe(Effect.mapError(() => invalid("The Suite thread identity is unavailable.")));
      }
      return {
        ...(suiteReferences === undefined ? {} : { suiteReferences }),
        snapshotId: snapshot.snapshotId,
        expertId: snapshot.expertId,
        revision: snapshot.revision,
        contentHash: snapshot.contentHash,
        persona: snapshot.persona,
        ...(snapshot.schemaVersion === 2
          ? {
              roleType: snapshot.configuration.roleType,
              instructions: snapshot.configuration.instructions,
              assemblyHash: snapshot.assemblyHash,
            }
          : {}),
        references:
          snapshot.schemaVersion === 2
            ? snapshot.references.map(({ name, sha256 }) => ({ name, sha256 }))
            : snapshot.references,
        skillSelection: yield* boundSkills(snapshot),
        mcpGrants: snapshot.mcpGrants,
      };
    }),
  ),
  linx_reference_read: McpToolAccess.readsAsCaller(({ name, source }) =>
    Effect.gen(function* () {
      if (source === "suite") {
        const { thread, policy } = yield* suiteReferenceCaller;
        const { sha256, content } = yield* policy
          .readReference(thread.threadId, thread.providerInstanceId, name)
          .pipe(Effect.mapError(() => invalid("The Suite reference is unavailable.")));
        return { name, sha256, content };
      }
      const snapshot = yield* resolveContext;
      if (snapshot.schemaVersion !== 2)
        return yield* invalid("This Expert snapshot has no pinned v2 references.");
      const reference = snapshot.references.find((entry) => entry.name === name);
      if (reference === undefined)
        return yield* invalid("This reference is not pinned to the Expert snapshot.");
      const store = yield* LinxResourceStore;
      const content = yield* readExpertReference(store, reference).pipe(
        Effect.mapError(() =>
          invalid(
            `Reference ${JSON.stringify(name)} (${reference.sha256}) could not be verified as pinned text.`,
          ),
        ),
      );
      return { name, sha256: reference.sha256, content };
    }),
  ),
  linx_list_context_refs: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { thread, policy } = yield* suiteReferenceCaller;
      const refs = yield* policy
        .listRunReferences(thread.threadId, thread.providerInstanceId)
        .pipe(Effect.mapError(() => invalid("The Suite reference catalog is unavailable.")));
      return { refs };
    }),
  ),
  linx_read_context_ref: McpToolAccess.readsAsCaller(({ refId, version }) =>
    Effect.gen(function* () {
      const { thread, policy } = yield* suiteReferenceCaller;
      return yield* policy
        .readReference(thread.threadId, thread.providerInstanceId, refId, version)
        .pipe(Effect.mapError(() => invalid("The Suite reference is unavailable.")));
    }),
  ),
});

const suiteArtifactFailure = (error: LinxFailure) =>
  new OrchestratorMcpFailure({
    code: error.code === "forbidden" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const activeSuiteArtifactCaller = Effect.gen(function* () {
  const { thread, policy } = yield* suiteReferenceCaller;
  return yield* policy
    .activeCaller(thread.threadId, thread.providerInstanceId)
    .pipe(Effect.mapError(() => invalid("An active bound Suite run is required.")));
});

const suiteDraftStore = Effect.gen(function* () {
  const drafts = yield* Effect.serviceOption(SuiteDraftStore);
  if (Option.isNone(drafts)) return yield* invalid("Suite draft staging is unavailable.");
  return drafts.value;
});

const suiteReviewCaller = Effect.gen(function* () {
  const caller = yield* activeSuiteArtifactCaller;
  const artifacts = yield* Effect.serviceOption(SuiteArtifactService);
  if (Option.isNone(artifacts)) return yield* invalid("Suite review is unavailable.");
  const reviewer = {
    actor: caller.actor.actor,
    memberKey: caller.memberKey,
    expertId: caller.expertId,
    threadId: caller.thread.id,
    runId: caller.runId,
  } satisfies SuiteGateReviewer;
  const canReview = (reviewer: SuiteGateReviewer) =>
    artifacts.value.canReview(caller.context, reviewer);
  return {
    caller,
    reviewer,
    canReview,
    canReviewProject: yield* canReview(reviewer),
  };
});

const suiteGateStore = Effect.gen(function* () {
  const gates = yield* Effect.serviceOption(SuiteGateStore);
  if (Option.isNone(gates)) return yield* invalid("Suite review is unavailable.");
  return gates.value;
});

export const artifactLayer = McpToolAccess.toLayer(LinxSuiteArtifactToolkit, {
  linx_write_worktree_file: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { verifiedWorktree } = yield* activeSuiteArtifactCaller;
      const workspace = yield* Effect.serviceOption(WorkspaceFileSystem);
      if (verifiedWorktree === undefined || Option.isNone(workspace)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Workspace writes require a verified private Suite worktree.",
        });
      }
      if (
        !isSuiteWorktreeFile(input.relativePath) ||
        !input.contents.isWellFormed() ||
        input.contents.includes("\0") ||
        Buffer.byteLength(input.contents, "utf8") > SUITE_DRAFT_MAX_BYTES
      ) {
        return yield* invalid("Choose an ordinary worktree file and UTF-8 text up to 256 KiB.");
      }
      const { relativePath, sha256, byteLength } = yield* workspace.value
        .writeFile({
          ...input,
          cwd: verifiedWorktree.root,
          canonicalOnly: true,
          maxBytes: SUITE_DRAFT_MAX_BYTES,
        })
        .pipe(
          Effect.mapError((error) =>
            invalid(
              error._tag === "WorkspaceFileRevisionConflictError" ||
                error._tag === "WorkspaceFileAlreadyExistsError"
                ? "The worktree file already exists or its revision changed."
                : "The private worktree file could not be written.",
            ),
          ),
        );
      if (sha256 === undefined || byteLength === undefined) {
        return yield* invalid("The private worktree file revision is unavailable.");
      }
      return { relativePath, sha256, byteLength };
    }),
  ),
  linx_stage_draft: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { context, actor, memberKey, thread, runId, verifiedWorktree } =
        yield* activeSuiteArtifactCaller;
      const drafts = yield* suiteDraftStore;
      return yield* drafts
        .stage(
          {
            context,
            actor,
            memberKey,
            threadId: thread.id,
            runId,
            ...(verifiedWorktree && { verifiedWorktree }),
          },
          input,
        )
        .pipe(Effect.mapError(suiteArtifactFailure));
    }),
  ),
  linx_read_draft: McpToolAccess.readsAsCaller(({ draftId }) =>
    Effect.gen(function* () {
      const { context, actor, memberKey, thread } = yield* activeSuiteArtifactCaller;
      const drafts = yield* suiteDraftStore;
      const draft = yield* drafts
        .read(draftId, {
          context,
          actor,
          access: { kind: "producer", threadId: thread.id },
        })
        .pipe(
          Effect.catchIf(
            (error) => error.code === "not_found",
            () =>
              Effect.gen(function* () {
                const { canReviewProject } = yield* suiteReviewCaller;
                return yield* drafts
                  .read(draftId, {
                    context,
                    actor,
                    access: { kind: "review", memberKey, canReviewProject },
                  })
                  .pipe(Effect.mapError(suiteArtifactFailure));
              }),
          ),
          Effect.mapError((error) => ("_tag" in error ? error : suiteArtifactFailure(error))),
        );
      const { title, sha256, byteLength, content } = draft;
      return { draftId, title, sha256, byteLength, content };
    }),
  ),
  linx_issue_gate_receipt: McpToolAccess.actsAsCaller(({ draftIds, ...input }) =>
    Effect.gen(function* () {
      const { caller, reviewer, canReview, canReviewProject } = yield* suiteReviewCaller;
      if (!canReviewProject) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Current project review authorization is required.",
        });
      }
      const drafts = yield* suiteDraftStore;
      const gates = yield* suiteGateStore;
      const { context, actor, memberKey } = caller;
      const targets = yield* Effect.forEach(draftIds, (draftId) =>
        drafts
          .read(draftId, {
            context,
            actor,
            access: { kind: "review", memberKey, canReviewProject },
          })
          .pipe(Effect.map(draftGateTarget), Effect.mapError(suiteArtifactFailure)),
      );
      return yield* gates
        .issue({ ...input, context, reviewer, targets, canReview, canReviewProject })
        .pipe(Effect.mapError(suiteArtifactFailure));
    }),
  ),
  linx_revoke_gate_receipt: McpToolAccess.actsAsCaller(({ receiptId }) =>
    Effect.gen(function* () {
      const { caller, reviewer, canReviewProject } = yield* suiteReviewCaller;
      const gates = yield* suiteGateStore;
      yield* gates
        .revoke({ context: caller.context, reviewer, receiptId, canReviewProject })
        .pipe(Effect.mapError(suiteArtifactFailure));
      return { revoked: true as const };
    }),
  ),
});

export const skillLayer = McpToolAccess.toLayer(LinxSkillToolkit, {
  linx_skill_search: McpToolAccess.readsAsCaller((input) => searchSkills(input)),
  linx_skill_read: McpToolAccess.readsAsCaller((input) => readSkill(input)),
});

const schemaValidators = new Map<string, (data: unknown) => boolean>();
const ajv = new Ajv({ allErrors: false, strict: false, allowUnionTypes: true });

const validatorFor = (schemaHash: string, schema: unknown) => {
  const cached = schemaValidators.get(schemaHash);
  if (cached !== undefined) return cached;
  const compiled = ajv.compile(schema as object);
  const validate = (data: unknown) => compiled(data) === true;
  schemaValidators.set(schemaHash, validate);
  return validate;
};

type SnapshotMcpGrant = LinxExpertSnapshot["mcpGrants"][number];

const privateMcpCredential = Effect.fn("linx.privateMcpCredential")(function* (
  resolved: McpConnectionService.ResolvedMcpConnection,
) {
  if (resolved.authKind !== "bearer") return undefined;
  if (resolved.secretRef === null)
    return yield* invalid("The MCP credential reference is missing.");
  const secrets = yield* SecretStore.SecretStore;
  const value = yield* secrets
    .resolve(resolved.secretRef)
    .pipe(Effect.mapError(() => invalid("The MCP credential could not be read.")));
  if (value === null) return yield* invalid("The MCP credential is no longer available.");
  return value;
});

const credentialPresent = (value: unknown, token: string | undefined): boolean => {
  if (token === undefined) return false;
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string" && item.includes(token)) return true;
    if (item !== null && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) {
        if (key.includes(token)) return true;
        pending.push(child);
      }
    }
  }
  return false;
};

const effectivePolicy = Effect.fn("linx.effectiveMcpPolicy")(function* (grant: SnapshotMcpGrant) {
  const connections = yield* McpConnectionService.McpConnectionService;
  const policy = yield* connections
    .resolveEffectiveGrant(grant.connectionId, grant.revision)
    .pipe(Effect.mapError(() => invalid("The granted MCP connection could not be read.")));
  if (policy === null) {
    return yield* invalid("The granted MCP connection is unavailable or its approval changed.");
  }
  return policy;
});

const confirmEffectivePolicy = Effect.fn("linx.confirmEffectiveMcpPolicy")(function* (
  grant: SnapshotMcpGrant,
  original: McpConnectionService.EffectiveMcpGrant,
) {
  const refreshed = yield* effectivePolicy(grant);
  if (
    refreshed.policyRevision !== original.policyRevision ||
    refreshed.revokedGeneration !== original.revokedGeneration
  ) {
    return yield* invalid(
      "The MCP connection approval changed while preparing or running the call.",
    );
  }
});

const verifiedMcpTools = Effect.fn("linx.verifiedMcpTools")(function* (
  grant: SnapshotMcpGrant,
  suite: boolean,
  requestedTool?: string,
) {
  const policy = yield* effectivePolicy(grant);
  const approved = policy.tools.filter(
    (tool) =>
      grant.tools.includes(tool.name) && (!suite || policy.readOnlyTools.includes(tool.name)),
  );
  if (requestedTool !== undefined && !approved.some((tool) => tool.name === requestedTool)) {
    return yield* invalid(
      "The MCP tool is unavailable or no longer approved in the current connection.",
    );
  }
  if (approved.length === 0) {
    return { policy, bearerToken: undefined, tools: [], sessionId: null };
  }
  const bearerToken = yield* privateMcpCredential(policy);
  yield* confirmEffectivePolicy(grant, policy);
  const client = yield* ExternalMcpClient.ExternalMcpClient;
  const live = yield* client
    .listVerifiedTools(policy.endpoint, bearerToken)
    .pipe(Effect.mapError(() => invalid("The MCP tool catalog is currently unavailable.")));
  yield* confirmEffectivePolicy(grant, policy);
  const matching = live.tools.filter((tool) =>
    approved.some((item) => item.name === tool.name && item.schemaHash === tool.schemaHash),
  );
  if (requestedTool !== undefined && !matching.some((tool) => tool.name === requestedTool)) {
    return yield* invalid(
      "The MCP tool is missing or its live schema no longer matches the approval.",
    );
  }
  return { policy, bearerToken, tools: matching, sessionId: live.sessionId };
});

const listMcpTools = Effect.gen(function* () {
  const snapshot = yield* resolveContext;
  const suite = yield* isSuiteCaller;
  const connections = yield* McpConnectionService.McpConnectionService;
  const result: Array<{
    connectionId: string;
    name: string;
    tools: Array<{ name: string; description: string }>;
  }> = [];
  for (const grant of snapshot.mcpGrants) {
    if (snapshot.schemaVersion === 2) {
      const outcome = yield* Effect.result(verifiedMcpTools(grant, suite));
      if (outcome._tag === "Failure") continue;
      const { policy, bearerToken, tools } = outcome.success;
      const sanitized = tools
        .map(({ name, description }) => ({ name, description }))
        .filter((tool) => !credentialPresent(tool, bearerToken));
      if (sanitized.length > 0 && !credentialPresent(policy.name, bearerToken)) {
        result.push({ connectionId: grant.connectionId, name: policy.name, tools: sanitized });
      }
      continue;
    }
    const resolved = yield* connections
      .resolveRevision(grant.connectionId, grant.revision)
      .pipe(Effect.mapError(() => invalid("The granted MCP connection could not be read.")));
    if (resolved === null) {
      return yield* invalid("A granted MCP connection no longer exists at its frozen revision.");
    }
    if (resolved.disabled) {
      return yield* invalid("A granted MCP connection has been disabled.");
    }
    const allowed = resolved.tools.filter((tool) => grant.tools.includes(tool.name));
    if (allowed.length !== grant.tools.length) {
      return yield* invalid("A granted MCP tool no longer exists in the frozen connection.");
    }
    const permitted = suite
      ? allowed.filter((tool) => resolved.readOnlyTools.includes(tool.name))
      : allowed;
    if (permitted.length === 0) continue;
    result.push({
      connectionId: resolved.connectionId,
      name: resolved.name,
      tools: permitted.map((tool) => ({ name: tool.name, description: tool.description })),
    });
  }
  return { connections: result };
});

const callMcpTool = Effect.fn("linx.mcpCall")(function* (input: {
  readonly connectionId: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
}) {
  const snapshot = yield* resolveContext;
  const suite = yield* isSuiteCaller;
  const grant = snapshot.mcpGrants.find((entry) => entry.connectionId === input.connectionId);
  if (grant === undefined) {
    return yield* invalid("This MCP connection is not granted to the thread's expert snapshot.");
  }
  if (!grant.tools.includes(input.tool)) {
    return yield* invalid("This MCP tool is not granted to the thread's expert snapshot.");
  }
  const connections = yield* McpConnectionService.McpConnectionService;
  const access =
    snapshot.schemaVersion === 2 ? yield* verifiedMcpTools(grant, suite, input.tool) : undefined;
  const resolved =
    access?.policy ??
    (yield* connections
      .resolveRevision(grant.connectionId, grant.revision)
      .pipe(Effect.mapError(() => invalid("The granted MCP connection could not be read."))));
  if (resolved === null) {
    return yield* invalid("The granted MCP connection no longer exists at its frozen revision.");
  }
  if (resolved.disabled) {
    return yield* invalid("The granted MCP connection has been disabled.");
  }
  if (suite && !resolved.readOnlyTools.includes(input.tool)) {
    return yield* invalid("This tool is not approved for read-only Suite access.");
  }
  const tool = (access?.tools ?? resolved.tools).find((entry) => entry.name === input.tool);
  if (tool === undefined) {
    return yield* invalid("The MCP tool no longer exists in the frozen connection.");
  }
  const validate = yield* Effect.try({
    try: () => validatorFor(tool.schemaHash, tool.inputSchema),
    catch: () => invalid("The MCP tool schema is not usable."),
  });
  if (!validate(input.arguments)) {
    return yield* invalid("The MCP tool arguments do not match the approved schema.");
  }
  const bearerToken =
    access === undefined ? yield* privateMcpCredential(resolved) : access.bearerToken;
  const client = yield* ExternalMcpClient.ExternalMcpClient;
  const result = yield* client
    .callTool({
      endpoint: resolved.endpoint,
      tool: tool.name,
      arguments: input.arguments,
      ...(bearerToken === undefined ? {} : { bearerToken }),
      ...(access === undefined
        ? {}
        : {
            verified: {
              sessionId: access.sessionId,
              authorize: confirmEffectivePolicy(grant, access.policy).pipe(
                Effect.provideService(McpConnectionService.McpConnectionService, connections),
                Effect.mapError(
                  () =>
                    new LinxMcpTransportError({
                      endpoint: resolved.endpoint,
                      category: "approval-changed",
                    }),
                ),
              ),
            },
          }),
    })
    .pipe(
      Effect.mapError((error) => {
        if (error.category === "approval-changed") {
          return invalid("The MCP connection approval changed before the call.");
        }
        if (error.category === "unauthorized")
          return invalid("The MCP endpoint rejected the request.");
        return invalid("The MCP endpoint could not complete the call.");
      }),
    );
  if (access !== undefined) {
    yield* confirmEffectivePolicy(grant, access.policy);
  } else {
    const stillAllowed = yield* connections
      .resolveRevision(grant.connectionId, grant.revision)
      .pipe(Effect.mapError(() => invalid("The granted MCP connection could not be re-read.")));
    if (
      stillAllowed === null ||
      stillAllowed.disabled ||
      (suite && !stillAllowed.readOnlyTools.includes(input.tool))
    ) {
      return yield* invalid("The MCP connection was revoked while the call was running.");
    }
  }
  if (
    credentialPresent(tool.name, bearerToken) ||
    credentialPresent(result.text, bearerToken) ||
    credentialPresent(result.structuredContent, bearerToken)
  ) {
    return yield* invalid("The MCP result contained a credential and was discarded.");
  }
  return {
    connectionId: resolved.connectionId,
    tool: tool.name,
    text: result.text,
    structuredContent: result.structuredContent,
    isError: result.isError,
  };
});

export const mcpLayer = McpToolAccess.toLayer(LinxMcpToolkit, {
  linx_mcp_list_tools: McpToolAccess.readsAsCaller(() => listMcpTools),
  linx_mcp_call: McpToolAccess.readsAsCaller((input) => callMcpTool(input)),
});

const toMcpFailure = (error: {
  readonly code: string;
  readonly message: string;
}): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code:
      error.code === "invalid_request" || error.code === "not_found"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

const suiteMembers = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* invalid("This tool requires a Linx thread.");
  }
  if (suiteV2ThreadRole(scope.thread.threadId) === "coordinator-root") {
    const { thread, policy } = yield* suiteReferenceCaller;
    const caller = yield* policy
      .activeCaller(thread.threadId, thread.providerInstanceId)
      .pipe(Effect.mapError(() => invalid("The Suite seat is unavailable.")));
    const { specialists } = caller.context.snapshot.configuration;
    return {
      members: caller.context.snapshot.resolvedSeats.flatMap((seat) => {
        const member = specialists.find(
          (entry) => entry.memberKey === seat.memberKey && entry.enabled,
        );
        return member === undefined
          ? []
          : [
              {
                memberKey: seat.memberKey,
                title: member.title,
                expertId: seat.expertId,
                revision: seat.revision,
                snapshotId: seat.snapshotId,
              },
            ];
      }),
    };
  }
  const delegations = yield* SuiteDelegationService.SuiteDelegationService;
  const members = yield* delegations
    .members(scope.thread.threadId)
    .pipe(Effect.mapError(toMcpFailure));
  return {
    members: members.map((member) => ({
      memberKey: member.memberKey,
      title: member.title,
      expertId: member.expertId,
      revision: member.revision,
      snapshotId: member.snapshotId,
    })),
  };
});

const suiteDelegate = Effect.fn("linx.suiteDelegate")(function* (input: LinxSuiteDelegateInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    scope.thread === undefined ||
    scope.client !== undefined ||
    !scope.capabilities.has("orchestration")
  ) {
    return yield* invalid("This tool requires an authorized Suite Lead thread.");
  }
  if (suiteV2ThreadRole(scope.thread.threadId) === "coordinator-root") {
    const service = yield* Effect.serviceOption(SuiteV2DelegationService);
    if (Option.isNone(service)) return yield* invalid("The Suite delegation is unavailable.");
    return yield* service.value.delegate(scope, input).pipe(Effect.mapError(toMcpFailure));
  }
  if (input.references !== undefined || input.gateReceiptIds !== undefined) {
    return yield* invalid("This Suite does not support authorized handoff references.");
  }
  const delegations = yield* SuiteDelegationService.SuiteDelegationService;
  const recovery = yield* SuiteDelegationRecovery;
  const orchestrator = yield* OrchestratorMcpService;
  const request = { ...input, parentThreadId: scope.thread.threadId };
  const load = delegations.find(request).pipe(Effect.mapError(toMcpFailure));
  let reservation = yield* load;

  // Old requests may be looked up from the same authenticated parent thread,
  // but only the Run that originally reserved an intent may submit it.
  if (reservation?.state === "pending") {
    yield* recovery.reconcileKey(reservation.key).pipe(Effect.mapError(toMcpFailure));
    reservation = yield* load;
  }
  if (reservation?.taskId != null) {
    return { memberKey: reservation.memberKey, taskId: reservation.taskId };
  }
  if (reservation?.state === "failed") {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "This Suite delegation was not accepted and will not be started.",
    });
  }

  if (reservation === null || reservation.canSubmit) {
    const parentRunId = yield* orchestrator.resolveSuiteParentRun(scope);
    if (reservation === null) {
      yield* recovery.reconcile(scope.thread.threadId).pipe(Effect.mapError(toMcpFailure));
      reservation = yield* delegations
        .prepare({ ...request, parentRunId })
        .pipe(Effect.mapError(toMcpFailure));
    }
    const prepared = yield* delegations
      .claimSubmission(reservation.key, parentRunId)
      .pipe(Effect.mapError(toMcpFailure));
    if (prepared !== null) {
      const outcome = yield* orchestrator
        .delegateTaskWithCommand(
          scope,
          prepared.nativeInput,
          prepared.commandId,
          prepared.parentRunId,
        )
        .pipe(
          Effect.provideService(
            SuiteDelegationService.SuiteDelegationSubmissionLease,
            prepared.token,
          ),
          Effect.result,
        );
      yield* recovery
        .reconcileSubmission(prepared, outcome._tag === "Failure")
        .pipe(Effect.mapError(toMcpFailure));
    }
    reservation = yield* load;
    if (reservation?.taskId != null) {
      return { memberKey: reservation.memberKey, taskId: reservation.taskId };
    }
  }

  return yield* new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      reservation?.state === "failed"
        ? "This Suite delegation was not accepted and will not be started."
        : "The Suite delegation has no confirmed task yet. Retry with the same clientRequestId to recover its outcome.",
  });
});

export const suiteLayer = McpToolAccess.toLayer(LinxSuiteToolkit, {
  linx_suite_members: McpToolAccess.readsAsCaller(() => suiteMembers),
  linx_suite_delegate: McpToolAccess.actsAsCaller((input) => suiteDelegate(input)),
  linx_list_handoff_drafts: McpToolAccess.readsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const { thread, policy } = yield* suiteReferenceCaller;
      const caller = yield* policy
        .activeCaller(thread.threadId, thread.providerInstanceId)
        .pipe(Effect.mapError(() => invalid("The Suite seat is unavailable.")));
      const service = yield* Effect.serviceOption(SuiteV2DelegationService);
      if (Option.isNone(service)) return yield* invalid("The Suite delegation is unavailable.");
      const drafts = yield* service.value
        .listHandoffDrafts(caller, taskId)
        .pipe(Effect.mapError(toMcpFailure));
      return { drafts };
    }),
  ),
  linx_record_handoff: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { thread, policy } = yield* suiteReferenceCaller;
      const caller = yield* policy
        .activeCaller(thread.threadId, thread.providerInstanceId)
        .pipe(Effect.mapError(() => invalid("The Suite seat is unavailable.")));
      const service = yield* Effect.serviceOption(SuiteV2DelegationService);
      if (Option.isNone(service)) return yield* invalid("The Suite delegation is unavailable.");
      return yield* service.value.recordHandoff(caller, input).pipe(Effect.mapError(toMcpFailure));
    }),
  ),
});
