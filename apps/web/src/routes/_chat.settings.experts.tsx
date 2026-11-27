import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/settings/experts")({
  validateSearch: (raw: Record<string, unknown>): { readonly environmentId?: EnvironmentId } =>
    typeof raw.environmentId === "string" && raw.environmentId.trim().length > 0
      ? { environmentId: EnvironmentId.make(raw.environmentId.trim()) }
      : {},
  beforeLoad: ({ search }) => {
    const environment =
      search.environmentId ??
      (typeof search.machine === "string" && search.machine.trim().length > 0
        ? search.machine.trim()
        : undefined);
    throw redirect({
      to: "/studio/experts",
      search: environment ? { environment } : {},
      replace: true,
    });
  },
});
