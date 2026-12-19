import {
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
  AuthTerminalOperateScope,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { msg, useMessages } from "gt-react";
import { agentControlledBrowserCloseConfirmation } from "../components/ChatView.logic";
import {
  flush as flushFileSaveSession,
  getFileSaveConflict,
  hasBlockedFileDraft,
  hasDiscardableBlockedFileDraft,
  hasPendingOrConflict,
  type FileSaveTarget,
} from "../components/files/fileSaveSessions";
import { toastManager } from "../components/ui/toast";
import { useClosedViewStore } from "../closedViewStore";
import { closePreviewSession } from "../components/preview/closePreviewSession";
import { useThreadTerminalActions } from "../components/terminal/useThreadTerminalActions";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { confirmTerminalClose } from "../lib/terminalCloseConfirm";
import { focusPanelTerminalAfterClose } from "../lib/terminalFocus";
import { readLocalApi } from "../localApi";
import { readThreadPreviewState, setActivePreviewTab } from "../previewStateStore";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../rightPanelStore";
import { readThreadShell, waitForThreadShellRemoval } from "../state/entities";
import { previewEnvironment } from "../state/preview";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useStableCallback } from "./useStableCallback";

const FILE_CLOSE_FLUSH_TIMEOUT_MS = 3_000;

/**
 * Closing releases preview and terminal sessions, and deletes a side chat that never ran.
 * Agent-driven browsers and terminal tabs require confirmation; a file tab with unsaved work
 * flushes first, and a revision conflict asks before closing.
 */
export function useRightPanelSurfaceClose(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly cwd: string | null;
  readonly terminalLabelsById: ReadonlyMap<string, string>;
}) {
  const m = useMessages();
  const { threadRef, cwd, terminalLabelsById } = input;
  const view = useOwnerWindow();
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const deleteThread = useAtomCommand(threadEnvironment.delete, "side chat delete");
  const canOperatePreview = useEnvironmentScope(
    threadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const terminalActions = useThreadTerminalActions(threadRef);
  const storeCloseTerminal = useTerminalUiStateStore((state) => state.closeTerminal);
  const surfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );

  const releaseSurfaceResources = (ref: ScopedThreadRef, surface: RightPanelSurface) => {
    // Without preview access, server state remains until an authorized close or restart.
    if (canOperatePreview && surface.kind === "preview" && surface.resourceId) {
      void closePreviewSession({
        closePreview,
        snapshot: readThreadPreviewState(ref).sessions[surface.resourceId] ?? null,
        tabId: surface.resourceId,
        threadRef: ref,
      });
    }
    if (
      surface.kind === "terminal" &&
      readEnvironmentScope(ref.environmentId, AuthTerminalOperateScope)
    ) {
      for (const terminalId of surface.terminalIds) {
        storeCloseTerminal(ref, terminalId);
        terminalActions.closeTerminalSession(terminalId, ref);
      }
    }
    if (
      surface.kind === "thread" &&
      // Only a side chat the shell still lists is thrown away with its tab; a subagent belongs to
      // its parent's work, and an unlisted side chat is already deleted.
      readThreadShell(scopeThreadRef(ref.environmentId, surface.threadId))?.lineage.sideChat ===
        true &&
      readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
    ) {
      const sideChatRef = scopeThreadRef(ref.environmentId, surface.threadId);
      // The server keeps a side chat with a run or message. Reopen cannot tell one it deleted from
      // an idle subagent the shell leaves out, so forget the tab once the server has removed it.
      void deleteThread({
        environmentId: ref.environmentId,
        input: { threadId: surface.threadId, onlyIfUnused: true },
      }).then(async (result) => {
        if (result._tag !== "Success" || !(await waitForThreadShellRemoval(sideChatRef))) return;
        useClosedViewStore.getState().forget({ kind: "panel-tab", threadRef: ref, surface });
      });
    }
  };
  const closeAfterAgentBrowserConfirmation = (
    toClose: readonly RightPanelSurface[],
    closeSurfaces: () => void,
  ) => {
    if (!threadRef) return;
    const message = agentControlledBrowserCloseConfirmation(
      toClose,
      readThreadPreviewState(threadRef).desktopByTabId,
      m,
    );
    if (!message) {
      closeSurfaces();
      return;
    }
    const localApi = readLocalApi();
    if (!localApi) return;
    void localApi.dialogs.confirm(message, { variant: "destructive" }).then(
      (confirmed) => {
        if (confirmed) closeSurfaces();
      },
      () => undefined,
    );
  };
  const saveTargetFor = (surface: RightPanelSurface): FileSaveTarget | null => {
    if (threadRef === null || cwd === null) return null;
    if (surface.kind !== "file" || surface.attachment !== undefined) return null;
    return {
      environmentId: threadRef.environmentId,
      cwd,
      relativePath: surface.relativePath,
    };
  };
  const confirmDraftLoss = async (message: string): Promise<boolean> => {
    const localApi = readLocalApi();
    return localApi === undefined
      ? true
      : localApi.dialogs.confirm(message, { variant: "destructive" });
  };
  // A conflicted draft is never flushed; the user confirms closing, and the draft
  // stays in the optimistic store until the tab reopens.
  const prepareFileCloses = async (toClose: readonly RightPanelSurface[]): Promise<boolean> => {
    const targets = toClose.flatMap((surface) => {
      const target = saveTargetFor(surface);
      return target === null ? [] : [target];
    });
    if (targets.length === 0) return true;
    const conflicted = targets.filter((target) => getFileSaveConflict(target) !== null);
    if (conflicted.length > 0) {
      const confirmed = await confirmDraftLoss(
        conflicted.length === 1
          ? m(
              msg(
                "This file has unsaved changes that conflict with the disk version. Close the tab anyway? Your draft is kept until you reopen it.",
              ),
            )
          : m(
              msg(
                "Some files have unsaved changes that conflict with their disk versions. Close the tabs anyway? Your drafts are kept until you reopen them.",
              ),
            ),
      );
      if (!confirmed) return false;
    }
    const flushed = await Promise.all(
      targets
        .filter((target) => hasPendingOrConflict(target))
        .map(async (target) => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), FILE_CLOSE_FLUSH_TIMEOUT_MS);
          });
          const outcome = await Promise.race([flushFileSaveSession(target), timeout]);
          if (timer !== null) clearTimeout(timer);
          if (outcome !== "timeout") return { target, outcome };
          toastManager.add({
            type: "warning",
            title: m(
              msg(
                "The file is still saving. Your draft is kept and resumes when you reopen the tab.",
              ),
            ),
          });
          return { target, outcome };
        }),
    );
    // A release flush can fail after the pre-check: it may hit a revision conflict or lose
    // the connection. Both leave a draft behind, so closing still needs the user's word.
    const conflictsAfterFlush = targets.filter(
      (target) => !conflicted.includes(target) && getFileSaveConflict(target) !== null,
    );
    const unavailable = flushed.filter((entry) => entry.outcome === "unavailable");
    const blocked = targets.filter((target) => hasBlockedFileDraft(target));
    if (conflictsAfterFlush.length > 0 || unavailable.length > 0 || blocked.length > 0) {
      const message =
        conflictsAfterFlush.length > 0
          ? m(
              msg(
                "This file changed on disk while it was being saved. Close the tab anyway? Your draft is kept until you reopen it.",
              ),
            )
          : unavailable.length > 0
            ? m(
                msg(
                  "This file could not be saved because the connection is unavailable. Close the tab anyway? Your draft is kept until you reopen it.",
                ),
              )
            : blocked.some((target) => hasDiscardableBlockedFileDraft(target))
              ? m(
                  msg(
                    "This canvas is larger than the 10 MiB save limit. Close the tab anyway? The unsaved canvas changes will be discarded.",
                  ),
                )
              : m(
                  msg(
                    "A protected block prevents these changes from being saved. Close the tab anyway? Your draft is kept until you reopen it.",
                  ),
                );
      if (!(await confirmDraftLoss(message))) return false;
    }
    return true;
  };
  // The active surface closes last so the panel does not flash through it.
  const finishClose = (toClose: readonly RightPanelSurface[]) => {
    if (!threadRef) return;
    const store = useRightPanelStore.getState();
    const { activeSurfaceId, surfaces } = selectThreadRightPanelState(store.byThreadKey, threadRef);
    const openIds = new Set(surfaces.map((surface) => surface.id));
    const closingSurfaces = toClose.filter((surface) => openIds.has(surface.id));
    if (closingSurfaces.length === 0) return;
    // Close the tabs before releasing sessions, which can prune the tabs during reconciliation.
    store.closeSurfaces(
      threadRef,
      closingSurfaces.map((surface) => surface.id),
    );
    // The active tab's session closes last so reopening restores it first.
    const releaseOrder = closingSurfaces.toSorted(
      (left, right) => Number(left.id === activeSurfaceId) - Number(right.id === activeSurfaceId),
    );
    for (const surface of releaseOrder) {
      releaseSurfaceResources(threadRef, surface);
    }
    const nextActiveSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    if (nextActiveSurface?.kind === "preview" && nextActiveSurface.resourceId) {
      setActivePreviewTab(threadRef, nextActiveSurface.resourceId);
    }
    focusPanelTerminalAfterClose(threadRef, activeSurfaceId);
  };
  const labelFor = (terminalId: string) =>
    terminalLabelsById.get(terminalId) ?? getTerminalLabel(terminalId, m);
  const closeSurfaces = (toClose: readonly RightPanelSurface[]) => {
    if (!threadRef) return;
    void prepareFileCloses(toClose).then((proceed) => {
      if (!proceed) return;
      closeAfterAgentBrowserConfirmation(toClose, () => {
        const labels = readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
          ? toClose.flatMap((surface) =>
              surface.kind === "terminal" ? surface.terminalIds.map(labelFor) : [],
            )
          : [];
        const [first, ...rest] = labels;
        if (first === undefined) {
          finishClose(toClose);
          return;
        }
        void confirmTerminalClose([first, ...rest], view).then((confirmed) => {
          if (confirmed) finishClose(toClose);
        });
      });
    });
  };

  const closeSurface = useStableCallback((surface: RightPanelSurface) => {
    if (!threadRef) return;
    if (surface.kind === "preview" || surface.kind === "file" || surface.kind === "files") {
      closeSurfaces([surface]);
      return;
    }
    if (
      surface.kind !== "terminal" ||
      !readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope)
    ) {
      finishClose([surface]);
      return;
    }
    const otherLabels = surface.terminalIds
      .filter((terminalId) => terminalId !== surface.activeTerminalId)
      .map(labelFor);
    void confirmTerminalClose([labelFor(surface.activeTerminalId), ...otherLabels], view).then(
      (confirmed) => {
        if (confirmed) finishClose([surface]);
      },
    );
  });
  const closeOtherSurfaces = useStableCallback((surface: RightPanelSurface) =>
    closeSurfaces(surfaces.filter((entry) => entry.id !== surface.id)),
  );
  const closeSurfacesToRight = useStableCallback((surface: RightPanelSurface) => {
    const surfaceIndex = surfaces.findIndex((entry) => entry.id === surface.id);
    if (surfaceIndex < 0) return;
    closeSurfaces(surfaces.slice(surfaceIndex + 1));
  });
  const closeAllSurfaces = useStableCallback(() => closeSurfaces(surfaces));
  const closeSelectedSurfaces = useStableCallback(closeSurfaces);

  return {
    closeSurface,
    closeSelectedSurfaces,
    closeOtherSurfaces,
    closeSurfacesToRight,
    closeAllSurfaces,
  };
}
