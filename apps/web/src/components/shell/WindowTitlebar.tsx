import { useGT } from "gt-react";

import { isElectron } from "../../env";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { HistoryNavigationButton } from "../sidebar/SidebarChrome";
import { Badge } from "../ui/badge";
import { SidebarTrigger } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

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
    ? gt("Sidebar is unavailable in Usage")
    : gt("Toggle main sidebar");

  return (
    <div
      data-slot="window-titlebar"
      className={cn(
        "drag-region relative z-40 hidden h-(--shell-top-offset) w-full shrink-0 items-center gap-1 overflow-hidden bg-sidebar pr-2.5 md:flex wco:pr-(--workspace-native-controls-inset)",
        isMacosDesktop && !isWindowFullscreen
          ? // oxlint-disable-next-line shadcn/no-arbitrary-values -- native traffic lights require the 90px fallback before window metrics arrive
            "pl-[var(--desktop-window-controls-inset,90px)]"
          : "pl-2.5",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <div className="relative z-10 flex items-center gap-1 [-webkit-app-region:no-drag]">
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
  );
}
