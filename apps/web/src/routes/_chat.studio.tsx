import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute, Link, Outlet, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BotIcon, PackageIcon, PlugIcon, ServerIcon, UsersRoundIcon } from "lucide-react";

import {
  StudioEnvironmentProvider,
  useStudioEnvironment,
  validateStudioRouteSearch,
  type StudioSubpagePath,
} from "../components/studio/useStudioEnvironment";
import { Button } from "../components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../components/ui/empty";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { cn } from "../lib/utils";
import { workspaceAreaProps } from "../lib/workspaceFocus";

function StudioMobileHeader() {
  const gt = useGT();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { environments, requestedEnvironment, resolution, selectEnvironment } =
    useStudioEnvironment();

  const search = requestedEnvironment ? { environment: requestedEnvironment } : {};
  const showEnvironmentPicker =
    environments.length > 1 ||
    resolution.status === "disconnected" ||
    resolution.status === "unavailable";
  const selectedEnvironmentId =
    resolution.status === "ready" || resolution.status === "disconnected"
      ? resolution.environmentId
      : resolution.status === "unavailable"
        ? resolution.requestedEnvironmentId
        : null;
  const selectedEnvironment =
    resolution.status === "ready" || resolution.status === "disconnected"
      ? resolution.environment
      : null;

  const tabs: ReadonlyArray<{
    readonly to: StudioSubpagePath;
    readonly label: string;
    readonly icon: typeof BotIcon;
  }> = [
    { to: "/studio/experts", label: gt("Experts"), icon: BotIcon },
    { to: "/studio/suites", label: gt("Suites"), icon: UsersRoundIcon },
    { to: "/studio/skills", label: gt("Skills"), icon: PackageIcon },
    { to: "/studio/mcp", label: gt("MCP connections"), icon: PlugIcon },
  ];

  return (
    <div className="flex shrink-0 flex-col border-b border-border/60 bg-background px-3 pb-1 md:hidden">
      <div className="flex min-h-[var(--workspace-topbar-height)] items-center justify-between gap-2 ps-10">
        <span className="text-sm font-semibold">{gt("AI Studio")}</span>
        {showEnvironmentPicker && environments.length > 0 ? (
          <Select
            value={selectedEnvironmentId}
            onValueChange={(value) => {
              if (typeof value === "string" && value.length > 0) {
                selectEnvironment(EnvironmentId.make(value));
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("AI Studio environment")} className="max-w-48">
              <SelectValue>
                {selectedEnvironment?.label ??
                  (resolution.status === "unavailable"
                    ? resolution.requestedEnvironmentId
                    : gt("Select environment"))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {environments.map((environment) => (
                <SelectItem key={environment.environmentId} value={environment.environmentId}>
                  {environment.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>
      <nav
        aria-label={gt("AI Studio sections")}
        className="flex items-center justify-between gap-1 overflow-x-auto [scrollbar-width:none]"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = pathname === tab.to;
          return (
            <Link
              key={tab.to}
              to={tab.to}
              search={search}
              aria-current={active ? "page" : undefined}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                active && "bg-muted text-foreground",
              )}
            >
              <Icon className="hidden size-3.5 shrink-0 min-[480px]:block" />
              <span>{tab.label}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

function StudioLayout() {
  const gt = useGT();
  const { resolution, selectEnvironment } = useStudioEnvironment();

  return (
    <main
      {...workspaceAreaProps("studio", 1, gt("AI Studio"))}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <StudioMobileHeader />
      {resolution.status === "loading" ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : resolution.status === "disconnected" ? (
        <Empty className="flex-1">
          <EmptyMedia variant="icon">
            <ServerIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{gt("Environment disconnected")}</EmptyTitle>
            <EmptyDescription>
              {gt("Reconnect {label} to manage AI Studio.", {
                label: resolution.environment.label,
              })}
            </EmptyDescription>
          </EmptyHeader>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {resolution.fallbackEnvironment ? (
              <Button
                size="sm"
                onClick={() => selectEnvironment(resolution.fallbackEnvironment!.environmentId)}
              >
                {gt("Switch to {label}", { label: resolution.fallbackEnvironment.label })}
              </Button>
            ) : null}
            <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
              {gt("Open environments")}
            </Button>
          </div>
        </Empty>
      ) : resolution.status === "unavailable" ? (
        <Empty className="flex-1">
          <EmptyMedia variant="icon">
            <ServerIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{gt("Environment unavailable")}</EmptyTitle>
            <EmptyDescription>
              {gt('Environment "{environmentId}" is not available.', {
                environmentId: resolution.requestedEnvironmentId,
              })}
            </EmptyDescription>
          </EmptyHeader>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {resolution.fallbackEnvironment ? (
              <Button
                size="sm"
                onClick={() => selectEnvironment(resolution.fallbackEnvironment!.environmentId)}
              >
                {gt("Switch to {label}", { label: resolution.fallbackEnvironment.label })}
              </Button>
            ) : null}
            <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
              {gt("Open environments")}
            </Button>
          </div>
        </Empty>
      ) : resolution.status === "empty" ? (
        <Empty className="flex-1">
          <EmptyMedia variant="icon">
            <ServerIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{gt("No connected environment")}</EmptyTitle>
            <EmptyDescription>{gt("Connect an environment to manage AI Studio.")}</EmptyDescription>
          </EmptyHeader>
          <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
            {gt("Open environments")}
          </Button>
        </Empty>
      ) : (
        <StudioEnvironmentProvider
          value={{
            environmentId: resolution.environmentId,
            environment: resolution.environment,
          }}
        >
          <div
            key={resolution.environmentId}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <Outlet />
          </div>
        </StudioEnvironmentProvider>
      )}
    </main>
  );
}

export const Route = createFileRoute("/_chat/studio")({
  validateSearch: validateStudioRouteSearch,
  component: StudioLayout,
});
