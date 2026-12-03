import { createContext, type ReactNode, useContext, useLayoutEffect, useState } from "react";

export type TitlebarSlotName = "main" | "right" | "controls";

export interface RightTrackGeometrySnapshot {
  readonly open: boolean;
  readonly maximized: boolean;
  readonly widthPx: number;
  readonly suppressTransition: boolean;
}

export interface TitlebarGeometryBridge {
  setLiveRightWidth: (ownerId: string, widthPx: number) => void;
  setRightDragging: (ownerId: string, dragging: boolean) => void;
  syncRightTrackState: (ownerId: string, snapshot: RightTrackGeometrySnapshot | null) => void;
  getRightSlotElement: () => HTMLDivElement | null;
}

export interface TitlebarSlotContextValue {
  readonly slots: Readonly<Record<TitlebarSlotName, HTMLDivElement | null>>;
  readonly activeOwners: Readonly<Record<TitlebarSlotName, string | null>>;
  readonly claimSlot: (slot: TitlebarSlotName, ownerId: string) => () => void;
  readonly geometry: TitlebarGeometryBridge;
}

export interface TitlebarRightTrackView {
  readonly hasActiveOwner: boolean;
  readonly open: boolean;
  readonly maximized: boolean;
}

export interface TitlebarSlotHostValue {
  readonly slotRefs: {
    readonly main: (node: HTMLDivElement | null) => () => void;
    readonly right: (node: HTMLDivElement | null) => () => void;
    readonly controls: (node: HTMLDivElement | null) => () => void;
    readonly rightTrack: (node: HTMLDivElement | null) => () => void;
  };
  readonly trackView: TitlebarRightTrackView;
  readonly getRightTrackElement: () => HTMLDivElement | null;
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

function applyTrackDomGeometry(
  element: HTMLDivElement,
  snapshot: RightTrackGeometrySnapshot | null,
  immediateZero: boolean,
) {
  if (snapshot === null) {
    element.style.removeProperty("transition-property");
    if (immediateZero) {
      element.style.setProperty("transition-duration", "0ms");
    } else {
      element.style.removeProperty("transition-duration");
    }
    element.style.setProperty("--titlebar-right-width", "0px");
    return;
  }

  element.style.setProperty("--titlebar-right-width", `${snapshot.widthPx}px`);
  if (snapshot.suppressTransition) {
    element.style.setProperty("transition-duration", "0ms");
  } else {
    element.style.removeProperty("transition-duration");
  }
}

function createTitlebarSlotHostState(setters: {
  readonly setSlots: SetSlots;
  readonly setActiveOwners: SetActiveOwners;
  readonly setTrackView: SetTrackView;
}) {
  const { setSlots, setActiveOwners, setTrackView } = setters;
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
  const geometryOrder: string[] = [];
  const snapshotsByOwner = new Map<string, RightTrackGeometrySnapshot>();
  let draggingOwnerId: string | null = null;

  const syncDraggingOwner = (activeOwnerId: string | null) => {
    if (draggingOwnerId !== null && draggingOwnerId !== activeOwnerId) {
      draggingOwnerId = null;
      rightTrackElement?.style.removeProperty("transition-property");
    }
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

  const claimSlot = (slot: TitlebarSlotName, ownerId: string) => {
    const stack = slotStacks[slot];
    const existingIndex = stack.indexOf(ownerId);
    if (existingIndex !== -1) stack.splice(existingIndex, 1);
    stack.push(ownerId);
    setActiveOwners((current) =>
      current[slot] === ownerId ? current : { ...current, [slot]: ownerId },
    );

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const index = stack.indexOf(ownerId);
      if (index !== -1) stack.splice(index, 1);
      const nextOwner = stack.at(-1) ?? null;
      setActiveOwners((current) =>
        current[slot] === nextOwner ? current : { ...current, [slot]: nextOwner },
      );
    };
  };

  const geometry: TitlebarGeometryBridge = {
    setLiveRightWidth: (ownerId, widthPx) => {
      if (geometryOrder.at(-1) !== ownerId) return;
      const previous = snapshotsByOwner.get(ownerId);
      if (previous) {
        snapshotsByOwner.set(ownerId, { ...previous, widthPx });
      }
      rightTrackElement?.style.setProperty("--titlebar-right-width", `${widthPx}px`);
    },
    setRightDragging: (ownerId, dragging) => {
      if (!dragging) {
        if (draggingOwnerId === ownerId) {
          draggingOwnerId = null;
          rightTrackElement?.style.removeProperty("transition-property");
        }
        return;
      }
      if (geometryOrder.at(-1) !== ownerId) return;
      draggingOwnerId = ownerId;
      rightTrackElement?.style.setProperty("transition-property", "none");
    },
    syncRightTrackState: (ownerId, snapshot) => {
      if (snapshot === null) {
        const wasActive = geometryOrder.at(-1) === ownerId;
        const index = geometryOrder.indexOf(ownerId);
        if (index !== -1) geometryOrder.splice(index, 1);
        snapshotsByOwner.delete(ownerId);

        const nextOwner = geometryOrder.at(-1) ?? null;
        syncDraggingOwner(nextOwner);
        if (nextOwner === null) {
          if (rightTrackElement) applyTrackDomGeometry(rightTrackElement, null, true);
          publishTrackView(CLOSED_TRACK_VIEW);
          return;
        }
        if (wasActive) {
          const nextSnapshot = snapshotsByOwner.get(nextOwner) ?? null;
          if (rightTrackElement) {
            applyTrackDomGeometry(
              rightTrackElement,
              nextSnapshot ? { ...nextSnapshot, suppressTransition: true } : null,
              true,
            );
          }
          publishTrackView(
            nextSnapshot
              ? {
                  hasActiveOwner: true,
                  open: nextSnapshot.open,
                  maximized: nextSnapshot.maximized,
                }
              : CLOSED_TRACK_VIEW,
          );
        }
        return;
      }

      const prevTop = geometryOrder.at(-1) ?? null;
      const prevTopOpen = prevTop ? (snapshotsByOwner.get(prevTop)?.open ?? false) : false;

      if (prevTop !== ownerId) {
        if (snapshot.open || !prevTopOpen) {
          const existingIndex = geometryOrder.indexOf(ownerId);
          if (existingIndex !== -1) geometryOrder.splice(existingIndex, 1);
          geometryOrder.push(ownerId);
        } else if (!geometryOrder.includes(ownerId)) {
          geometryOrder.splice(Math.max(0, geometryOrder.length - 1), 0, ownerId);
        }
      }

      const previousSnapshot = snapshotsByOwner.get(ownerId);
      const effectiveSnapshot =
        draggingOwnerId === ownerId && snapshot.open && !snapshot.maximized && previousSnapshot
          ? { ...snapshot, widthPx: previousSnapshot.widthPx }
          : snapshot;
      snapshotsByOwner.set(ownerId, effectiveSnapshot);

      const newTop = geometryOrder.at(-1) ?? null;
      syncDraggingOwner(newTop);
      if (newTop !== ownerId) return;

      const handedOff = prevTop !== null && prevTop !== newTop;
      if (rightTrackElement) {
        applyTrackDomGeometry(
          rightTrackElement,
          handedOff ? { ...effectiveSnapshot, suppressTransition: true } : effectiveSnapshot,
          handedOff,
        );
      }
      publishTrackView({
        hasActiveOwner: true,
        open: effectiveSnapshot.open,
        maximized: effectiveSnapshot.maximized,
      });
    },
    getRightSlotElement: () => slotElements.right,
  };

  const slotRefs: TitlebarSlotHostValue["slotRefs"] = {
    main: makeSlotRef("main"),
    right: makeSlotRef("right"),
    controls: makeSlotRef("controls"),
    rightTrack: (node) => {
      rightTrackElement = node;
      if (node) {
        const activeOwner = geometryOrder.at(-1) ?? null;
        const activeSnapshot = activeOwner ? (snapshotsByOwner.get(activeOwner) ?? null) : null;
        applyTrackDomGeometry(node, activeSnapshot, activeSnapshot === null);
        if (draggingOwnerId !== null && draggingOwnerId === activeOwner) {
          node.style.setProperty("transition-property", "none");
        } else {
          node.style.removeProperty("transition-property");
        }
      }
      return () => {
        if (rightTrackElement === node) rightTrackElement = null;
      };
    },
  };

  const bridge = {
    claimSlot,
    geometry,
  };

  return {
    bridge,
    slotRefs,
    getRightTrackElement: () => rightTrackElement,
  };
}

interface TitlebarSlotBridgeValue {
  readonly claimSlot: (slot: TitlebarSlotName, ownerId: string) => () => void;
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
  const [host] = useState(() =>
    createTitlebarSlotHostState({ setSlots, setActiveOwners, setTrackView }),
  );

  const slotValue: TitlebarSlotContextValue = {
    slots,
    activeOwners,
    claimSlot: host.bridge.claimSlot,
    geometry: host.bridge.geometry,
  };
  const hostValue: TitlebarSlotHostValue = {
    slotRefs: host.slotRefs,
    trackView,
    getRightTrackElement: host.getRightTrackElement,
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
  },
): HTMLDivElement | null {
  const ctx = useContext(TitlebarSlotContext);
  const bridge = useContext(TitlebarSlotBridgeContext);
  const { enabled, ownerId } = options;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims LIFO portal slot ownership for this active view and releases synchronously on deactivation or unmount
  useLayoutEffect(() => {
    if (!bridge || !enabled) return;
    return bridge.claimSlot(slot, ownerId);
  }, [bridge, enabled, slot, ownerId]);

  if (!ctx || !enabled) return null;
  if (ctx.activeOwners[slot] !== ownerId) return null;
  return ctx.slots[slot];
}
