import { useGT } from "gt-react";
import {
  type CSSProperties,
  type FocusEvent,
  type MouseEventHandler,
  type ReactNode,
  use,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type PreviewPanelInlineSize,
  usePreviewPanelInlineSize,
} from "~/hooks/usePreviewPanelInlineSize";
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { canReturnFocusTo, workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "~/lib/utils";
import { BackgroundThreadContext, HiddenThreadContext } from "../chat/backgroundThread";
import { useTitlebarGeometryBridge } from "../shell/TitlebarSlotContext";

import { RightPanelResizeHandle } from "./RightPanelResizeHandle";

export type PreviewPanelMode = "inline" | "sheet" | "sidebar" | "embedded";

interface PreviewPanelShellProps {
  workspaceArea?: boolean;
  workspaceFocusKey?: string;
  workspaceLabel?: string;
  mode: PreviewPanelMode;
  maximized?: boolean;
  inlineSize?: PreviewPanelInlineSize;
  open?: boolean;
  /** Resolve the return target after unmount, when controls hidden by the panel are visible again. */
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null;
  /** Use a distinct key per surface to keep remembered widths independent. */
  widthStorageKey?: string;
  defaultWidth?: number;
  syncTitlebarGeometry?: boolean;
  geometryOwnerId?: string;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  onMouseUp?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}

export function PreviewPanelShell(props: PreviewPanelShellProps) {
  if (props.inlineSize) {
    return <PreviewPanelShellFrame {...props} inlineSize={props.inlineSize} />;
  }

  return <ResizablePreviewPanelShell {...props} />;
}

function ResizablePreviewPanelShell(props: PreviewPanelShellProps) {
  const titlebarGeometry = useTitlebarGeometryBridge();
  const isBackground = use(BackgroundThreadContext) || use(HiddenThreadContext);
  const fallbackOwnerId = useId();
  const ownerId = props.geometryOwnerId ?? fallbackOwnerId;
  const syncGeometry =
    Boolean(props.syncTitlebarGeometry) &&
    props.mode === "inline" &&
    !isBackground &&
    titlebarGeometry !== null;

  const inlineSize = usePreviewPanelInlineSize({
    enabled: props.mode === "inline" && !props.maximized,
    widthStorageKey: props.widthStorageKey,
    defaultWidth: props.defaultWidth,
    onLiveResize: (nextWidth) => {
      if (syncGeometry) titlebarGeometry.setLiveRightWidth(ownerId, nextWidth);
    },
    onDragStateChange: (dragging) => {
      if (syncGeometry) titlebarGeometry.setRightDragging(ownerId, dragging);
    },
  });
  return <PreviewPanelShellFrame {...props} geometryOwnerId={ownerId} inlineSize={inlineSize} />;
}

function isNodeInsidePanelTree(
  node: EventTarget | null,
  host: HTMLElement | null,
  rightSlot: HTMLElement | null,
): boolean {
  if (!(node instanceof Node)) return false;
  if (host?.contains(node)) return true;
  return rightSlot?.contains(node) ?? false;
}

// Prefers the element focus entered the panel from, falling back to the panel toggle.
function returnFocus(
  host: HTMLElement,
  origin: HTMLElement | null,
  isInsideTree: (node: EventTarget | null) => boolean,
) {
  const { ownerDocument } = host;
  // focus() is a no-op on a disabled origin, so activeElement says whether it took.
  if (origin?.isConnected && !isInsideTree(origin) && canReturnFocusTo(origin)) {
    origin.focus({ preventScroll: true });
    if (ownerDocument.activeElement === origin) return true;
  }
  const toggle = ownerDocument.querySelector<HTMLButtonElement>("[data-right-panel-toggle]");
  toggle?.focus();
  return toggle !== null && ownerDocument.activeElement === toggle;
}

// A pointer press on the toggle takes focus from the panel before its click closes it, and
// unmounting the panel moves the toggle, which drops that focus to the body.
function holdsPanelFocus(
  host: HTMLElement,
  rightSlot: HTMLElement | null,
  pressedToggle: HTMLElement | null,
  hadFocusInRightSlot: boolean,
) {
  const { activeElement, body } = host.ownerDocument;
  return (
    host.contains(activeElement) ||
    (rightSlot?.contains(activeElement) ?? false) ||
    (pressedToggle !== null && (activeElement === pressedToggle || activeElement === body)) ||
    (hadFocusInRightSlot &&
      (activeElement === body ||
        (activeElement instanceof Element &&
          activeElement.closest("[data-slot$='-popup']") !== null)))
  );
}

function PreviewPanelShellFrame(
  props: PreviewPanelShellProps & { inlineSize: PreviewPanelInlineSize },
) {
  const gt = useGT();
  const titlebarGeometry = useTitlebarGeometryBridge();
  const isBackground = use(BackgroundThreadContext) || use(HiddenThreadContext);
  const fallbackOwnerId = useId();
  const ownerId = props.geometryOwnerId ?? fallbackOwnerId;
  const panelArea = workspaceAreaProps("panel", 4, props.workspaceLabel ?? gt`Workspace panel`);
  const isInline = props.mode === "inline";
  const syncGeometry =
    Boolean(props.syncTitlebarGeometry) && isInline && !isBackground && titlebarGeometry !== null;
  const collapsible = isInline && props.open !== undefined;
  const restoreFocusOnUnmount = props.restoreFocusOnUnmount ?? collapsible;
  const open = props.open ?? true;
  const maximized = props.maximized ?? false;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const returnedFocus = useRef(false);
  const focusOrigin = useRef<HTMLElement | null>(null);
  const lastBlurred = useRef<EventTarget | null>(null);
  const hadFocusInRightSlotRef = useRef(false);
  const wasOpenOnSyncRef = useRef(false);
  const syncGeometryRef = useRef(syncGeometry);
  const titlebarGeometryRef = useRef(titlebarGeometry);
  const ownerIdRef = useRef(ownerId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps unmount cleanup refs current without re-arming unmount focus restoration on background toggles
  useLayoutEffect(() => {
    syncGeometryRef.current = syncGeometry;
    titlebarGeometryRef.current = titlebarGeometry;
    ownerIdRef.current = ownerId;
  }, [syncGeometry, titlebarGeometry, ownerId]);
  const pressedToggle = useRef<HTMLElement | null>(null);
  const { width, handlers, observeRow } = props.inlineSize;
  // Width animates only for an open or close. Any other width change disables
  // the transition in the same commit that changes the width, so the browser
  // never starts one; the next open or close re-enables it in its own commit,
  // so nothing waits for a paint.
  const [widthTransition, setWidthTransition] = useState(() => ({
    open,
    width,
    maximized,
    enabled: true,
  }));
  if (
    widthTransition.open !== open ||
    widthTransition.width !== width ||
    widthTransition.maximized !== maximized
  ) {
    setWidthTransition({
      open,
      width,
      maximized,
      enabled: widthTransition.open !== open,
    });
  }
  const suppressWidthTransition = collapsible && !widthTransition.enabled;
  const attachHost = (host: HTMLDivElement) => {
    hostRef.current = host;
    const stopObservingRow = observeRow(host);
    return () => {
      hostRef.current = null;
      stopObservingRow();
    };
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs committed panel open/maximized/width state and opening transition frames directly to the titlebar leaf bridge
  useLayoutEffect(() => {
    if (!titlebarGeometry || !syncGeometry) {
      wasOpenOnSyncRef.current = false;
      return;
    }
    const transitioningOpen = open && !maximized && !wasOpenOnSyncRef.current;
    wasOpenOnSyncRef.current = open && !maximized;

    titlebarGeometry.syncRightTrackState(ownerId, {
      open,
      maximized,
      widthPx: width,
      suppressTransition: suppressWidthTransition,
    });

    const host = hostRef.current;
    const panelAnimationsEnabled =
      host?.closest("[data-panel-animations]")?.getAttribute("data-panel-animations") === "true";
    const durationSec = host ? Number.parseFloat(getComputedStyle(host).transitionDuration) : 0;
    const isAnimatedOpen =
      transitioningOpen &&
      collapsible &&
      !suppressWidthTransition &&
      panelAnimationsEnabled &&
      Number.isFinite(durationSec) &&
      durationSec > 0 &&
      host !== null;

    if (!isAnimatedOpen) return;

    let rafId = 0;
    let cancelled = false;
    let settledFrames = 0;
    let sawIntermediate = false;

    // Seed 0px for the opening frame and pump host's animated width each frame until settled.
    titlebarGeometry.setLiveRightWidth(ownerId, 0);

    const stopPump = () => {
      cancelled = true;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const step = () => {
      if (cancelled) return;
      const measured = host.getBoundingClientRect().width;
      titlebarGeometry.setLiveRightWidth(ownerId, measured);
      if (measured > 0.5 && measured < width - 0.5) {
        sawIntermediate = true;
      }
      if (Math.abs(measured - width) <= 0.5) {
        settledFrames += 1;
      } else {
        settledFrames = 0;
      }
      if (settledFrames >= (sawIntermediate ? 2 : 6)) {
        titlebarGeometry.setLiveRightWidth(ownerId, width);
        stopPump();
        return;
      }
      rafId = requestAnimationFrame(step);
    };

    const finishTransition = (event: TransitionEvent) => {
      if (event.target !== host || event.propertyName !== "width") return;
      titlebarGeometry.setLiveRightWidth(ownerId, width);
      stopPump();
    };

    rafId = requestAnimationFrame(step);
    host.addEventListener("transitionend", finishTransition);
    host.addEventListener("transitioncancel", finishTransition);

    return () => {
      stopPump();
      host.removeEventListener("transitionend", finishTransition);
      host.removeEventListener("transitioncancel", finishTransition);
    };
  }, [
    titlebarGeometry,
    syncGeometry,
    collapsible,
    ownerId,
    open,
    maximized,
    width,
    suppressWidthTransition,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- delegates the active inline panel's resize handlers to the fused titlebar split divider
  useLayoutEffect(() => {
    if (!titlebarGeometry || !syncGeometry || !isInline || maximized || !open) return;
    titlebarGeometry.setRightResizeHandlers(ownerId, {
      onPointerDown: handlers.onPointerDown,
      onPointerMove: handlers.onPointerMove,
      onPointerUp: handlers.onPointerUp,
      onPointerCancel: handlers.onPointerCancel,
      onLostPointerCapture: handlers.onLostPointerCapture,
    });
    return () => {
      titlebarGeometry.setRightResizeHandlers(ownerId, null);
    };
  }, [
    titlebarGeometry,
    syncGeometry,
    isInline,
    maximized,
    open,
    ownerId,
    handlers.onPointerDown,
    handlers.onPointerMove,
    handlers.onPointerUp,
    handlers.onPointerCancel,
    handlers.onLostPointerCapture,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases titlebar geometry ownership only when backgrounded, disabled, or unmounted
  useLayoutEffect(() => {
    if (!titlebarGeometry || !syncGeometry) return;
    return () => {
      titlebarGeometry.syncRightTrackState(ownerId, null);
    };
  }, [titlebarGeometry, syncGeometry, ownerId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks focus inside the portalled rightSlot so collapse/unmount still restores origin after PillTabs detach
  useLayoutEffect(() => {
    if (!syncGeometry || !titlebarGeometry) {
      hadFocusInRightSlotRef.current = false;
      return;
    }
    const doc = hostRef.current?.ownerDocument ?? document;
    const onFocusIn = (event: globalThis.FocusEvent) => {
      const rightSlot = titlebarGeometry.getRightSlotElement(ownerId);
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rightSlot !== null && rightSlot.contains(target)) {
        const from = event.relatedTarget;
        if (
          from !== null &&
          from !== lastBlurred.current &&
          !isNodeInsidePanelTree(from, hostRef.current, rightSlot)
        ) {
          focusOrigin.current = from instanceof HTMLElement ? from : null;
        }
        hadFocusInRightSlotRef.current = true;
        return;
      }
      if (target instanceof Element && target.closest("[data-slot$='-popup']") !== null) {
        return;
      }
      hadFocusInRightSlotRef.current = false;
    };
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const rightSlot = titlebarGeometry.getRightSlotElement(ownerId);
      const target = event.target;
      if (target instanceof Element && target.closest("[data-slot$='-popup']") !== null) {
        return;
      }
      if (!isNodeInsidePanelTree(target, hostRef.current, rightSlot)) {
        hadFocusInRightSlotRef.current = false;
      }
    };
    const onFocusOut = (event: globalThis.FocusEvent) => {
      if (event.relatedTarget !== null) return;
      const rightSlot = titlebarGeometry.getRightSlotElement(ownerId);
      const target = event.target;
      if (!(target instanceof Node) || rightSlot === null || !rightSlot.contains(target)) {
        return;
      }
      queueMicrotask(() => {
        const active = doc.activeElement;
        const currentRightSlot = titlebarGeometry.getRightSlotElement(ownerId);
        if (
          target.isConnected &&
          active !== target &&
          !isNodeInsidePanelTree(active, hostRef.current, currentRightSlot) &&
          !(active instanceof Element && active.closest("[data-slot$='-popup']") !== null)
        ) {
          hadFocusInRightSlotRef.current = false;
        }
      });
    };
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("focusout", onFocusOut, true);
    return () => {
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("focusout", onFocusOut, true);
    };
  }, [syncGeometry, titlebarGeometry, ownerId]);

  const isInsidePanelTree = (node: EventTarget | null): boolean =>
    isNodeInsidePanelTree(
      node,
      hostRef.current,
      syncGeometry ? (titlebarGeometry?.getRightSlotElement(ownerId) ?? null) : null,
    );

  // React focus events, unlike a listener added in attachHost, also see content that focuses
  // itself while mounting (a terminal does, from a ref that attaches before the host's).
  // Focus moving within the panel, portalled menus included, first blurs an element of it.
  const rememberFocusOrigin = (event: FocusEvent<HTMLDivElement>) => {
    const from = event.relatedTarget;
    if (from === null || from === lastBlurred.current || isInsidePanelTree(from)) return;
    focusOrigin.current = from instanceof HTMLElement ? from : null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- on unmount, returns DOM focus to where it came from if removal dropped it on the body
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !restoreFocusOnUnmount) return;
    return () => {
      const rightSlot = syncGeometryRef.current
        ? (titlebarGeometryRef.current?.getRightSlotElement(ownerIdRef.current) ?? null)
        : null;
      const heldFocus = holdsPanelFocus(
        host,
        rightSlot,
        pressedToggle.current,
        hadFocusInRightSlotRef.current,
      );
      if (!heldFocus && !returnedFocus.current) return;
      const toggle = heldFocus ? pressedToggle.current : null;
      const origin = focusOrigin.current;
      // Unmount moves the toggle; restore focus at its committed location if removal sent focus to body.
      queueMicrotask(() => {
        const active = host.ownerDocument.activeElement;
        if (active === host.ownerDocument.body || (toggle !== null && active === toggle)) {
          returnFocus(
            host,
            typeof restoreFocusOnUnmount === "function" ? restoreFocusOnUnmount(origin) : origin,
            (node) => isNodeInsidePanelTree(node, host, rightSlot),
          );
        }
      });
    };
  }, [restoreFocusOnUnmount, hostRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus out of the host and sets inert on it before a collapse paints
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const collapsed = collapsible && !open;
    if (!collapsed) returnedFocus.current = false;
    const rightSlot = syncGeometry
      ? (titlebarGeometry?.getRightSlotElement(ownerId) ?? null)
      : null;
    const activeInPanel = holdsPanelFocus(
      host,
      rightSlot,
      pressedToggle.current,
      hadFocusInRightSlotRef.current,
    );
    // Move focus before making its current owner inert, while the toggle is reachable.
    if (collapsed && activeInPanel) {
      returnedFocus.current = returnFocus(host, focusOrigin.current, (node) =>
        isNodeInsidePanelTree(node, host, rightSlot),
      );
    }
    // An origin and a press belong to one open; the next one records its own.
    if (collapsed) {
      focusOrigin.current = null;
      hadFocusInRightSlotRef.current = false;
      pressedToggle.current = null;
    }
    host.toggleAttribute("inert", collapsed);
  }, [collapsible, open, hostRef, syncGeometry, titlebarGeometry, ownerId]);
  return (
    <div
      ref={attachHost}
      onFocus={rememberFocusOrigin}
      onBlur={(event) => {
        lastBlurred.current = event.target;
        const to = event.relatedTarget;
        // :active is set by the press itself, so keyboard focus on the toggle keeps it.
        pressedToggle.current =
          to instanceof HTMLElement && to.matches("[data-right-panel-toggle]:active") ? to : null;
      }}
      {...(props.workspaceArea ? panelArea : {})}
      data-workspace-focus-key={props.workspaceFocusKey}
      data-workspace-unavailable={collapsible && !open ? "true" : undefined}
      onMouseDown={props.onMouseDown}
      onMouseUp={props.onMouseUp}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 max-w-full flex-col self-stretch bg-background",
        isInline
          ? maximized
            ? // Maximizing meets the sidebar border or window edge; omit the duplicate border.
              "flex-1"
            : "shrink-0 border-l border-border"
          : "w-full",
        collapsible &&
          "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-out",
        collapsible && open && "[[data-panel-animations=true]_&]:starting:w-0!",
        collapsible && !open && "pointer-events-none",
      )}
      style={
        isInline
          ? ({
              [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
              width: maximized
                ? "100%"
                : collapsible && !open
                  ? "0px"
                  : `var(${RESIZABLE_WIDTH_PROPERTY})`,
              transitionDuration: suppressWidthTransition ? "0ms" : undefined,
            } as CSSProperties)
          : undefined
      }
      data-preview-panel-mode={props.mode}
      data-preview-panel-maximized={maximized ? "true" : "false"}
    >
      {isInline && !maximized ? <RightPanelResizeHandle handlers={handlers} /> : null}
      {/* Content stays pinned to the right edge, so closing uncovers the chat
          instead of sliding the tab bar under the title bar controls. The width
          is passed through explicitly because the property does not inherit. */}
      <div
        className={cn(
          "h-full min-h-0 w-full",
          collapsible && "overflow-clip",
          collapsible && !maximized && "flex justify-end [--resizable-width:inherit]",
        )}
      >
        <div
          className={cn(
            "flex h-full min-h-0 min-w-0 flex-col",
            collapsible && !maximized && "shrink-0 [--resizable-width:inherit]",
          )}
          style={
            collapsible && !maximized
              ? { width: `calc(var(${RESIZABLE_WIDTH_PROPERTY}) - 1px)` }
              : undefined
          }
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}
