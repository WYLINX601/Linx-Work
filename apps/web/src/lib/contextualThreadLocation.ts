import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useParams } from "@tanstack/react-router";
import { use } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { ThreadProjectKeyContext } from "../components/chat/backgroundThread";
import { getClientSettings } from "../hooks/useSettings";
import { readProject, readThreadShell } from "../state/entities";
import {
  buildContextualThreadLocation,
  readRouteProjectKey,
  type ThreadRouteTarget,
} from "../threadRoutes";

export function readThreadTargetProjectKey(target: ThreadRouteTarget): string | null {
  const drafts = useComposerDraftStore.getState();
  const owner =
    target.kind === "server"
      ? (readThreadShell(target.threadRef) ?? drafts.getDraftThreadByRef(target.threadRef))
      : drafts.getDraftSession(target.draftId);
  const project = owner && readProject(scopeProjectRef(owner.environmentId, owner.projectId));
  return project
    ? deriveLogicalProjectKeyFromSettings(
        project,
        selectProjectGroupingSettings(getClientSettings()),
        {
          groupScratchProjects: true,
        },
      )
    : owner && "logicalProjectKey" in owner
      ? owner.logicalProjectKey
      : null;
}

export function contextualThreadLocation(
  target: ThreadRouteTarget,
  projectKey: string | null,
  targetLogicalProjectKey?: string | null,
) {
  return buildContextualThreadLocation(
    target,
    projectKey,
    targetLogicalProjectKey === undefined && projectKey
      ? readThreadTargetProjectKey(target)
      : (targetLogicalProjectKey ?? null),
  );
}

export function useThreadRouteProjectKey() {
  const routeProjectKey = useParams({ strict: false, select: readRouteProjectKey });
  const backgroundProjectKey = use(ThreadProjectKeyContext);
  return routeProjectKey ?? backgroundProjectKey;
}

export function useContextualThreadLocation() {
  const projectKey = useThreadRouteProjectKey();
  return (target: ThreadRouteTarget, targetLogicalProjectKey?: string | null) =>
    contextualThreadLocation(target, projectKey, targetLogicalProjectKey);
}
