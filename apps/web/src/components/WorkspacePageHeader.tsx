import { createPortal } from "react-dom";
import { type ComponentPropsWithoutRef, useContext, useId } from "react";

import { cn } from "../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";
import { TitlebarSlotContext, useTitlebarSlotPortalTarget } from "./shell/TitlebarSlotContext";

export interface WorkspacePageHeaderProps extends ComponentPropsWithoutRef<"header"> {
  readonly electron?: boolean;
  readonly reserveNativeControls?: boolean;
  /** Project this header's children into the 40px titlebar on desktop. */
  readonly fuseToTitlebar?: boolean;
  /** The F6 landmark this header's page owns; forwarded to the titlebar proxy. */
  readonly areaProxy?: string;
}

export function WorkspacePageHeader({
  electron = false,
  reserveNativeControls = electron,
  className,
  fuseToTitlebar = false,
  areaProxy,
  children,
  ...props
}: WorkspacePageHeaderProps) {
  const slots = useContext(TitlebarSlotContext);
  const ownerId = useId();
  const target = useTitlebarSlotPortalTarget("main", {
    enabled: fuseToTitlebar,
    ownerId,
    ...(areaProxy === undefined ? {} : { areaProxy }),
  });
  const hasSlot = slots !== null && slots.slots.main !== null;

  if (fuseToTitlebar && target !== null) {
    return createPortal(
      <div className="flex h-full min-w-0 flex-1 items-center gap-2 px-1 [-webkit-app-region:initial]">
        {children}
      </div>,
      target,
    );
  }

  // A page whose header is purely a drag strip adds nothing under a real titlebar; on desktop
  // the 52px band would be dead space above identical content.
  if (fuseToTitlebar && hasSlot) return null;

  return (
    <header
      className={cn(
        "flex h-[var(--workspace-topbar-height)]! min-h-[var(--workspace-topbar-height)]! max-h-[var(--workspace-topbar-height)]! shrink-0 items-center gap-3 pl-(--workspace-gutter-start) pr-(--workspace-gutter-end) [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left,padding-right] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
        electron && "drag-region-mobile",
        reserveNativeControls && "max-md:wco:pr-(--workspace-native-controls-inset)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        className,
      )}
      {...props}
    >
      {children}
    </header>
  );
}
