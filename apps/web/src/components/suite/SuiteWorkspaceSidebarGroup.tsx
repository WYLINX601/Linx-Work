import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  LinxSuiteWorkspaceCatalog,
  ProjectId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  MoreHorizontalIcon,
  PlusIcon,
  UsersRoundIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { cn, randomUUID } from "../../lib/utils";
import {
  closeSuiteContext,
  openSuiteContext,
  openSuiteMember,
  previewSuiteContextClose,
} from "../../state/linxSuite";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export interface SidebarSuiteWorkspace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly context: LinxSuiteWorkspaceCatalog["contexts"][number];
}

export function SuiteWorkspaceCreateMenu({
  environmentId,
  projectId,
  suites,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly suites: LinxSuiteWorkspaceCatalog["suites"];
  readonly onNavigate: (ref: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const canOpenContext = useAtomValue(openSuiteContext.permissionAtom(environmentId));
  const canOpenMember = useAtomValue(openSuiteMember.permissionAtom(environmentId));
  const openContext = useAtomCommand(openSuiteContext);
  const openMember = useAtomCommand(openSuiteMember);
  const [busy, setBusy] = useState(false);
  const pendingRequests = useRef(new Map<string, string>());
  const create = async (suite: LinxSuiteWorkspaceCatalog["suites"][number], memberKey: string) => {
    const key = JSON.stringify([suite.suiteId, suite.revision]);
    const clientRequestId = pendingRequests.current.get(key) ?? randomUUID();
    pendingRequests.current.set(key, clientRequestId);
    setBusy(true);
    const context = await openContext({
      environmentId,
      input: {
        suiteId: suite.suiteId,
        revision: suite.revision,
        projectId,
        scope: { kind: "project" },
        clientRequestId,
      },
    });
    if (context._tag === "Success") {
      const member = await openMember({
        environmentId,
        input: {
          suiteContextId: context.value.suiteContextId,
          memberKey,
        },
      });
      if (member._tag === "Success") {
        pendingRequests.current.delete(key);
        onNavigate(scopeThreadRef(environmentId, member.value.threadId));
      }
    }
    setBusy(false);
  };
  if (suites.length === 0) return null;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button variant="ghost" size="sm" disabled={busy || !canOpenContext || !canOpenMember} />
        }
      >
        <UsersRoundIcon />
        <T>New team workspace</T>
      </MenuTrigger>
      <MenuPopup align="start" aria-label={gt("Choose a team member")}>
        {suites.map((suite) => (
          <MenuGroup key={suite.suiteId}>
            <MenuGroupLabel>{suite.name}</MenuGroupLabel>
            {suite.seats.map((seat) => (
              <MenuItem key={seat.memberKey} onClick={() => void create(suite, seat.memberKey)}>
                <span className="min-w-0 flex-1 truncate">{seat.title}</span>
                {seat.roleType === "coordinator" && (
                  <span className="text-xs text-muted-foreground">
                    <T>Coordinator</T>
                  </span>
                )}
              </MenuItem>
            ))}
          </MenuGroup>
        ))}
      </MenuPopup>
    </Menu>
  );
}

export function SuiteWorkspaceSidebarGroup({
  workspace,
  activeThreadKey,
  threadByKey,
  onNavigate,
}: {
  readonly workspace: SidebarSuiteWorkspace;
  readonly activeThreadKey: string | null;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly onNavigate: (ref: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const { environmentId, context } = workspace;
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const canOpen = useAtomValue(openSuiteMember.permissionAtom(environmentId));
  const canClose = useAtomValue(closeSuiteContext.permissionAtom(environmentId));
  const openMember = useAtomCommand(openSuiteMember);
  const closeContext = useAtomCommand(closeSuiteContext);
  const previewClose = useAtomCommand(previewSuiteContextClose);
  const open = async (memberKey: string) => {
    setBusy(true);
    const result = await openMember({
      environmentId,
      input: { suiteContextId: context.suiteContextId, memberKey },
    });
    if (result._tag === "Success") {
      setCollapsed(false);
      onNavigate(scopeThreadRef(environmentId, result.value.threadId));
    }
    setBusy(false);
  };
  const close = async () => {
    setBusy(true);
    const target = { environmentId, input: { suiteContextId: context.suiteContextId } };
    const preview = await previewClose(target);
    if (preview._tag === "Success" && preview.value.status === "open") {
      const confirmed = await requestConfirmDialog(
        gt(
          "Close this Suite workspace and stop {runs} runs and {tasks} delegated tasks? Thread history stays available.",
          {
            runs: preview.value.pendingRuns,
            tasks: preview.value.pendingDelegations,
          },
        ),
      );
      if (confirmed) await closeContext(target);
    }
    setBusy(false);
  };
  const rowId = `suite:${environmentId}:${context.suiteContextId}`;
  return (
    <li className="list-none">
      <section aria-label={gt("Suite workspace")}>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-expanded={!collapsed}
            data-sidebar-row={rowId}
            data-sidebar-parent={context.status === "closed" ? "shelf:settled" : undefined}
            className="flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-sm hover:bg-sidebar-row-hover"
            onClick={() => setCollapsed(!collapsed)}
          >
            {collapsed ? (
              <ChevronRightIcon className="size-3 shrink-0" />
            ) : (
              <ChevronDownIcon className="size-3 shrink-0" />
            )}
            <UsersRoundIcon className="size-5 shrink-0 rounded-md bg-sidebar-control-surface p-0.5" />
            <span className="truncate">{context.name}</span>
            {context.status === "draining" && (
              <span className="shrink-0 text-xs text-muted-foreground">
                <T>Closing</T>
              </span>
            )}
          </button>
          {context.status === "open" && (
            <>
              {context.seats.length > 0 ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={busy || !canOpen}
                        aria-label={gt("Open team member")}
                      />
                    }
                  >
                    <PlusIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {context.seats.map((seat) => (
                      <MenuItem key={seat.memberKey} onClick={() => void open(seat.memberKey)}>
                        <span className="min-w-0 flex-1 truncate">{seat.title}</span>
                        {seat.roleType === "coordinator" && (
                          <span className="text-xs text-muted-foreground">
                            <T>Coordinator</T>
                          </span>
                        )}
                        {context.threads.some(
                          (thread) => thread.memberKey === seat.memberKey && thread.active,
                        ) && (
                          <span className="text-xs text-muted-foreground">
                            <T>Active</T>
                          </span>
                        )}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : null}
              {context.canClose ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={busy || !canClose}
                        aria-label={gt("Workspace actions")}
                      />
                    }
                  >
                    <MoreHorizontalIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem onClick={() => void close()}>
                      <T>Close workspace</T>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}
            </>
          )}
        </div>
        {!collapsed && (
          <ul role="presentation">
            {context.threads.map((thread) => {
              const ref = scopeThreadRef(environmentId, thread.threadId);
              const key = scopedThreadKey(ref);
              const shell = threadByKey.get(key);
              return (
                <li key={key} className="list-none">
                  <button
                    type="button"
                    data-sidebar-row={key}
                    data-sidebar-parent={rowId}
                    aria-current={activeThreadKey === key ? "page" : undefined}
                    className={cn(
                      "flex min-h-8 w-full items-center gap-1.5 rounded-md py-1 pr-2 pl-8 text-left text-sm hover:bg-sidebar-row-hover",
                      activeThreadKey === key && "bg-sidebar-row-hover",
                      (context.status === "closed" || shell?.settledAt != null) &&
                        "text-sidebar-muted-foreground",
                    )}
                    onClick={() => onNavigate(ref)}
                  >
                    <span className="min-w-0 flex-1 truncate">{shell?.title ?? thread.title}</span>
                    {thread.entryKind === "delegated-child" && (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        <T>Delegated</T>
                      </span>
                    )}
                    {thread.entryKind === "coordinator-root" && (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        <T>Coordinator</T>
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
            {context.threads.length === 0 && (
              <li className="px-8 py-1 text-xs text-muted-foreground">
                <T>Choose a member to start</T>
              </li>
            )}
          </ul>
        )}
      </section>
    </li>
  );
}
