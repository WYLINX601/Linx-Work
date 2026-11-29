import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readThreadTargetProjectKey } from "../../lib/contextualThreadLocation";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { readThreadShell } from "../../state/entities";
import { resolveAliveDomainHref } from "./domainRouteLiveness";

/** Whether a remembered route still points at something the app can open right now. */
export function useResolveAliveHref(): (href: string) => string | null {
  const router = useRouter();
  const groups = useSidebarProjectGroups();
  const { isReady: environmentsReady, environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  return useStableCallback((href: string) =>
    resolveAliveDomainHref(href, {
      environmentsReady,
      environmentIds: new Set(environments.map((environment) => environment.environmentId)),
      projectExists: (key) => groups.some((group) => group.projectKey === key && !group.archived),
      threadExists: (ref, projectKey) => {
        if (!connectedIds.includes(ref.environmentId as EnvironmentId)) return false;
        const thread = readThreadShell(
          scopeThreadRef(ref.environmentId as EnvironmentId, ref.threadId as ThreadId),
        );
        return (
          thread !== null &&
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          (projectKey === null ||
            groups.some(
              (group) =>
                group.projectKey === projectKey &&
                group.memberProjectRefs.some(
                  (member) =>
                    member.environmentId === thread.environmentId &&
                    member.projectId === thread.projectId,
                ),
            ))
        );
      },
      draft: (id) => {
        const draft = useComposerDraftStore.getState().getDraftSession(id as DraftId);
        return draft
          ? {
              projectKey:
                readThreadTargetProjectKey({ kind: "draft", draftId: id as DraftId }) ??
                draft.logicalProjectKey,
              promotedTo: draft.promotedTo ?? null,
            }
          : null;
      },
      promotedDraft: (id) =>
        useComposerDraftStore.getState().getPromotedDraftRedirect(id as DraftId),
      isRegisteredPath: (path) => {
        const routeMatches = router.matchRoutes(path);
        return (
          routeMatches.length > 1 &&
          !routeMatches.some((match) => match.globalNotFound || match.status === "notFound")
        );
      },
    }),
  );
}
