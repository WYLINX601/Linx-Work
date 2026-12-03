import { use, useId } from "react";

import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { useTitlebarGeometryBridge } from "../shell/TitlebarSlotContext";
import { RightPanelSheet } from "../RightPanelSheet";
import { RightPanelTabs, type RightPanelTabsProps } from "../RightPanelTabs";

type ChatRightPanelProps = Omit<
  RightPanelTabsProps,
  "mode" | "inlineSize" | "maximized" | "titlebarMode" | "geometryOwnerId"
> & {
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
};

/**
 * The right panel, inline beside the chat column or as a sheet on narrow
 * layouts. Its width follows a resize drag every frame, so the width state
 * lives here rather than in ChatView.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    sheet,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const titlebarGeometry = useTitlebarGeometryBridge();
  const isBackground = use(BackgroundThreadContext) || use(HiddenThreadContext);
  const geometryOwnerId = useId();
  const syncGeometry = !sheet && !isBackground && titlebarGeometry !== null;

  const inlineSize = usePreviewPanelInlineSize({
    enabled: !sheet && !maximized,
    container: workspaceLayoutElement,
    widthStorageKey,
    onLiveResize: (nextWidth) => {
      if (syncGeometry) titlebarGeometry.setLiveRightWidth(geometryOwnerId, nextWidth);
    },
    onDragStateChange: (dragging) => {
      if (syncGeometry) titlebarGeometry.setRightDragging(geometryOwnerId, dragging);
    },
  });
  if (!sheet) {
    return (
      <RightPanelTabs
        {...tabs}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
        titlebarMode={syncGeometry ? "fused" : "inline"}
        geometryOwnerId={geometryOwnerId}
      />
    );
  }
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      onClose={onCloseSheet}
    >
      <RightPanelTabs
        {...tabs}
        mode="sheet"
        inlineSize={inlineSize}
        layoutControls={layoutControls}
      />
    </RightPanelSheet>
  );
}
