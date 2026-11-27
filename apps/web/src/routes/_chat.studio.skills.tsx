import { createFileRoute } from "@tanstack/react-router";

import { StudioSkillsPage } from "../components/studio/StudioSkillsPage";
import { useResolvedStudioEnvironment } from "../components/studio/useStudioEnvironment";

function StudioSkillsRoute() {
  const { environmentId } = useResolvedStudioEnvironment();
  return <StudioSkillsPage environmentId={environmentId} />;
}

export const Route = createFileRoute("/_chat/studio/skills")({
  component: StudioSkillsRoute,
});
