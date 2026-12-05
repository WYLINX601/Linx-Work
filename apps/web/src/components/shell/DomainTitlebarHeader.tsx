import { createPortal } from "react-dom";
import { useId, type ReactNode } from "react";

import { useTitlebarSlotPortalTarget } from "./TitlebarSlotContext";

export interface DomainTitlebarHeaderProps {
  /** The page's F6 landmark; must match a `data-workspace-area` in the page body. */
  readonly areaProxy?: string;
  /** The compact single row rendered inside the 40px titlebar on desktop. */
  readonly titlebarContent: ReactNode;
  /** The original header, used on mobile and anywhere no titlebar exists. */
  readonly fallback: ReactNode;
  readonly disabled?: boolean;
}

/**
 * Projects a non-thread page's header into the one 40px titlebar. It reads the slot context
 * directly rather than the sidebar: the titlebar exists independently of any sidebar state.
 */
export function DomainTitlebarHeader({
  areaProxy,
  titlebarContent,
  fallback,
  disabled = false,
}: DomainTitlebarHeaderProps) {
  const ownerId = useId();
  const target = useTitlebarSlotPortalTarget("main", {
    enabled: !disabled,
    ownerId,
    ...(areaProxy === undefined ? {} : { areaProxy }),
  });

  if (target === null) return <>{fallback}</>;

  return createPortal(
    <div className="flex h-full min-w-0 flex-1 items-center gap-2 px-1 [-webkit-app-region:initial]">
      {titlebarContent}
    </div>,
    target,
  );
}
