import { Link, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CircleDotIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { ContextSidebarNoticeFooter } from "../shell/ContextSidebarNoticeFooter";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

export function TasksContextSidebar() {
  const gt = useGT();
  const pathname = useLocation({ select: (location) => location.pathname });
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();

  const isPullRequestsActive = pathname === "/pull-requests";
  const isIssuesActive = pathname === "/issues";

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="px-2.5 pt-2.5 pb-2">
        <div className="flex h-8 items-center px-1">
          <h2 className="text-sm font-semibold">{gt("Tasks")}</h2>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={isPullRequestsActive}
              className={cn(
                "h-9 gap-2.5 px-2.5 text-sm font-medium",
                isPullRequestsActive &&
                  "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
              )}
              render={
                <Link
                  to="/pull-requests"
                  search={readPullRequestListPreferences()}
                  aria-current={isPullRequestsActive ? "page" : undefined}
                />
              }
            >
              <PullRequestGlyph.pullRequest className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{gt("Pull requests")}</span>
              {!pullRequestsSupported ? (
                <span className="shrink-0 text-2xs font-normal text-sidebar-muted-foreground/75">
                  {gt("Unavailable")}
                </span>
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              isActive={isIssuesActive}
              className={cn(
                "h-9 gap-2.5 px-2.5 text-sm font-medium",
                isIssuesActive &&
                  "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
              )}
              render={
                <Link
                  to="/issues"
                  search={readIssueListPreferences()}
                  aria-current={isIssuesActive ? "page" : undefined}
                />
              }
            >
              <CircleDotIcon className="size-4 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate">
                {gt("Issues", { $context: "sidebar link to the list of issues" })}
              </span>
              {!issuesSupported ? (
                <span className="shrink-0 text-2xs font-normal text-sidebar-muted-foreground/75">
                  {gt("Unavailable")}
                </span>
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
      <ContextSidebarNoticeFooter />
    </div>
  );
}
