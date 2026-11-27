import { createFileRoute } from "@tanstack/react-router";

import { StudioMcpPage } from "../components/studio/StudioMcpPage";
import { useResolvedStudioEnvironment } from "../components/studio/useStudioEnvironment";

function StudioMcpRoute() {
  const { environmentId } = useResolvedStudioEnvironment();
  return <StudioMcpPage environmentId={environmentId} />;
}

export const Route = createFileRoute("/_chat/studio/mcp")({
  component: StudioMcpRoute,
});
