import { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { StudioDirectory } from "./StudioDirectory";
import { Link, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { BotIcon, PackageIcon, PlugIcon, ServerIcon, UsersRoundIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { ContextSidebarNoticeFooter } from "../shell/ContextSidebarNoticeFooter";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useStudioEnvironment, type StudioSubpagePath } from "./useStudioEnvironment";

const noConfig = Atom.make(null);
export function StudioContextSidebar() {
  const gt = useGT();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { environments, requestedEnvironment, resolution, selectEnvironment, canManage } =
    useStudioEnvironment();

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

  const search = requestedEnvironment ? { environment: requestedEnvironment } : {};
  const unified =
    useAtomValue(
      selectedEnvironmentId === null
        ? noConfig
        : serverEnvironment.configValueAtom(selectedEnvironmentId),
    )?.environment.capabilities.linxStudioV2 === true;

  const groups: ReadonlyArray<{
    readonly heading: string;
    readonly items: ReadonlyArray<{
      readonly to: StudioSubpagePath;
      readonly label: string;
      readonly icon: typeof BotIcon;
    }>;
  }> = [
    {
      heading: gt("Roles"),
      items: [
        { to: "/studio/experts", label: gt("Experts"), icon: BotIcon },
        { to: "/studio/suites", label: gt("Suites"), icon: UsersRoundIcon },
      ],
    },
    {
      heading: gt("Capabilities"),
      items: [
        { to: "/studio/skills", label: gt("Skills"), icon: PackageIcon },
        { to: "/studio/mcp", label: gt("MCP connections"), icon: PlugIcon },
      ],
    },
  ];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="space-y-2 px-2.5 pt-2.5 pb-2">
        <div className="flex h-8 items-center px-1">
          <h2 className="text-sm font-semibold">{gt("AI Studio")}</h2>
        </div>
        {showEnvironmentPicker && environments.length > 0 ? (
          <Select
            value={selectedEnvironmentId}
            onValueChange={(value) => {
              if (typeof value === "string" && value.length > 0) {
                selectEnvironment(EnvironmentId.make(value));
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("AI Studio environment")} className="w-full">
              <SelectValue>
                <span className="flex min-w-0 items-center gap-2">
                  <ServerIcon className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">
                    {selectedEnvironment?.label ??
                      (resolution.status === "unavailable"
                        ? resolution.requestedEnvironmentId
                        : gt("Select environment"))}
                  </span>
                  {selectedEnvironment ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        selectedEnvironment.connection.phase === "connected"
                          ? "bg-success"
                          : "bg-error",
                      )}
                    />
                  ) : null}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start">
              {environments.map((environment) => (
                <SelectItem key={environment.environmentId} value={environment.environmentId}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        environment.connection.phase === "connected" ? "bg-success" : "bg-error",
                      )}
                    />
                    <span className="truncate">{environment.label}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>
      {unified && resolution.status === "ready" ? (
        <StudioDirectory
          key={resolution.environmentId}
          environmentId={resolution.environmentId}
          search={search}
          canManage={canManage}
        />
      ) : (
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pb-2">
          {groups.map((group) => (
            <div key={group.heading} className="space-y-0.5">
              <div className="px-2 pb-1 text-2xs font-medium text-sidebar-muted-foreground/75">
                {group.heading}
              </div>
              <ul className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = pathname === item.to;
                  return (
                    <li key={item.to} className="list-none">
                      <Link
                        to={item.to}
                        search={search}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          active &&
                            "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70",
                        )}
                      >
                        <Icon className="size-4 shrink-0" strokeWidth={1.75} />
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
      <ContextSidebarNoticeFooter />
    </div>
  );
}
