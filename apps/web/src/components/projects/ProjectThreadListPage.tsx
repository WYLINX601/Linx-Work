import { Navigate, useRouter } from "@tanstack/react-router";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { useGT } from "gt-react";
import { CopyIcon, PinIcon, PinOffIcon, SettingsIcon, SquarePenIcon } from "lucide-react";
import { useEnvironmentMachines, usePrimaryEnvironmentId } from "../../state/environments";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { DomainTitlebarHeader } from "../shell/DomainTitlebarHeader";
import Sidebar from "../Sidebar";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "../ui/empty";
import { MiddleTruncate } from "../ui/middle-truncate";
import { useProjectDomainActions, useProjectDomainData } from "./projectDomain";

export function ProjectThreadListPage({ projectKey }: { projectKey: string }) {
  const gt = useGT();
  const router = useRouter();
  const { groups, threads, ready } = useProjectDomainData();
  const actions = useProjectDomainActions();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const machineByEnvironmentId = useEnvironmentMachines();
  const group = groups.find((candidate) => candidate.projectKey === projectKey);
  if (!ready) return null;
  if (group?.archived) return <Navigate to="/projects" replace />;
  if (!group)
    return (
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyTitle>{gt("Project not found")}</EmptyTitle>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void router.navigate({ to: "/projects" })}
          >
            {gt("Back to projects")}
          </Button>
        </EmptyHeader>
      </Empty>
    );
  const projectRefs = new Set(
    group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
  );
  const projectThreads = threads.filter((thread) =>
    projectRefs.has(`${thread.environmentId}:${thread.projectId}`),
  );
  const active = projectThreads.filter((thread) => thread.settledOverride !== "settled").length;
  const running = projectThreads.filter(isThreadWorking).length;
  const pinned = projectThreads.filter((thread) => thread.pinnedAt !== null).length;
  return (
    <main
      {...workspaceAreaProps("projects", 1, group.displayName)}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <DomainTitlebarHeader
        areaProxy="projects"
        titlebarContent={
          <>
            <ProjectFavicon project={group} className="size-4 shrink-0" />
            <h1 className="truncate text-xs font-semibold text-foreground">{group.displayName}</h1>
            {new Set(group.memberProjects.map((member) => member.environmentId)).size > 1 ? (
              <ProjectEnvironmentBadge
                group={group}
                primaryEnvironmentId={primaryEnvironmentId}
                machineByEnvironmentId={machineByEnvironmentId}
              />
            ) : null}
            <div className="ms-auto flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
              {actions.canPinProjectGroup(group) ? (
                <Button
                  variant="ghost-muted"
                  size="icon-sm"
                  aria-label={group.pinned ? gt("Unpin project") : gt("Pin project")}
                  onClick={() => actions.toggleProjectGroupPin(group)}
                >
                  {group.pinned ? (
                    <PinOffIcon className="size-3.5" />
                  ) : (
                    <PinIcon className="size-3.5" />
                  )}
                </Button>
              ) : null}
              <Button variant="outline" size="sm" onClick={() => actions.openSettings(group)}>
                <SettingsIcon className="size-3.5" />
                {gt("Project settings")}
              </Button>
              <Button size="sm" onClick={() => actions.newThread(group)}>
                <SquarePenIcon className="size-3.5" />
                {gt("New thread")}
              </Button>
            </div>
          </>
        }
        fallback={
          <header className="sticky top-0 z-10 shrink-0 border-b border-border/60 bg-background/95 backdrop-blur-sm">
            <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-3 px-6 py-4 min-[768px]:max-[900px]:px-4">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-card">
                  <ProjectFavicon project={group} className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h1 className="truncate text-lg font-semibold">{group.displayName}</h1>
                    {new Set(group.memberProjects.map((member) => member.environmentId)).size >
                    1 ? (
                      <ProjectEnvironmentBadge
                        group={group}
                        primaryEnvironmentId={primaryEnvironmentId}
                        machineByEnvironmentId={machineByEnvironmentId}
                      />
                    ) : null}
                  </div>
                  <div className="group/path flex min-w-0 items-center gap-1 font-mono text-xs text-muted-foreground">
                    <MiddleTruncate value={group.workspaceRoot} />
                    <span className="invisible shrink-0 group-hover/path:visible group-focus-within/path:visible pointer-coarse:visible">
                      <Button
                        variant="ghost-muted"
                        size="icon-micro"
                        aria-label={gt("Copy workspace path")}
                        onClick={() => actions.copyPath(group)}
                      >
                        <CopyIcon className="size-3" />
                      </Button>
                    </span>
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {actions.canPinProjectGroup(group) ? (
                  <Button
                    variant="ghost-muted"
                    size="icon-sm"
                    aria-label={group.pinned ? gt("Unpin project") : gt("Pin project")}
                    onClick={() => actions.toggleProjectGroupPin(group)}
                  >
                    {group.pinned ? (
                      <PinOffIcon className="size-3.5" />
                    ) : (
                      <PinIcon className="size-3.5" />
                    )}
                  </Button>
                ) : null}
                <Button variant="outline" size="sm" onClick={() => actions.openSettings(group)}>
                  <SettingsIcon className="size-3.5" />
                  {gt("Project settings")}
                </Button>
                <Button size="sm" onClick={() => actions.newThread(group)}>
                  <SquarePenIcon className="size-3.5" />
                  {gt("New thread")}
                </Button>
              </div>
            </div>
          </header>
        }
      />
      <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col px-6 min-[768px]:max-[900px]:px-4">
        {/* The workspace path and the counts live here, not in the fused bar: the bar is 40px
            and the path must stay copyable at any width. */}
        <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <div className="group/path flex min-w-0 flex-1 items-center gap-1 font-mono">
            <MiddleTruncate value={group.workspaceRoot} />
            <span className="invisible shrink-0 group-hover/path:visible group-focus-within/path:visible pointer-coarse:visible">
              <Button
                variant="ghost-muted"
                size="icon-micro"
                aria-label={gt("Copy workspace path")}
                onClick={() => actions.copyPath(group)}
              >
                <CopyIcon className="size-3" />
              </Button>
            </span>
          </div>
          <p className="shrink-0 tabular-nums">
            {gt("{active} active · {running} running · {pinned} pinned", {
              active,
              running,
              pinned,
            })}
          </p>
        </div>
        <Sidebar key={`project-page:${projectKey}`} lockedProjectKey={projectKey} projectPage />
      </div>
    </main>
  );
}
