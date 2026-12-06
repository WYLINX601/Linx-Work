import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";
import type { ResizableWidthHandlers } from "~/hooks/useResizableWidth";

export type TitlebarSlotName = "main" | "right" | "controls";
export type TitlebarRightResizeHandlers = Omit<ResizableWidthHandlers, "ref">;

export interface RightTrackGeometrySnapshot {
  readonly open: boolean;
  readonly maximized: boolean;
  readonly widthPx: number;
  readonly suppressTransition: boolean;
}

export interface TitlebarGeometryBridge {
  setLiveRightWidth: (ownerId: string, widthPx: number) => void;
  setRightDragging: (ownerId: string, dragging: boolean) => void;
  setRightResizeHandlers: (ownerId: string, handlers: TitlebarRightResizeHandlers | null) => void;
  syncRightTrackState: (ownerId: string, snapshot: RightTrackGeometrySnapshot | null) => void;
  getRightSlotElement: (ownerId?: string) => HTMLDivElement | null;
}

export interface ClaimSlotOptions {
  /** Main slot only: the F6 landmark the titlebar should proxy to while this owner is on top. */
  readonly areaProxy?: string;
}

export interface TitlebarSlotContextValue {
  readonly slots: Readonly<Record<TitlebarSlotName, HTMLDivElement | null>>;
  readonly activeOwners: Readonly<Record<TitlebarSlotName, string | null>>;
  readonly claimSlot: (
    slot: TitlebarSlotName,
    ownerId: string,
    options?: ClaimSlotOptions,
  ) => () => void;
  readonly geometry: TitlebarGeometryBridge;
}

export interface TitlebarRightTrackView {
  readonly hasActiveOwner: boolean;
  readonly open: boolean;
  readonly maximized: boolean;
}

export interface TitlebarSlotHostValue {
  /** Published as state: the slot stacks are a closure and would not re-render the titlebar. */
  readonly mainAreaProxy: string;
  readonly slotRefs: {
    readonly main: (node: HTMLDivElement | null) => () => void;
    readonly right: (node: HTMLDivElement | null) => () => void;
    readonly controls: (node: HTMLDivElement | null) => () => void;
    readonly rightTrack: (node: HTMLDivElement | null) => () => void;
  };
  readonly trackView: TitlebarRightTrackView;
  readonly rightResizeHandlers: TitlebarRightResizeHandlers;
  readonly getRightTrackElement: () => HTMLDivElement | null;
  readonly setControlsWidth: (widthPx: number) => void;
}

type SetSlots = React.Dispatch<
  React.SetStateAction<Record<TitlebarSlotName, HTMLDivElement | null>>
>;
type SetActiveOwners = React.Dispatch<
  React.SetStateAction<Record<TitlebarSlotName, string | null>>
>;
type SetTrackView = React.Dispatch<React.SetStateAction<TitlebarRightTrackView>>;

const CLOSED_TRACK_VIEW: TitlebarRightTrackView = {
  hasActiveOwner: false,
  open: false,
  maximized: false,
};

const DEFAULT_MAIN_AREA_PROXY = "conversation";

function applyTrackDomGeometry(element: HTMLDivElement, widthPx: number, controlsWidthPx: number) {
  element.style.removeProperty("transition-property");
  element.style.removeProperty("transition-duration");
  element.style.setProperty("--titlebar-right-width", `${widthPx}px`);
  element.style.setProperty("--titlebar-controls-width", `${controlsWidthPx}px`);
  if (widthPx <= controlsWidthPx) {
    element.setAttribute("data-track-collapsed", "true");
  } else {
    element.removeAttribute("data-track-collapsed");
  }
}

type SetMainAreaProxy = React.Dispatch<React.SetStateAction<string>>;

function createTitlebarSlotHostState(setters: {
  readonly setSlots: SetSlots;
  readonly setActiveOwners: SetActiveOwners;
  readonly setTrackView: SetTrackView;
  readonly setMainAreaProxy: SetMainAreaProxy;
}) {
  const { setSlots, setActiveOwners, setTrackView, setMainAreaProxy } = setters;
  /** Owner -> proxy; the stack order decides which one the titlebar currently lands on. */
  const areaProxyByOwner = new Map<string, string>();
  const slotStacks: Record<TitlebarSlotName, string[]> = {
    main: [],
    right: [],
    controls: [],
  };
  const slotElements: Record<TitlebarSlotName, HTMLDivElement | null> = {
    main: null,
    right: null,
    controls: null,
  };
  let rightTrackElement: HTMLDivElement | null = null;
  let controlsWidthPx = 0;
  let liveRightWidthPx = 0;
  const geometryOrder: string[] = [];
  const snapshotsByOwner = new Map<string, RightTrackGeometrySnapshot>();
  const resizeHandlersByOwner = new Map<string, TitlebarRightResizeHandlers>();
  let draggingOwnerId: string | null = null;
  let activeDividerDragOwnerId: string | null = null;

  const resolveActiveRightOwner = (): string | null => {
    const claimedRight = slotStacks.right.at(-1);
    if (claimedRight !== undefined) return claimedRight;
    return geometryOrder.at(-1) ?? null;
  };

  const syncDraggingAttribute = () => {
    if (!rightTrackElement) return;
    if (draggingOwnerId !== null) {
      rightTrackElement.setAttribute("data-right-resizing", "true");
    } else {
      rightTrackElement.removeAttribute("data-right-resizing");
    }
  };

  const syncDraggingOwner = (activeOwnerId: string | null) => {
    if (draggingOwnerId !== null && draggingOwnerId !== activeOwnerId) {
      draggingOwnerId = null;
      syncDraggingAttribute();
    }
  };

  const syncTrackWidth = (element: HTMLDivElement, widthPx: number) => {
    liveRightWidthPx = widthPx;
    applyTrackDomGeometry(element, widthPx, controlsWidthPx);
  };

  const updateSlotElement = (slot: TitlebarSlotName, node: HTMLDivElement | null) => {
    slotElements[slot] = node;
    setSlots((current) => (current[slot] === node ? current : { ...current, [slot]: node }));
  };

  const makeSlotRef = (slot: TitlebarSlotName) => (node: HTMLDivElement | null) => {
    updateSlotElement(slot, node);
    return () => {
      if (slotElements[slot] === node) {
        updateSlotElement(slot, null);
      }
    };
  };

  const publishTrackView = (next: TitlebarRightTrackView) => {
    setTrackView((current) =>
      current.hasActiveOwner === next.hasActiveOwner &&
      current.open === next.open &&
      current.maximized === next.maximized
        ? current
        : next,
    );
  };

  const reconcileActiveRightGeometry = () => {
    const activeOwner = resolveActiveRightOwner();
    syncDraggingOwner(activeOwner);
    const activeSnapshot = activeOwner ? (snapshotsByOwner.get(activeOwner) ?? null) : null;
    if (activeOwner === null || activeSnapshot === null) {
      if (rightTrackElement) syncTrackWidth(rightTrackElement, 0);
      publishTrackView(CLOSED_TRACK_VIEW);
      return;
    }
    if (rightTrackElement) {
      syncTrackWidth(rightTrackElement, activeSnapshot.open ? activeSnapshot.widthPx : 0);
    }
    publishTrackView({
      hasActiveOwner: true,
      open: activeSnapshot.open,
      maximized: activeSnapshot.maximized,
    });
  };

  const publishMainAreaProxy = () => {
    const top = slotStacks.main.at(-1) ?? null;
    const next =
      top === null
        ? DEFAULT_MAIN_AREA_PROXY
        : (areaProxyByOwner.get(top) ?? DEFAULT_MAIN_AREA_PROXY);
    setMainAreaProxy((current) => (current === next ? current : next));
  };

  const claimSlot = (slot: TitlebarSlotName, ownerId: string, options?: ClaimSlotOptions) => {
    const stack = slotStacks[slot];
    const existingIndex = stack.indexOf(ownerId);
    if (existingIndex !== -1) stack.splice(existingIndex, 1);
    stack.push(ownerId);
    if (slot === "main" && options?.areaProxy !== undefined) {
      areaProxyByOwner.set(ownerId, options.areaProxy);
    }
    setActiveOwners((current) =>
      current[slot] === ownerId ? current : { ...current, [slot]: ownerId },
    );
    if (slot === "main") {
      publishMainAreaProxy();
    }
    if (slot === "right") {
      reconcileActiveRightGeometry();
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const index = stack.indexOf(ownerId);
      if (index !== -1) stack.splice(index, 1);
      if (slot === "main" && stack.at(-1) !== ownerId) {
        areaProxyByOwner.delete(ownerId);
      }
      const nextOwner = stack.at(-1) ?? null;
      setActiveOwners((current) =>
        current[slot] === nextOwner ? current : { ...current, [slot]: nextOwner },
      );
      if (slot === "main") {
        publishMainAreaProxy();
      }
      if (slot === "right") {
        reconcileActiveRightGeometry();
      }
    };
  };

  const geometry: TitlebarGeometryBridge = {
    setLiveRightWidth: (ownerId, widthPx) => {
      if (resolveActiveRightOwner() !== ownerId) return;
      if (draggingOwnerId === ownerId) {
        const previous = snapshotsByOwner.get(ownerId);
        if (previous) {
          snapshotsByOwner.set(ownerId, { ...previous, widthPx });
        }
      }
      if (rightTrackElement) {
        syncTrackWidth(rightTrackElement, widthPx);
      } else {
        liveRightWidthPx = widthPx;
      }
    },
    setRightDragging: (ownerId, dragging) => {
      if (!dragging) {
        if (draggingOwnerId === ownerId) {
          draggingOwnerId = null;
          syncDraggingAttribute();
        }
        return;
      }
      if (resolveActiveRightOwner() !== ownerId) return;
      draggingOwnerId = ownerId;
      syncDraggingAttribute();
    },
    setRightResizeHandlers: (ownerId, handlers) => {
      if (handlers === null) {
        resizeHandlersByOwner.delete(ownerId);
        if (activeDividerDragOwnerId === ownerId) {
          activeDividerDragOwnerId = null;
        }
        return;
      }
      resizeHandlersByOwner.set(ownerId, handlers);
    },
    syncRightTrackState: (ownerId, snapshot) => {
      if (snapshot === null) {
        const index = geometryOrder.indexOf(ownerId);
        if (index !== -1) geometryOrder.splice(index, 1);
        snapshotsByOwner.delete(ownerId);
        reconcileActiveRightGeometry();
        return;
      }

      const previousSnapshot = snapshotsByOwner.get(ownerId);
      const topFallback = geometryOrder.at(-1) ?? null;
      const topFallbackOpen = topFallback
        ? (snapshotsByOwner.get(topFallback)?.open ?? false)
        : false;
      const hasRightClaim = slotStacks.right.length > 0;

      if (!geometryOrder.includes(ownerId)) {
        if (snapshot.open || !topFallbackOpen) {
          geometryOrder.push(ownerId);
        } else {
          geometryOrder.splice(Math.max(0, geometryOrder.length - 1), 0, ownerId);
        }
      } else if (
        !hasRightClaim &&
        snapshot.open &&
        !previousSnapshot?.open &&
        topFallback !== ownerId
      ) {
        const existingIndex = geometryOrder.indexOf(ownerId);
        if (existingIndex !== -1) geometryOrder.splice(existingIndex, 1);
        geometryOrder.push(ownerId);
      }

      const effectiveSnapshot =
        draggingOwnerId === ownerId && snapshot.open && !snapshot.maximized && previousSnapshot
          ? { ...snapshot, widthPx: previousSnapshot.widthPx }
          : snapshot;
      snapshotsByOwner.set(ownerId, effectiveSnapshot);

      if (resolveActiveRightOwner() !== ownerId) return;
      reconcileActiveRightGeometry();
    },
    getRightSlotElement: (ownerId) => {
      if (ownerId !== undefined && resolveActiveRightOwner() !== ownerId) return null;
      return slotElements.right;
    },
  };

  const setControlsWidth = (widthPx: number) => {
    controlsWidthPx = widthPx;
    if (rightTrackElement) {
      syncTrackWidth(rightTrackElement, liveRightWidthPx);
    }
  };

  const slotRefs: TitlebarSlotHostValue["slotRefs"] = {
    main: makeSlotRef("main"),
    right: makeSlotRef("right"),
    controls: makeSlotRef("controls"),
    rightTrack: (node) => {
      rightTrackElement = node;
      if (node) {
        const activeOwner = resolveActiveRightOwner();
        const activeSnapshot = activeOwner ? (snapshotsByOwner.get(activeOwner) ?? null) : null;
        syncTrackWidth(node, activeSnapshot?.open ? activeSnapshot.widthPx : 0);
      }
      return () => {
        if (rightTrackElement === node) rightTrackElement = null;
      };
    },
  };

  const rightResizeHandlers: TitlebarRightResizeHandlers = {
    onPointerDown: (event) => {
      const ownerId = resolveActiveRightOwner();
      if (ownerId === null) return;
      const handlers = resizeHandlersByOwner.get(ownerId);
      if (!handlers) return;
      activeDividerDragOwnerId = ownerId;
      handlers.onPointerDown(event);
    },
    onPointerMove: (event) => {
      const ownerId = activeDividerDragOwnerId ?? resolveActiveRightOwner();
      if (ownerId === null) return;
      resizeHandlersByOwner.get(ownerId)?.onPointerMove(event);
    },
    onPointerUp: (event) => {
      const ownerId = activeDividerDragOwnerId ?? resolveActiveRightOwner();
      activeDividerDragOwnerId = null;
      if (ownerId === null) return;
      resizeHandlersByOwner.get(ownerId)?.onPointerUp(event);
    },
    onPointerCancel: (event) => {
      const ownerId = activeDividerDragOwnerId ?? resolveActiveRightOwner();
      activeDividerDragOwnerId = null;
      if (ownerId === null) return;
      resizeHandlersByOwner.get(ownerId)?.onPointerCancel(event);
    },
    onLostPointerCapture: (event) => {
      const ownerId = activeDividerDragOwnerId ?? resolveActiveRightOwner();
      activeDividerDragOwnerId = null;
      if (ownerId === null) return;
      resizeHandlersByOwner.get(ownerId)?.onLostPointerCapture(event);
    },
  };

  const bridge = {
    claimSlot,
    geometry,
  };

  return {
    bridge,
    slotRefs,
    rightResizeHandlers,
    getRightTrackElement: () => rightTrackElement,
    setControlsWidth,
  };
}

interface TitlebarSlotBridgeValue {
  readonly claimSlot: (
    slot: TitlebarSlotName,
    ownerId: string,
    options?: ClaimSlotOptions,
  ) => () => void;
  readonly geometry: TitlebarGeometryBridge;
}

export const TitlebarSlotContext = createContext<TitlebarSlotContextValue | null>(null);
const TitlebarSlotBridgeContext = createContext<TitlebarSlotBridgeValue | null>(null);
const TitlebarSlotHostContext = createContext<TitlebarSlotHostValue | null>(null);

export function TitlebarSlotProvider({ children }: { readonly children: ReactNode }) {
  const [slots, setSlots] = useState<Record<TitlebarSlotName, HTMLDivElement | null>>({
    main: null,
    right: null,
    controls: null,
  });
  const [activeOwners, setActiveOwners] = useState<Record<TitlebarSlotName, string | null>>({
    main: null,
    right: null,
    controls: null,
  });
  const [trackView, setTrackView] = useState<TitlebarRightTrackView>(CLOSED_TRACK_VIEW);
  const [mainAreaProxy, setMainAreaProxy] = useState(DEFAULT_MAIN_AREA_PROXY);
  const [host] = useState(() =>
    createTitlebarSlotHostState({ setSlots, setActiveOwners, setTrackView, setMainAreaProxy }),
  );

  const slotValue: TitlebarSlotContextValue = {
    slots,
    activeOwners,
    claimSlot: host.bridge.claimSlot,
    geometry: host.bridge.geometry,
  };
  const hostValue: TitlebarSlotHostValue = {
    mainAreaProxy,
    slotRefs: host.slotRefs,
    trackView,
    rightResizeHandlers: host.rightResizeHandlers,
    getRightTrackElement: host.getRightTrackElement,
    setControlsWidth: host.setControlsWidth,
  };

  return (
    <TitlebarSlotBridgeContext value={host.bridge}>
      <TitlebarSlotContext value={slotValue}>
        <TitlebarSlotHostContext value={hostValue}>{children}</TitlebarSlotHostContext>
      </TitlebarSlotContext>
    </TitlebarSlotBridgeContext>
  );
}

export function useTitlebarSlotHost(): TitlebarSlotHostValue | null {
  return useContext(TitlebarSlotHostContext);
}

export function useTitlebarGeometryBridge(): TitlebarGeometryBridge | null {
  return useContext(TitlebarSlotBridgeContext)?.geometry ?? null;
}

export function useTitlebarSlotPortalTarget(
  slot: TitlebarSlotName,
  options: {
    readonly enabled: boolean;
    readonly ownerId: string;
    readonly areaProxy?: string;
  },
): HTMLDivElement | null {
  const ctx = useContext(TitlebarSlotContext);
  const bridge = useContext(TitlebarSlotBridgeContext);
  const { enabled, ownerId, areaProxy } = options;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims LIFO portal slot ownership for this active view and releases synchronously on deactivation or unmount
  useLayoutEffect(() => {
    if (!bridge || !enabled) return;
    return bridge.claimSlot(slot, ownerId, areaProxy === undefined ? {} : { areaProxy });
  }, [bridge, enabled, slot, ownerId, areaProxy]);

  if (!ctx || !enabled) return null;
  if (ctx.activeOwners[slot] !== ownerId) return null;
  return ctx.slots[slot];
}
