import { useLocation } from "@tanstack/react-router";
import { useState } from "react";
import ThreadSidebar from "../Sidebar";
import { ProjectsContextSidebar } from "../projects/ProjectsContextSidebar";
import { SettingsSidebarNav } from "../settings/SettingsSidebarNav";
import type { SidebarRouteReveal } from "../sidebar/routeReveal";
import { StudioContextSidebar } from "../studio/StudioContextSidebar";
import { TasksContextSidebar } from "../tasks/TasksContextSidebar";
import type { ContextSidebarMode } from "./domainNavigation";

export function ContextSidebarHost({
  mode,
  isMobile,
}: {
  mode: ContextSidebarMode;
  isMobile: boolean;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const [routeReveal] = useState<SidebarRouteReveal>(() => ({
    observedKey: null,
    pendingKey: null,
  }));
  if (!isMobile && mode.kind === "none") return null;
  if (!isMobile && mode.kind === "settings") {
    return <SettingsSidebarNav pathname={pathname} hostedInSidebar />;
  }
  if (!isMobile && mode.kind === "projects-list") return <ProjectsContextSidebar />;
  if (!isMobile && mode.kind === "tasks") return <TasksContextSidebar />;
  if (!isMobile && mode.kind === "studio") return <StudioContextSidebar />;
  if (mode.kind === "project-threads") {
    return <ThreadSidebar key={`project:${mode.projectKey}`} lockedProjectKey={mode.projectKey} />;
  }
  return <ThreadSidebar key="home" routeReveal={routeReveal} />;
}
