import { createFileRoute, Navigate } from "@tanstack/react-router";
import { FolderPlusIcon } from "lucide-react";
import { useGT } from "gt-react";
import { openCommandPalette } from "../commandPaletteBus";
import { useProjectDomainData } from "../components/projects/projectDomain";
import { Button } from "../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { workspaceAreaProps } from "../lib/workspaceFocus";

function ProjectsIndexPage() {
  const gt = useGT();
  const { groups, ready } = useProjectDomainData();
  if (!ready) return null;
  const firstProject = groups.find((group) => !group.archived);
  if (firstProject)
    return (
      <Navigate
        to="/projects/$projectKey"
        params={{ projectKey: firstProject.projectKey }}
        replace
      />
    );
  return (
    <main {...workspaceAreaProps("projects", 1, gt("Projects"))} className="flex min-h-0 flex-1">
      <Empty size="hero" className="flex-1">
        <EmptyHeader>
          <EmptyTitle>{gt("No projects yet")}</EmptyTitle>
          <EmptyDescription>{gt("Add a project to start your first thread.")}</EmptyDescription>
          <div className="mt-4">
            <Button size="sm" onClick={() => openCommandPalette({ open: "add-project" })}>
              <FolderPlusIcon className="size-4" />
              {gt("Add project")}
            </Button>
          </div>
        </EmptyHeader>
      </Empty>
    </main>
  );
}

export const Route = createFileRoute("/_chat/projects/")({ component: ProjectsIndexPage });
