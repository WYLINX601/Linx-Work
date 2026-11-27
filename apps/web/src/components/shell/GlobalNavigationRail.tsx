import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChartNoAxesColumnIcon,
  FoldersIcon,
  ListTodoIcon,
  SettingsIcon,
  // oxlint-disable-next-line t3code/no-sparkles-icon -- AI Studio uses the dedicated navigation glyph from its design.
  SparklesIcon,
} from "lucide-react";
import { useEffect, useId, type MouseEvent, type ReactNode } from "react";
import { APP_BASE_NAME } from "../../branding";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { useClientSettings } from "../../hooks/useSettings";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useStableCallback } from "../../hooks/useStableCallback";
import { formatShortcutLabel } from "../../keybindings";
import { readThreadTargetProjectKey } from "../../lib/contextualThreadLocation";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import {
  buildSidebarProjectPickerEntries,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  useIssuesSupported,
  usePullRequestsSupported,
} from "../../state/environments";
import { readThreadShell, useProjects, useQuietThreadShells } from "../../state/entities";
import { LinxMark } from "../brand/LinxMark";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveSidebarFolderDot, resolveSidebarThreadStatus } from "../Sidebar.logic";
import { SidebarUpdatePill } from "../sidebar/SidebarUpdatePill";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  resolveActiveRailItem,
  resolveContextSidebarMode,
  type ActiveRailItem,
} from "./domainNavigation";
import {
  domainRouteMemory,
  resolveRailItemClick,
  startDomainRouteMemoryTracking,
} from "./domainRouteMemory";
import { resolveAliveDomainHref } from "./domainRouteLiveness";

const DOT_CLASS = { attention: "bg-warning", failed: "bg-error", working: "bg-info" } as const;

function RailItem({
  label,
  active,
  children,
  description,
  dot,
  dotPosition = "default",
  onClick,
  onContextMenu,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly children: ReactNode;
  readonly description?: string;
  readonly dot?: keyof typeof DOT_CLASS | null;
  readonly dotPosition?: "default" | "pinned";
  readonly onClick: () => void;
  readonly onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const descriptionId = useId();
  return (
    <Tooltip>
      <TooltipTrigger
        delay={150}
        render={
          <button
            type="button"
            aria-label={label}
            aria-describedby={description ? descriptionId : undefined}
            aria-current={active ? "page" : undefined}
            onClick={onClick}
            onContextMenu={onContextMenu}
            onKeyDown={onContextMenu ? openContextMenuFromKeyboard : undefined}
            className={cn(
              "relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-sidebar-muted-foreground outline-none transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active &&
                "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
            )}
          >
            {active ? (
              <span
                aria-hidden="true"
                className="absolute left-0 top-2.5 h-4 w-0.5 rounded-full bg-primary"
              />
            ) : null}
            {children}
            {dot ? (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute size-1.5 rounded-full ring-2",
                  dotPosition === "pinned" ? "right-[4px] top-[4px]" : "right-[5px] top-[5px]",
                  DOT_CLASS[dot],
                  active ? "ring-sidebar-row-active" : "ring-sidebar",
                )}
              />
            ) : null}
            {description ? (
              <span id={descriptionId} className="sr-only">
                {description}
              </span>
            ) : null}
          </button>
        }
      />
      <TooltipPopup side="right" sideOffset={8}>
        <span className="flex flex-col gap-0.5">
          <span>{label}</span>
          {description ? <span className="text-muted-foreground">{description}</span> : null}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

export function GlobalNavigationRail() {
  const gt = useGT();
  const router = useRouter();
  const { pathname, matches } = useRouterState({
    select: (state) => ({ pathname: state.location.pathname, matches: state.matches }),
  });
  const { open, setOpen } = useSidebar();
  const groups = useSidebarProjectGroups();
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const threads = useQuietThreadShells();
  const { isReady: environmentsReady, environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const handleNewThread = useNewThreadHandler();
  const { canPinProjectGroup, setProjectGroupPinned } = useProjectPin();
  const pinned = groups.filter((group) => group.pinned && !group.archived);
  const pinnedProjectKeys = new Set(pinned.map((group) => group.projectKey));
  const getPinnedProjectKeys = useStableCallback(() => pinnedProjectKeys);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shell subscription records resolved routes in session memory
  useEffect(
    () => startDomainRouteMemoryTracking(router, domainRouteMemory, getPinnedProjectKeys),
    [router, getPinnedProjectKeys],
  );
  const resolveAliveHref = (href: string) =>
    resolveAliveDomainHref(href, {
      environmentsReady,
      environmentIds: new Set(environments.map((environment) => environment.environmentId)),
      projectExists: (key) => groups.some((group) => group.projectKey === key && !group.archived),
      threadExists: (ref, projectKey) => {
        if (!connectedIds.includes(ref.environmentId as EnvironmentId)) return false;
        const thread = readThreadShell(
          scopeThreadRef(ref.environmentId as EnvironmentId, ref.threadId as ThreadId),
        );
        return (
          thread !== null &&
          thread.deletedAt === null &&
          thread.archivedAt === null &&
          (projectKey === null ||
            groups.some(
              (group) =>
                group.projectKey === projectKey &&
                group.memberProjectRefs.some(
                  (member) =>
                    member.environmentId === thread.environmentId &&
                    member.projectId === thread.projectId,
                ),
            ))
        );
      },
      draft: (id) => {
        const draft = useComposerDraftStore.getState().getDraftSession(id as DraftId);
        return draft
          ? {
              projectKey:
                readThreadTargetProjectKey({ kind: "draft", draftId: id as DraftId }) ??
                draft.logicalProjectKey,
              promotedTo: draft.promotedTo ?? null,
            }
          : null;
      },
      promotedDraft: (id) =>
        useComposerDraftStore.getState().getPromotedDraftRedirect(id as DraftId),
      isRegisteredPath: (path) => {
        const routeMatches = router.matchRoutes(path);
        return (
          routeMatches.length > 1 &&
          !routeMatches.some((match) => match.globalNotFound || match.status === "notFound")
        );
      },
    });
  const derived = resolveActiveRailItem(pathname, pinnedProjectKeys);
  const threadMatch = matches.find((match) => match.routeId === "/_chat/$environmentId/$threadId");
  const active: ActiveRailItem =
    derived.kind === "domain" &&
    derived.domain === "home" &&
    pathname.split("/").length === 3 &&
    !pathname.startsWith("/draft/") &&
    !pathname.startsWith("/linked/") &&
    (!threadMatch ||
      (environmentsReady &&
        !environments.some(
          (environment) => environment.environmentId === threadMatch.params.environmentId,
        )))
      ? { kind: "none" }
      : derived;
  const click = (item: Exclude<ActiveRailItem, { kind: "none" }>) => {
    const action = resolveRailItemClick(item, domainRouteMemory, {
      activeItem: active,
      currentPathname: pathname,
      pinnedProjectKeys,
      sidebarOpen: open,
      hasContextSidebar: resolveContextSidebarMode(pathname).kind !== "none",
      pullRequestsSupported,
      issuesSupported,
      resolveAliveHref: (href) =>
        (!pullRequestsSupported &&
          issuesSupported &&
          href.split(/[?#]/, 1)[0] === "/pull-requests") ||
        (!issuesSupported && pullRequestsSupported && href.split(/[?#]/, 1)[0] === "/issues")
          ? null
          : resolveAliveHref(href),
    });
    if (action.kind === "expand-sidebar") setOpen(true);
    if (action.kind === "navigate") {
      if (action.expandSidebar) setOpen(true);
      void router.navigate({ href: action.href });
    }
  };
  const openProjectMenu = async (
    group: SidebarProjectSnapshot,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const position =
      "clientX" in event ? { x: event.clientX, y: event.clientY } : { x: rect.right, y: rect.top };
    const source = contextMenuSourceOf(event);
    const result = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "new-thread", label: gt("New thread") },
          { id: "settings", label: gt("Open project settings"), icon: "settings" },
          {
            id: "unpin",
            label: gt("Unpin"),
            icon: "pin-off",
            disabled: !canPinProjectGroup(group),
          },
        ],
        position,
        source,
      ),
    );
    if (result._tag === "Failure") return;
    if (result.value === "unpin") setProjectGroupPinned(group, false);
    if (result.value === "settings")
      void router.navigate({
        to: "/settings/projects",
        search: {
          project: getSidebarProjectSettingsKey(group, groupingSettings, projects),
          machine: undefined,
          checkout: undefined,
        },
      });
    if (result.value === "new-thread") {
      const [entry] = buildSidebarProjectPickerEntries({
        groups: [group],
        preferredProjectRef: null,
      });
      const target = entry?.targetProject ?? group;
      const options = { routeProjectKey: group.projectKey, replace: false };
      void handleNewThread(scopeProjectRef(target.environmentId, target.id), options);
    }
  };
  const attention = threads.some(
    (thread) =>
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      ["approval", "input", "request"].includes(resolveSidebarThreadStatus(thread)),
  );
  const domainActive = (domain: string) => active.kind === "domain" && active.domain === domain;
  const settingsShortcut = formatShortcutLabel({
    key: ",",
    modKey: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
  });
  return (
    <nav
      {...workspaceAreaProps("global-nav-rail", -1)}
      role="navigation"
      aria-label={gt("Primary navigation")}
      className="relative z-25 flex h-full min-h-0 w-12 shrink-0 flex-col items-center bg-sidebar px-1.5 py-2"
    >
      <div className="flex shrink-0 flex-col gap-1">
        <RailItem
          label={gt("Home · {appName}", { appName: APP_BASE_NAME })}
          active={domainActive("home")}
          onClick={() => click({ kind: "domain", domain: "home" })}
          dot={attention ? "attention" : null}
          {...(attention ? { description: gt("Threads need your attention") } : {})}
        >
          <LinxMark size={22} tone="auto" decorative />
        </RailItem>
        <RailItem
          label={gt("Projects")}
          active={domainActive("projects")}
          onClick={() => click({ kind: "domain", domain: "projects" })}
        >
          <FoldersIcon size={18} strokeWidth={1.75} />
        </RailItem>
        <RailItem
          label={gt("Tasks")}
          active={domainActive("tasks")}
          onClick={() => click({ kind: "domain", domain: "tasks" })}
        >
          <ListTodoIcon size={18} strokeWidth={1.75} />
        </RailItem>
        <RailItem
          label={gt("AI Studio")}
          active={domainActive("studio")}
          onClick={() => click({ kind: "domain", domain: "studio" })}
        >
          <SparklesIcon size={18} strokeWidth={1.75} />
        </RailItem>
      </div>
      {pinned.length > 0 ? (
        <>
          <div aria-hidden="true" className="my-1.5 h-px w-5 shrink-0 bg-sidebar-border/60" />
          <ul
            role="list"
            aria-label={gt("Pinned projects")}
            className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {pinned.map((group) => {
              const unsettled = threads.filter(
                (thread) =>
                  thread.archivedAt === null &&
                  thread.deletedAt === null &&
                  thread.settledOverride !== "settled" &&
                  group.memberProjectRefs.some(
                    (ref) =>
                      ref.environmentId === thread.environmentId &&
                      ref.projectId === thread.projectId,
                  ),
              );
              const dot = resolveSidebarFolderDot(unsettled);
              return (
                <li key={group.projectKey} className="shrink-0">
                  <RailItem
                    label={group.displayName}
                    description={gt("{count} unsettled threads", { count: unsettled.length })}
                    active={
                      active.kind === "pinned-project" && active.projectKey === group.projectKey
                    }
                    dot={dot === "unread" ? null : dot}
                    dotPosition="pinned"
                    onClick={() => click({ kind: "pinned-project", projectKey: group.projectKey })}
                    onContextMenu={(event) => {
                      void openProjectMenu(group, event);
                    }}
                  >
                    <ProjectFavicon
                      project={group}
                      className="pinned-project-favicon size-[22px] shrink-0"
                    />
                  </RailItem>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      <div className="min-h-0 flex-1" />
      <div aria-hidden="true" className="my-1.5 h-px w-5 shrink-0 bg-sidebar-border/60" />
      <div className="flex shrink-0 flex-col items-center gap-1">
        <RailItem
          label={gt("Usage")}
          active={domainActive("usage")}
          onClick={() => click({ kind: "domain", domain: "usage" })}
        >
          <ChartNoAxesColumnIcon size={18} strokeWidth={1.75} />
        </RailItem>
        <RailItem
          label={gt("Settings ({shortcut})", { shortcut: settingsShortcut })}
          active={domainActive("settings")}
          onClick={() => click({ kind: "domain", domain: "settings" })}
        >
          <SettingsIcon size={18} strokeWidth={1.75} />
        </RailItem>
        <SidebarUpdatePill placement="rail" />
      </div>
    </nav>
  );
}
