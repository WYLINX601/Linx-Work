import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { activeThreadSortKey } from "@t3tools/client-runtime/state/thread-sort";

import type { SidebarSuiteWorkspace } from "./SuiteWorkspaceSidebarGroup";

export function frontstageWorkspaces(workspaces: readonly SidebarSuiteWorkspace[]) {
  const seen = new Set<string>();
  return workspaces.map((workspace) => ({
    ...workspace,
    context: {
      ...workspace.context,
      threads: workspace.context.threads.filter((thread) => {
        const id = thread.threadId;
        if (
          thread.entryKind !== "coordinator-root" &&
          thread.entryKind !== "direct-member-root" &&
          thread.entryKind !== "delegated-child"
        )
          return false;
        if (thread.entryKind === "delegated-child") return true;
        if (
          id.startsWith("linx:suite:v2:") &&
          (!id.startsWith(
            thread.entryKind === "coordinator-root"
              ? "linx:suite:v2:coordinator:"
              : "linx:suite:v2:member:",
          ) ||
            id.startsWith("linx:suite:v2:member:replay:"))
        )
          return false;
        const key = scopedThreadKey(scopeThreadRef(workspace.environmentId, id));
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    },
  }));
}

export function suiteWorkspaceThreadKeys(
  workspaces: readonly SidebarSuiteWorkspace[],
): Set<string> {
  return new Set(
    workspaces.flatMap(({ environmentId, context }) =>
      context.threads.map((thread) =>
        scopedThreadKey(scopeThreadRef(environmentId, thread.threadId)),
      ),
    ),
  );
}

/** Keep the existing ordinary-thread order and insert a Task at its most recent member. */
export function mergeSuiteWorkspaceRows(
  threads: readonly EnvironmentThreadShell[],
  workspaces: readonly SidebarSuiteWorkspace[],
  threadByKey: ReadonlyMap<string, EnvironmentThreadShell>,
) {
  const memberKeys = suiteWorkspaceThreadKeys(workspaces);
  const groups = frontstageWorkspaces(workspaces)
    .filter(({ context }) => context.status !== "closed")
    .map((workspace) => {
      const keys = workspace.context.threads.flatMap((thread) => {
        const shell = threadByKey.get(
          scopedThreadKey(scopeThreadRef(workspace.environmentId, thread.threadId)),
        );
        return shell ? [activeThreadSortKey(shell)] : [];
      });
      return { kind: "workspace" as const, workspace, order: keys.sort()[0] ?? "" };
    })
    .sort((a, b) => a.order.localeCompare(b.order));
  const result: Array<
    | { kind: "thread"; thread: EnvironmentThreadShell }
    | { kind: "workspace"; workspace: SidebarSuiteWorkspace }
  > = [];
  let next = 0;
  for (const thread of threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    if (thread.id.startsWith("linx:suite:v2:") || memberKeys.has(key)) continue;
    memberKeys.add(key);
    while (next < groups.length && groups[next]!.order <= activeThreadSortKey(thread)) {
      result.push(groups[next++]!);
    }
    result.push({ kind: "thread", thread });
  }
  result.push(...groups.slice(next));
  return result;
}
