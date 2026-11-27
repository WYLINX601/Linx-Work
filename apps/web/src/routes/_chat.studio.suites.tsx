import { createFileRoute } from "@tanstack/react-router";

import { StudioSuitesPage } from "../components/studio/StudioSuitesPage";
import { useResolvedStudioEnvironment } from "../components/studio/useStudioEnvironment";

function StudioSuitesRoute() {
  const { environmentId } = useResolvedStudioEnvironment();
  return <StudioSuitesPage environmentId={environmentId} />;
}

export const Route = createFileRoute("/_chat/studio/suites")({
  component: StudioSuitesRoute,
});
