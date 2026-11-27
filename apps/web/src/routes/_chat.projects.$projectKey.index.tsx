import { createFileRoute } from "@tanstack/react-router";
import { ProjectThreadListPage } from "../components/projects/ProjectThreadListPage";

export const Route = createFileRoute("/_chat/projects/$projectKey/")({
  component: ProjectIndexRoute,
});

function ProjectIndexRoute() {
  const { projectKey } = Route.useParams();
  return <ProjectThreadListPage key={projectKey} projectKey={projectKey} />;
}
