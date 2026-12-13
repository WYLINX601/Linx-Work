import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  LinxSuiteContextScope,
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
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { cn } from "../../lib/utils";
import {
  closeSuiteContext,
  openSuiteMember,
  previewSuiteContextClose,
} from "../../state/linxSuite";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export interface SidebarSuiteWorkspace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly scope?: LinxSuiteContextScope;
  readonly context: LinxSuiteWorkspaceCatalog["contexts"][number];
}

export function SuiteWorkspaceSidebarGroup({
  workspace,
  activeThreadKey,
  threadByKey,
  onNavigate,
  onDraft,
}: {
  readonly onDraft?: (seat: LinxSuiteWorkspaceCatalog["contexts"][number]["seats"][number]) => void;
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
  const closeContext = useAtomCommand(closeSuiteContext);
  const previewClose = useAtomCommand(previewSuiteContextClose);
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
                        disabled={busy || !canOpen || !onDraft}
                        aria-label={gt("Open team member")}
                      />
                    }
                  >
                    <PlusIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {context.seats.map((seat) => (
                      <MenuItem key={seat.memberKey} onClick={() => onDraft?.(seat)}>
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
