import { createFileRoute } from "@tanstack/react-router";

// The chat layout keeps the same view mounted through draft promotion.
export const Route = createFileRoute("/_chat/projects/$projectKey/draft/$draftId")({
  component: () => null,
});
