import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { type LinkedThreadSurface, linkedThreadRouteParams } from "../linkedThreadSurface";
import { type ThreadSurface, useRightPanelStore } from "../rightPanelStore";
import { useContextualThreadLocation } from "../lib/contextualThreadLocation";

/**
 * Moves a side thread's tab from `panelRef`'s panel to the main screen. The tab closes, without
 * the cleanup Close does, so the way back does not show the thread beside itself.
 */
export function useOpenSurfaceInMainView(panelRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  const threadLocation = useContextualThreadLocation();
  return (surface: ThreadSurface | LinkedThreadSurface) => {
    if (panelRef === null) return;
    useRightPanelStore.getState().closeSurface(panelRef, surface.id);
    if (surface.kind === "linked-thread") {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams(surface),
      });
      return;
    }
    void navigate(
      threadLocation({
        kind: "server",
        threadRef: scopeThreadRef(panelRef.environmentId, surface.threadId),
      }),
    );
  };
}
