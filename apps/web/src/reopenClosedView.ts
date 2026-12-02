import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";

import type { OpenPreviewMutation } from "./browser/openFileInPreview";
import type { ClosedView, ClosedViewEntry } from "./closedViewStore";
import type { PullRequestListPreferences } from "./components/pullRequest/pullRequestListPreferences";
import { confirmBlockedRightPanelDraft } from "./components/chat/rightPanelBlockedDraft";
import { openPreviewSession } from "./components/preview/openPreviewSession";
import {
  rightPanelHostRef,
  type RightPanelSurface,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

export interface ReopenOwnerState {
  environmentKnown: boolean;
  catalogReady: boolean;
  ownerExists: boolean;
  /** False only for a side chat tab whose thread is gone from the shell. */
  sideChatExists: boolean;
  shellLive: boolean;
  panel: ThreadRightPanelState;
}

export function planNextReopen(
  entries: readonly ClosedViewEntry[],
  ownerState: (entry: ClosedViewEntry) => ReopenOwnerState,
): { drop: ClosedViewEntry[]; restore: ClosedViewEntry | null } {
  const drop: ClosedViewEntry[] = [];
  for (const entry of entries) {
    const owner = ownerState(entry);
    if (!owner.environmentKnown) {
      if (!owner.catalogReady) break;
      drop.push(entry);
      continue;
    }
    if (!owner.ownerExists || !owner.sideChatExists) {
      if (owner.shellLive) continue;
      break;
    }
    const alreadyOpen =
      entry.kind === "panel-tab"
        ? owner.panel.isOpen && owner.panel.surfaces.some((s) => s.id === entry.surface.id)
        : owner.panel.surfaces.some(
            (s) => s.kind === "preview" && s.resourceId === entry.snapshot.tabId,
          );
    if (alreadyOpen) {
      drop.push(entry);
      continue;
    }
    return { drop, restore: entry };
  }
  return { drop, restore: null };
}

type PullRequestsSearchLike = Partial<PullRequestListPreferences> & {
  repository?: string;
  number?: number;
  selectedProjectId?: ProjectId | undefined;
  selectedHost?: string | undefined;
  selectedEnvironmentId?: EnvironmentId | undefined;
};

export function pullRequestsSearchForRestore<S extends PullRequestsSearchLike>(
  previous: S,
  selected: RightPanelSurface | null,
): S & PullRequestListPreferences {
  const {
    repository: _repository,
    number: _number,
    selectedProjectId: _projectId,
    selectedHost: _host,
    selectedEnvironmentId: _environmentId,
    ...filters
  } = previous;
  return {
    ...filters,
    involvement: previous.involvement ?? "all",
    state: previous.state ?? "open",
    ...(selected?.kind === "pull-request"
      ? {
          repository: selected.repository,
          number: selected.number,
          selectedProjectId: selected.projectId as ProjectId,
          ...(selected.host === undefined ? {} : { selectedHost: selected.host }),
          ...(selected.environmentId === undefined
            ? {}
            : { selectedEnvironmentId: selected.environmentId as EnvironmentId }),
        }
      : {}),
  } as S & PullRequestListPreferences;
}

export async function reopenClosedView(
  view: ClosedView,
  options: {
    openPreview: OpenPreviewMutation;
    workspaceAvailable: boolean;
    activeWorkspace?: { readonly threadRef: ScopedThreadRef; readonly cwd: string | null };
  },
): Promise<boolean> {
  const panels = useRightPanelStore.getState();
  const ref = view.threadRef;

  if (
    view.kind === "panel-tab" &&
    !options.workspaceAvailable &&
    (view.surface.kind === "files" || (view.surface.kind === "file" && !view.surface.attachment))
  )
    return false;
  if (
    view.kind === "panel-tab" &&
    view.surface.kind === "preview" &&
    view.surface.resourceId !== null
  )
    return false;

  const activeWorkspace = options.activeWorkspace;
  if (activeWorkspace !== undefined) {
    const activeHost = rightPanelHostRef(activeWorkspace.threadRef);
    const samePanel = scopedThreadKey(activeHost) === scopedThreadKey(rightPanelHostRef(ref));
    const confirmation = confirmBlockedRightPanelDraft({
      activeSurface: selectActiveRightPanelSurface(panels.byThreadKey, activeHost),
      environmentId: activeWorkspace.threadRef.environmentId,
      effectiveCwd: activeWorkspace.cwd,
      next: samePanel && view.kind === "panel-tab" ? { id: view.surface.id } : {},
    });
    if (confirmation !== null && !(await confirmation)) return false;
  }

  if (view.kind === "browser") {
    const url = view.snapshot.navStatus._tag === "Idle" ? undefined : view.snapshot.navStatus.url;
    const result = await openPreviewSession({
      openPreview: options.openPreview,
      threadRef: ref,
      ...(url === undefined ? {} : { url }),
      ...(view.snapshot.viewport === undefined ? {} : { viewport: view.snapshot.viewport }),
      ...(view.snapshot.profileId === undefined ? {} : { profileId: view.snapshot.profileId }),
      ...(view.snapshot.zoomFactor === undefined ? {} : { zoomFactor: view.snapshot.zoomFactor }),
      ...(view.snapshot.colorScheme === undefined
        ? {}
        : { colorScheme: view.snapshot.colorScheme }),
    });
    if (result._tag === "Failure") return false;
    panels.openBrowser(ref, result.value.tabId);
    return true;
  }
  const surface = view.surface;
  switch (surface.kind) {
    case "preview":
      panels.openBrowser(ref, null);
      break;
    case "file":
      if (surface.attachment) panels.openAttachment(ref, surface.attachment);
      else {
        panels.openFile(ref, surface.relativePath, surface.revealLine ?? undefined);
        if (typeof surface.folderTrail === "string") {
          panels.navigateFolder(ref, surface.id, surface.relativePath, surface.folderTrail);
        }
      }
      break;
    case "files": {
      const rootAlreadyExists = selectThreadRightPanelState(
        panels.byThreadKey,
        rightPanelHostRef(ref),
      ).surfaces.some((current) => current.kind === "files");
      panels.open(ref, "files");
      if (!rootAlreadyExists && typeof surface.folderTrail === "string") {
        panels.navigateFolder(ref, surface.id, "", surface.folderTrail);
      }
      break;
    }
    case "device":
      if (surface.target) {
        panels.openDevice(ref, surface.target);
        if (surface.title) panels.renameDevice(ref, surface.id, surface.title);
      } else panels.open(ref, "device");
      break;
    case "pull-request":
      panels.openPullRequest(ref, surface);
      break;
    case "issue":
      panels.openIssue(ref, surface);
      break;
    case "thread":
      panels.openThread(ref, surface.threadId);
      break;
    case "linked-thread":
      panels.openLinkedThread(ref, surface);
      break;
    default:
      panels.open(ref, surface.kind);
  }
  return true;
}
