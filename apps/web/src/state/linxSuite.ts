import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { request } from "@t3tools/client-runtime/rpc";
import {
  WS_METHODS,
  type LinxSuiteContextStateInput,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { linxSuiteContextState, suiteContextCloseReceipt } from "./linx";

const workspaceRevision = Atom.make(0);

export function refreshSuiteWorkspaceCatalogs(registry: AtomRegistry.AtomRegistry): void {
  registry.set(workspaceRevision, registry.get(workspaceRevision) + 1);
}

export const expertModelPreview = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:expert-model-preview",
  tag: WS_METHODS.linxExpertPreviewModels,
  staleTimeMs: 0,
  refreshTrigger: () => workspaceRevision,
});

export const suiteWorkspaceCatalog = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:suite-workspaces",
  tag: WS_METHODS.linxSuitesWorkspaceCatalog,
  refreshTrigger: () => workspaceRevision,
  staleTimeMs: 0,
  // Context draining and delegated seats can finish without a foreground thread update.
  refreshIntervalMs: 10_000,
});

/** One stable subscription per visible project, including Home's multi-environment scope. */
export const suiteWorkspaceCatalogs = Atom.family((projectRefsJson: string) => {
  const refs = JSON.parse(projectRefsJson) as readonly (ScopedProjectRef & {
    readonly nextSession?: boolean;
    readonly scratch?: boolean;
  })[];
  return Atom.make((get) =>
    refs.flatMap((ref) => {
      const result = get(
        suiteWorkspaceCatalog({
          environmentId: ref.environmentId,
          input: {
            projectId: ref.projectId,
            ...(ref.nextSession
              ? {
                  sessionProtocol: 1 as const,
                  scope: ref.scratch
                    ? ({ kind: "scratch" } as const)
                    : ({ kind: "project" } as const),
                }
              : {}),
          },
        }),
      );
      const catalog = AsyncResult.getOrElse(result, () => null);
      return catalog?.enabled ? [{ ...ref, catalog }] : [];
    }),
  );
});

export const openSuiteContext = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:open-suite-context",
  tag: WS_METHODS.linxSuitesOpenContext,
  onSuccess: (_target, registry) => Effect.sync(() => refreshSuiteWorkspaceCatalogs(registry)),
});

export const openSuiteMember = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:open-suite-member",
  tag: WS_METHODS.linxSuitesOpenMember,
  onSuccess: (_target, registry) => Effect.sync(() => refreshSuiteWorkspaceCatalogs(registry)),
});

export const previewSuiteContextClose = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:preview-suite-context-close",
  execute: (input: LinxSuiteContextStateInput) =>
    request(WS_METHODS.linxSuitesGetContextState, { ...input, includePending: true }),
});

export const closeSuiteContext = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:close-suite-context",
  tag: WS_METHODS.linxSuitesCloseContext,
  onSuccess: ({ environmentId, input }, registry, state) =>
    Effect.sync(() => {
      registry.set(suiteContextCloseReceipt(environmentId, input.suiteContextId), state);
      registry.refresh(linxSuiteContextState({ environmentId, input }));
      refreshSuiteWorkspaceCatalogs(registry);
    }),
});

// Recheck live access while the skill menu is open, even after the provider lock is final.
export const linxFrozenSkills = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:frozen-skills",
  tag: WS_METHODS.linxThreadsGetBinding,
  staleTimeMs: 0,
  refreshIntervalMs: 5000,
});

export const suiteDraftReview = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:review-draft",
  tag: WS_METHODS.linxSuitesReviewDraft,
  staleTimeMs: 0,
  refreshIntervalMs: 10_000,
});

export const confirmSuiteDecision = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:confirm-decision",
  tag: WS_METHODS.linxSuitesConfirmDecisionOwner,
});

export const publishSuiteArtifact = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:publish-artifact",
  tag: WS_METHODS.linxSuitesPublishArtifact,
  onSuccess: (_target, registry) => Effect.sync(() => refreshSuiteWorkspaceCatalogs(registry)),
});
