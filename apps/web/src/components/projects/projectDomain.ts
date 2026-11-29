import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ContextMenuSource } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { useClientSettings } from "../../hooks/useSettings";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import {
  buildSidebarProjectPickerEntries,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import {
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
} from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { filterSidebarV2VisibleThreads, sortSidebarV2ProjectGroups } from "../Sidebar.logic";
import { isProjectSessionHref } from "../shell/domainNavigation";
import { domainRouteMemory } from "../shell/domainRouteMemory";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";

export function useProjectDomainData() {
  const groups = useSidebarProjectGroups();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const snapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const configsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  const ordered = sortSidebarV2ProjectGroups(groups, threads, "updated_at", delegatedUnderParent);
  return {
    groups: [
      ...ordered.filter((group) => group.pinned),
      ...ordered.filter((group) => !group.pinned),
    ],
    threads: filterSidebarV2VisibleThreads(threads, null, delegatedUnderParent),
    ready: snapshotsReady && configsReady,
  };
}

export function useProjectDomainActions() {
  const gt = useGT();
  const router = useRouter();
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const handleNewThread = useNewThreadHandler();
  const pin = useProjectPin();
  const { copyToClipboard } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Failed to copy path"),
          description: error.message,
        }),
      ),
  });
  const settingsKey = (group: SidebarProjectSnapshot) =>
    getSidebarProjectSettingsKey(group, groupingSettings, projects);
  const openSettings = (group: SidebarProjectSnapshot) =>
    void router.navigate({
      to: "/settings/projects",
      search: {
        project: settingsKey(group),
        machine: undefined,
        checkout: undefined,
      },
    });
  const newThread = (group: SidebarProjectSnapshot) =>
    void handleNewThread(scopeProjectRef(group.environmentId, group.id), {
      routeProjectKey: group.projectKey,
    });
  const copyPath = (group: SidebarProjectSnapshot) => copyToClipboard(group.workspaceRoot);
  const showMenu = async (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          ...(!group.archived ? [{ id: "new-thread", label: gt("New thread") }] : []),
          { id: "copy-path", label: gt("Copy workspace path") },
          ...(pin.canPinProjectGroup(group)
            ? [
                {
                  id: "pin",
                  label: group.pinned ? gt("Unpin project") : gt("Pin project"),
                  icon: group.pinned ? "pin-off" : "pin",
                },
              ]
            : []),
          { id: "settings", label: gt("Project settings"), icon: "settings" },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure") return;
    switch (clicked.value) {
      case "new-thread":
        newThread(group);
        break;
      case "copy-path":
        copyPath(group);
        break;
      case "pin":
        pin.toggleProjectGroupPin(group);
        break;
      case "settings":
        openSettings(group);
        break;
    }
  };
  return { ...pin, settingsKey, openSettings, newThread, copyPath, showMenu };
}

function primaryProjectTargetRef(group: SidebarProjectSnapshot) {
  const [entry] = buildSidebarProjectPickerEntries({
    groups: [group],
    preferredProjectRef: null,
  });
  const target = entry?.targetProject ?? group;
  return scopeProjectRef(target.environmentId, target.id);
}

/**
 * The project's live unsent draft, newest first, so repeated entries reuse it instead of piling
 * up. Sidebar groups can rename a scratch project's key, so a draft also belongs to the group
 * when it was stored for any of the group's member projects.
 */
export function findReusableProjectDraft(group: SidebarProjectSnapshot): DraftId | null {
  const store = useComposerDraftStore.getState();
  const memberRefs = new Set(
    group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
  );
  let newest: { readonly draftId: DraftId; readonly createdAt: string } | null = null;
  for (const [draftId, draft] of Object.entries(store.draftThreadsByThreadKey)) {
    if (draft.promotedTo) continue;
    const owned =
      draft.logicalProjectKey === group.projectKey ||
      memberRefs.has(`${draft.environmentId}:${draft.projectId}`);
    if (!owned) continue;
    if (newest === null || draft.createdAt > newest.createdAt) {
      newest = { draftId: DraftId.make(draftId), createdAt: draft.createdAt };
    }
  }
  return newest?.draftId ?? null;
}

export function projectDraftHref(projectKey: string, draftId: DraftId): string {
  return `/projects/${encodeURIComponent(projectKey)}/draft/${encodeURIComponent(draftId)}`;
}

export interface ProjectInteractionEnvironment {
  readonly resolveAliveHref: (href: string) => string | null;
  readonly navigate: (href: string) => void;
  readonly newThread: (group: SidebarProjectSnapshot) => void;
}

/**
 * Opens a project straight into a conversation: its remembered session, else the project's
 * unsent draft, else a fresh draft. Shared by the pinned rail and project-row double click.
 */
export function enterProjectInteraction(
  group: SidebarProjectSnapshot,
  environment: ProjectInteractionEnvironment,
): void {
  if (group.archived) return;
  const remembered = domainRouteMemory.getPinnedProjectHref(group.projectKey);
  if (remembered !== null) {
    const alive = environment.resolveAliveHref(remembered);
    if (alive !== null && isProjectSessionHref(alive, group.projectKey)) {
      environment.navigate(alive);
      return;
    }
  }
  const draftId = findReusableProjectDraft(group);
  if (draftId !== null) {
    environment.navigate(projectDraftHref(group.projectKey, draftId));
    return;
  }
  environment.newThread(group);
}

export function useEnterProjectInteraction(
  resolveAliveHref: (href: string) => string | null,
): (group: SidebarProjectSnapshot) => void {
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  return useStableCallback((group: SidebarProjectSnapshot) => {
    enterProjectInteraction(group, {
      resolveAliveHref,
      navigate: (href) => void router.navigate({ href }),
      newThread: (target) =>
        void handleNewThread(primaryProjectTargetRef(target), {
          routeProjectKey: target.projectKey,
        }),
    });
  });
}
