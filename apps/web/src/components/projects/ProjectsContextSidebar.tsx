import { Link, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  FolderPlusIcon,
  MoreHorizontalIcon,
  PinIcon,
  SearchIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react";
import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { openCommandPalette } from "../../commandPaletteBus";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { useEnvironmentMachines, usePrimaryEnvironmentId } from "../../state/environments";
import { cn } from "../../lib/utils";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { ContextSidebarNoticeFooter } from "../shell/ContextSidebarNoticeFooter";
import { useResolveAliveHref } from "../shell/useResolveAliveHref";
import { SidebarFolderDrop } from "../sidebar/SidebarFolderDrop";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarInput } from "../ui/sidebar";
import {
  useEnterProjectInteraction,
  useProjectDomainActions,
  useProjectDomainData,
} from "./projectDomain";

export function ProjectsContextSidebar() {
  const gt = useGT();
  const { projectKey } = useParams({ strict: false });
  const { groups, threads, ready } = useProjectDomainData();
  const actions = useProjectDomainActions();
  const resolveAliveHref = useResolveAliveHref();
  const enterProjectInteraction = useEnterProjectInteraction(resolveAliveHref);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const machineByEnvironmentId = useEnvironmentMachines();
  const [query, setQuery] = useState("");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const search = query.trim().toLocaleLowerCase();
  const filtered = groups.filter(
    (group) =>
      !search ||
      `${group.displayName}\n${group.workspaceRoot}`.toLocaleLowerCase().includes(search),
  );
  const pinned = filtered.filter((group) => !group.archived && group.pinned);
  const unpinned = filtered.filter((group) => !group.archived && !group.pinned);
  const archived = filtered.filter((group) => group.archived);
  const activeCountByProject = new Map<string, number>();
  for (const thread of threads) {
    if (thread.settledOverride === "settled") continue;
    const key = `${thread.environmentId}:${thread.projectId}`;
    activeCountByProject.set(key, (activeCountByProject.get(key) ?? 0) + 1);
  }
  const renderProject = (group: (typeof groups)[number]) => {
    const count = group.memberProjectRefs.reduce(
      (sum, ref) => sum + (activeCountByProject.get(`${ref.environmentId}:${ref.projectId}`) ?? 0),
      0,
    );
    const rowClassName = cn(
      "flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      projectKey === group.projectKey &&
        "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70",
    );
    const rowContent = (
      <>
        <ProjectFavicon project={group} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{group.displayName}</span>
        {new Set(group.memberProjects.map((member) => member.environmentId)).size > 1 ? (
          <ProjectEnvironmentBadge
            group={group}
            primaryEnvironmentId={primaryEnvironmentId}
            machineByEnvironmentId={machineByEnvironmentId}
          />
        ) : null}
        <span className="flex shrink-0 items-center gap-1.5 group-hover/project:invisible group-focus-within/project:invisible">
          {group.pinned ? <PinIcon className="size-3 text-sidebar-muted-foreground/60" /> : null}
          {count > 0 ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground">{count}</span>
          ) : null}
        </span>
      </>
    );
    const rowEventProps = {
      onKeyDown: (event: KeyboardEvent<HTMLAnchorElement>) => {
        if (!group.archived && event.shiftKey && event.key === "Enter") {
          event.preventDefault();
          enterProjectInteraction(group);
          return;
        }
        openContextMenuFromKeyboard(event);
      },
      ...(!group.archived
        ? {
            onDoubleClick: (event: MouseEvent<HTMLAnchorElement>) => {
              event.preventDefault();
              enterProjectInteraction(group);
            },
          }
        : {}),
      onContextMenu: (event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        void actions.showMenu(
          group,
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        );
      },
    };
    return (
      <li key={group.projectKey} className="group/project relative list-none">
        {group.archived ? (
          <Link
            to="/settings/projects"
            search={{
              project: actions.settingsKey(group),
              machine: undefined,
              checkout: undefined,
            }}
            className={rowClassName}
            {...rowEventProps}
          >
            {rowContent}
          </Link>
        ) : (
          <Link
            to="/projects/$projectKey"
            params={{ projectKey: group.projectKey }}
            aria-current={projectKey === group.projectKey ? "page" : undefined}
            className={rowClassName}
            {...rowEventProps}
          >
            {rowContent}
          </Link>
        )}
        <div
          className="absolute inset-y-0 right-1 flex items-center rounded-md bg-sidebar invisible group-hover/project:visible group-focus-within/project:visible pointer-coarse:visible"
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {!group.archived ? (
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt("New thread in {project}", { project: group.displayName })}
              onClick={(event) => {
                // The second click of a double click already found its new thread.
                if (event.detail > 1) return;
                actions.newThread(group);
              }}
            >
              <SquarePenIcon className="size-3.5" />
            </Button>
          ) : null}
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt("Project actions for {project}", { project: group.displayName })}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              void actions.showMenu(
                group,
                { x: rect.right, y: rect.bottom },
                contextMenuSourceOf(event),
              );
            }}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        </div>
      </li>
    );
  };
  return (
    <SidebarFolderDrop>
      <div className="space-y-2 px-2.5 pt-2.5 pb-2">
        <div className="flex h-8 items-center justify-between px-1">
          <h2 className="text-sm font-semibold">{gt("Projects")}</h2>
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={gt("Add project")}
            onClick={() => openCommandPalette({ open: "add-project" })}
          >
            <FolderPlusIcon className="size-4" />
          </Button>
        </div>
        <div className="flex h-8 min-w-0 items-center gap-2 rounded-md bg-sidebar-control-surface px-2">
          <SearchIcon className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
          <SidebarInput
            aria-label={gt("Search projects")}
            placeholder={gt("Search projects")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <Button
              variant="ghost-muted"
              size="icon-micro"
              aria-label={gt("Clear project search")}
              onClick={() => setQuery("")}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
        {pinned.length ? (
          <>
            <div className="px-2 pb-1 text-2xs font-medium text-sidebar-muted-foreground/75">
              {gt("Pinned")}
            </div>
            <ul>{pinned.map(renderProject)}</ul>
            {unpinned.length > 0 ? (
              <div className="px-2 pt-3 pb-1 text-2xs font-medium text-sidebar-muted-foreground/75">
                {gt("All projects")}
              </div>
            ) : null}
          </>
        ) : null}
        <ul>{unpinned.map(renderProject)}</ul>
        {archived.length ? (
          <div className="mt-3">
            <CollapsibleSectionHeader
              expanded={archivedExpanded}
              onClick={() => setArchivedExpanded(!archivedExpanded)}
              accessory={<span className="tabular-nums">{archived.length}</span>}
            >
              {gt("Archived")}
            </CollapsibleSectionHeader>
            {archivedExpanded ? <ul>{archived.map(renderProject)}</ul> : null}
          </div>
        ) : null}
        {ready && filtered.length === 0 ? (
          <p className="px-2 py-4 text-xs text-sidebar-muted-foreground">
            {search ? gt("No matching projects") : gt("No projects yet")}
          </p>
        ) : null}
      </div>
      <ContextSidebarNoticeFooter />
    </SidebarFolderDrop>
  );
}
