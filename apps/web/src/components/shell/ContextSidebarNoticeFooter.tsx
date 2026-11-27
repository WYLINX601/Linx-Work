import { SidebarProviderUpdatePill } from "../sidebar/SidebarProviderUpdatePill";
import { SidebarThreadUndoNotice } from "../sidebar/SidebarThreadUndoNotice";
import { SidebarUpdateArchitectureWarning } from "../sidebar/SidebarUpdatePill";
import { SidebarFooter } from "../ui/sidebar";

export function ContextSidebarNotices() {
  return (
    <>
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarThreadUndoNotice asMenuItem={false} />
    </>
  );
}

export function ContextSidebarNoticeFooter() {
  return (
    <SidebarFooter className="empty:hidden">
      <ContextSidebarNotices />
    </SidebarFooter>
  );
}
