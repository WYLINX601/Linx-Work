import type { EnvironmentId } from "@t3tools/contracts";
import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { createStore, useStore } from "zustand";

import { useBlocker } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { usePreparedConnection } from "../../state/session";
import { requestConfirmDialog } from "../../confirmDialog";
import { useStudioEnvironment } from "./useStudioEnvironment";
import { randomUUID } from "../../lib/utils";

type Kind = "expert" | "suite";
type Selection = { id: string | null; draftId: string | null; focus?: string };
const emptySelection: Selection = { id: null, draftId: null };

function createWorkspace() {
  return createStore<Record<string, unknown>>(() => ({}));
}

const Workspace = createContext<ReturnType<typeof createWorkspace> | null>(null);

export function useStudioName(request: string | undefined) {
  const element = useRef<HTMLTextAreaElement | null>(null);
  const handled = useRef<string | undefined>(undefined);
  const focus = () => {
    element.current?.focus();
    element.current?.select();
  };
  const ref = (node: HTMLTextAreaElement | null) => {
    element.current = node;
    if (node && !node.disabled && request && handled.current !== request) {
      handled.current = request;
      focus();
    }
  };
  return { ref, focus };
}

// AuthSessionState exposes grants, but no principal id. Scope each store to the
// live prepared connection without persisting credentials or serializing them.
const connections = new WeakMap<object, string>();
function connectionKey(connection: object) {
  let id = connections.get(connection);
  if (!id) {
    id = randomUUID();
    connections.set(connection, id);
  }
  return id;
}
export function StudioWorkspace({
  children,
  active = true,
}: {
  children: ReactNode;
  active?: boolean;
}) {
  return active ? <ActiveWorkspace>{children}</ActiveWorkspace> : children;
}
function ActiveWorkspace({ children }: { children: ReactNode }) {
  const { resolution, canManage } = useStudioEnvironment();
  const id = resolution.status === "ready" ? resolution.environmentId : null;
  const connection = usePreparedConnection(id);
  const scope = JSON.stringify([
    id,
    canManage,
    connection._tag === "Some" ? connectionKey(connection.value) : null,
  ]);
  return <SessionWorkspace key={scope}>{children}</SessionWorkspace>;
}
function SessionWorkspace({ children }: { children: ReactNode }) {
  const [store] = useState(createWorkspace);
  const gt = useGT();
  const dirty = useStore(store, (state) =>
    Object.entries(state).some(
      ([key, value]) =>
        (key.includes(":form:") && value != null) ||
        (key.endsWith(':new"]') && Array.isArray(value) && value.length > 0),
    ),
  );
  useBlocker({
    shouldBlockFn: async ({ current, next }) => {
      if (
        !dirty ||
        (next.pathname.startsWith("/studio/") &&
          ("environment" in current.search ? current.search.environment : undefined) ===
            ("environment" in next.search ? next.search.environment : undefined))
      )
        return false;
      return !(await requestConfirmDialog(
        gt`Leave without saving? Your changes to this file are lost.`,
      ));
    },
    enableBeforeUnload: () => dirty,
  });
  return <Workspace.Provider value={store}>{children}</Workspace.Provider>;
}

function useWorkspaceStore() {
  const shared = useContext(Workspace);
  const [store] = useState(() => shared ?? createWorkspace());
  return store;
}

export function useStudioSearch(environmentId: EnvironmentId, needle: string) {
  const store = useWorkspaceStore();
  const values = useStore(store, (state) => (needle ? state : null));
  return (kind: Kind, key: string, name: string) => {
    if (!values) return true;
    const draft = values[JSON.stringify([environmentId, `${{ kind }}:form:${{ key }}`])] as
      | { name?: string; title?: string; description?: string }
      | undefined;
    return [name, draft?.name, draft?.title, draft?.description].some((value) =>
      value?.toLocaleLowerCase().includes(needle),
    );
  };
}

export function useStudioValue<Value>(environmentId: EnvironmentId, key: string) {
  const store = useWorkspaceStore();
  const slot = JSON.stringify([environmentId, key]);
  const value = useStore(store, (state) => state[slot] as Value | undefined);
  return [value, (next: Value | undefined) => store.setState({ [slot]: next })] as const;
}

export function useStudioSelection(environmentId: EnvironmentId, kind: Kind) {
  const store = useWorkspaceStore();
  const gt = useGT();
  const [removed, setRemoved] = useStudioValue<
    readonly { id: string; form: unknown; name: string }[]
  >(environmentId, kind + ":removed");
  const [selection = emptySelection, set] = useStudioValue<Selection>(environmentId, kind);
  const [drafts = [], setDrafts] = useStudioValue<readonly string[]>(environmentId, `${{ kind }}:new`);
  const select = (id: string | null, focus = false) =>
    set({ id, draftId: null, ...(focus ? { focus: randomUUID() } : {}) });
  const resume = (draftId: string) => set({ id: null, draftId, focus: randomUUID() });
  const create = () => {
    const draftId = randomUUID();
    setDrafts([...drafts, draftId]);
    resume(draftId);
  };
  const finish = (id: string | null) => {
    const state = store.getState();
    const current =
      (state[JSON.stringify([environmentId, kind])] as Selection | undefined) ?? emptySelection;
    if (selection.draftId) {
      const live = state[JSON.stringify([environmentId, `${{ kind }}:new`])] as
        | readonly string[]
        | undefined;
      setDrafts((live ?? []).filter((draft) => draft !== selection.draftId));
    }
    if (current.draftId === selection.draftId && current.id === selection.id) select(id);
  };
  const discarded = removed?.at(-1);
  const discard = async (name: string) => {
    const id = selection.draftId;
    if (!id) return;
    const slot = JSON.stringify([environmentId, kind + ":form:" + id]);
    const state = store.getState();
    const form = state[slot];
    if (
      !(await requestConfirmDialog(gt`Discard draft ${{ name }}?`)) ||
      store.getState() !== state
    )
      return;
    setRemoved([...(removed ?? []), { id, form, name }]);
    store.setState({ [slot]: undefined });
    finish(null);
  };
  const undo = () => {
    if (!discarded) return;
    setRemoved(removed?.slice(0, -1));
    store.setState({
      [JSON.stringify([environmentId, kind + ":form:" + discarded.id])]: discarded.form,
    });
    setDrafts([...drafts, discarded.id]);
    resume(discarded.id);
  };
  return { ...selection, drafts, select, resume, create, finish, discard, discarded, undo };
}
