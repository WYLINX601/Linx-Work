import { createFileRoute } from "@tanstack/react-router";

import { StudioExpertsPage } from "../components/studio/StudioExpertsPage";
import { useResolvedStudioEnvironment } from "../components/studio/useStudioEnvironment";

function StudioExpertsRoute() {
  const { environmentId } = useResolvedStudioEnvironment();
  const { environment } = Route.useSearch();
  return <StudioExpertsPage environmentId={environmentId} environmentSearch={environment} />;
}

export const Route = createFileRoute("/_chat/studio/experts")({
  component: StudioExpertsRoute,
});
