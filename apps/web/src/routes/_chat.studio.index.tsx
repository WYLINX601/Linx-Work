import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/studio/")({
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/studio/experts",
      search,
      replace: true,
    });
  },
});
