import { useGT } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { HistoryNavigationButton } from "../sidebar/SidebarChrome";
import { Badge } from "../ui/badge";
import { SidebarTrigger, useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { type TitlebarRightTrackView, useTitlebarSlotHost } from "./TitlebarSlotContext";

const DEFAULT_TRACK_VIEW: TitlebarRightTrackView = {
  hasActiveOwner: false,
  open: false,
  maximized: false,
};

export function WindowTitlebar({
  isMacosDesktop,
  isWindowFullscreen,
  sidebarUnavailable,
}: {
  isMacosDesktop: boolean;
  isWindowFullscreen: boolean;
  sidebarUnavailable: boolean;
}) {
  const gt = useGT();
  const { state: sidebarState } = useSidebar();
  const slotHost = useTitlebarSlotHost();
  const mainAreaProxy = slotHost?.mainAreaProxy ?? "conversation";
  const titlebarRef = useRef<HTMLDivElement | null>(null);
  const controlsMeasureRef = useRef<HTMLDivElement | null>(null);
  const [titlebarVisible, setTitlebarVisible] = useState(true);
  const setControlsWidth = slotHost?.setControlsWidth ?? null;
  const trackView = slotHost?.trackView ?? DEFAULT_TRACK_VIEW;

  const trackMode =
    !trackView.hasActiveOwner || !trackView.open
      ? "closed"
      : trackView.maximized
        ? "maximized"
        : "open";
  const isMainHidden = trackView.hasActiveOwner && trackView.open && trackView.maximized;
  const isRightInert = trackMode === "closed";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks titlebar display visibility and controlsSlot width via observeResize directly to rightTrack
  useLayoutEffect(() => {
    const titlebar = titlebarRef.current;
    const controlsMeasure = controlsMeasureRef.current;
    if (!titlebar || !controlsMeasure || !setControlsWidth) return;
    const syncControlsWidth = () => {
      const display = getComputedStyle(titlebar).display;
      setTitlebarVisible(display !== "none");
      const width = display === "flex" ? controlsMeasure.getBoundingClientRect().width : 0;
      setControlsWidth(width);
    };
    syncControlsWidth();
    return observeResize([controlsMeasure, titlebar], syncControlsWidth);
  }, [setControlsWidth]);

  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;
  const sidebarLabel = sidebarUnavailable
    ? gt`Sidebar is unavailable in Usage`
    : gt`Toggle main sidebar`;

  return (
    <div
      ref={titlebarRef}
      data-slot="window-titlebar"
      className="drag-region relative z-40 hidden h-(--shell-top-offset) w-full shrink-0 items-center gap-0 overflow-x-clip overflow-y-visible bg-sidebar pr-0 md:flex"
    >
      {backdropVariant ? (
        <div aria-hidden className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          <SidebarStageBackdrop variant={backdropVariant} />
        </div>
      ) : null}
      <div
        data-slot="titlebar-sidebar"
        className={cn(
          "relative z-10 box-border flex min-w-max shrink-0 items-center",
          "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:[transition-duration:var(--panel-animation-duration)] [[data-panel-animations=true]_&]:ease-out",
          isMacosDesktop && !isWindowFullscreen
            ? // oxlint-disable-next-line shadcn/no-arbitrary-values -- native traffic lights require the 90px fallback before window metrics arrive
              "pl-[var(--desktop-window-controls-inset,90px)]"
            : "pl-2.5",
        )}
        style={{
          width:
            !sidebarUnavailable && sidebarState === "expanded"
              ? "calc(var(--global-nav-rail-width) + var(--sidebar-width))"
              : "var(--global-nav-rail-width)",
        }}
      >
        <div className="flex items-center gap-1 [-webkit-app-region:no-drag]">
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <SidebarTrigger
                aria-label={sidebarLabel}
                className="relative top-auto translate-y-0"
                disabled={sidebarUnavailable}
                variant={backdropVariant ? "media-navigation" : "ghost"}
              />
            </TooltipTrigger>
            <TooltipPopup side="bottom">{sidebarLabel}</TooltipPopup>
          </Tooltip>
          {isElectron ? (
            <>
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </>
          ) : null}
          {pillLabel ? (
            <div className="ml-1 flex h-7 items-center">
              <Badge data-environment-identification="pill" size="sm" variant="secondary">
                {pillLabel}
              </Badge>
            </div>
          ) : null}
        </div>
      </div>
      <div
        ref={titlebarVisible ? slotHost?.slotRefs.main : undefined}
        data-slot="titlebar-main-slot"
        data-workspace-area-proxy={mainAreaProxy}
        inert={isMainHidden}
        className={cn(
          "relative z-10 flex h-full min-w-0 flex-1 items-center [-webkit-app-region:initial]",
          isMainHidden && "hidden",
        )}
      />
      <div
        ref={slotHost?.slotRefs.rightTrack}
        data-slot="titlebar-right-track"
        className={cn(
          "relative z-10 flex h-full items-center [-webkit-app-region:initial]",
          trackMode === "maximized"
            ? "min-w-0 flex-1"
            : cn("shrink-0", trackMode === "open" ? "overflow-visible" : "overflow-hidden"),
        )}
        style={
          trackMode === "maximized"
            ? undefined
            : {
                width:
                  trackMode === "open"
                    ? "max(0px, calc(var(--titlebar-right-width, 0px) - var(--titlebar-controls-width, 0px)))"
                    : "0px",
              }
        }
      >
        {trackMode === "open" ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={gt`Resize workspace panel`}
            data-slot="titlebar-split-divider"
            className="group relative z-20 flex h-full w-px shrink-0 cursor-col-resize touch-none select-none items-center justify-center [-webkit-app-region:no-drag] [[data-track-collapsed=true]_&]:hidden"
            {...slotHost?.rightResizeHandlers}
          >
            <span
              aria-hidden
              className="absolute inset-y-0 -inset-x-[4.5px] [-webkit-app-region:no-drag]"
            />
            <span
              aria-hidden
              className="pointer-events-none h-4.5 w-px bg-border/80 transition-all duration-150 group-hover:h-full group-hover:bg-border group-active:h-full group-active:bg-primary/60 [[data-right-resizing=true]_&]:h-full [[data-right-resizing=true]_&]:bg-primary/60"
            />
          </div>
        ) : null}
        <div
          ref={titlebarVisible ? slotHost?.slotRefs.right : undefined}
          data-slot="titlebar-right-slot"
          data-workspace-area-proxy="panel"
          inert={isRightInert}
          className="flex h-full min-w-0 flex-1 items-center overflow-x-clip overflow-y-visible [-webkit-app-region:initial]"
        />
      </div>
      <div
        ref={controlsMeasureRef}
        className="relative z-10 flex h-full shrink-0 items-center overflow-visible"
      >
        <div
          ref={titlebarVisible ? slotHost?.slotRefs.controls : undefined}
          data-slot="titlebar-controls-slot"
          data-workspace-area-proxy={
            trackView.hasActiveOwner && trackView.open ? "panel" : mainAreaProxy
          }
          className="relative flex h-full shrink-0 items-center gap-1 overflow-visible pr-2.5 pl-1 not-empty:[-webkit-app-region:no-drag] wco:pr-(--workspace-native-controls-inset)"
        />
      </div>
    </div>
  );
}
