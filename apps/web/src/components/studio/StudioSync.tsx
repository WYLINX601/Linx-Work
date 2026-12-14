import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { randomUUID } from "../../lib/utils";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { studioSync } from "../../state/linx";
import { Button } from "../ui/button";
import { Select, SelectTrigger, SelectValue, SelectItem, SelectPopup } from "../ui/select";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import {
  verificationError,
  blocked,
  pendingToggles,
  idOf,
  mcpCandidate,
  origins,
  palette,
  type Candidate,
  type Cell,
  type Group,
  type Matrix,
  type Result,
  type Row,
  type SkillRef,
  type Target,
} from "./studioSyncModel";

type Props = {
  environmentId: EnvironmentId;
  kind: "skills" | "mcp";
  canManage: boolean;
  refresh: () => void;
  children?: ReactNode;
  editor?: boolean;
  onSaved?: (id: string) => void;
  apply?: (refs: SkillRef[]) => void;
};
type InputData = Record<string, unknown>;
type Rpc = <T = Result>(method: string, input?: InputData) => Promise<T>;
type Scan = { items: Candidate[]; groups?: Candidate[]; warnings?: unknown[] };
function normalizeScan(data: Scan) {
  return { ...data, items: data.items ?? data.groups ?? [] };
}
type Source = {
  sourceId: string;
  label: string;
  repoSlug?: string;
  branch?: string;
  basePath?: string;
  isBuiltin: boolean;
  hasPat: boolean;
  enabled: boolean;
};
type Panel =
  | "local"
  | "remote"
  | "detail"
  | "groups"
  | "settings"
  | "mcp"
  | "cell"
  | "path"
  | "conflict"
  | "archive"
  | "update";
const strip = "flex flex-wrap items-center gap-2";
const selectStyle = "rounded-md border bg-background px-2 py-1.5 text-xs";
function Action({
  children,
  onClick,
  disabled = false,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  );
}
function Preview({ value }: { value: unknown }) {
  return (
    <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}
function useSync(props: Props) {
  const gt = useGT();
  const { environmentId, kind, refresh } = props;
  const skill = kind === "skills";
  const prefix = "linx." + kind + ".";
  const [matrix, setMatrix] = useState<Matrix>({ rows: [] });
  const [scan, setScan] = useState<Scan>({ items: [] });
  const [panel, open] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, report] = useState("");
  const [row, choose] = useState<Row>();
  const [cell, focus] = useState<Cell>();
  const [issue, setIssue] = useState<{
    candidates?: { path: string; exists: boolean; itemCount: number; isRecommended: boolean }[];
    diff?: unknown;
  }>({});
  const [retry, setRetry] = useState<InputData>({});
  const generation = useRef(0);
  const active = useRef(true);
  const rpc: Rpc = async <T,>(method: string, input?: InputData) => {
    const token = generation.current;
    if (!active.current) throw new Error();
    const result = await studioSync<T>(environmentId, method, input);
    if (token !== generation.current) throw new Error();
    return result;
  };
  const reload = async () => setMatrix(await rpc<Matrix>(prefix + "syncMatrix"));
  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    report("");
    try {
      await work();
    } catch (error) {
      report(error instanceof Error && error.message ? error.message : gt("Request failed"));
    } finally {
      setBusy(false);
    }
  }
  const scanOnMount = props.apply === undefined && skill;
  const editor = !!props.editor;
  const checkOnMount = scanOnMount && props.canManage;
  const loadError = gt("Could not load sync status");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind the initial RPC reads to the mounted environment and invalidate all pending responses when it disconnects.
  useEffect(() => {
    active.current = true;
    const token = ++generation.current;
    const load = async () => {
      try {
        const next = await studioSync<Matrix>(environmentId, prefix + "syncMatrix");
        if (token === generation.current) setMatrix(next);
      } catch {
        if (token === generation.current) report(loadError);
      }
    };
    if (scanOnMount) {
      void studioSync<Scan>(environmentId, prefix + "discoverLocal", {}).then(
        (data) => {
          if (token === generation.current) setScan(normalizeScan(data));
        },
        () => {},
      );
    }
    if (!editor) void load();
    if (checkOnMount)
      void studioSync<{ updates?: unknown[] }>(environmentId, prefix + "checkUpdates", {
        passive: true,
      }).then(
        (data) => {
          if (token === generation.current && data.updates?.length) void load();
        },
        () => {},
      );
    return () => {
      active.current = false;
      generation.current++;
    };
  }, [environmentId, prefix, scanOnMount, loadError, editor, checkOnMount]);
  async function done(result: Result) {
    refresh();
    open(null);
    if (
      scanOnMount &&
      (panel === "local" || panel === "remote" || panel === "archive" || panel === "detail")
    ) {
      void rpc<Scan>(prefix + "discoverLocal", {}).then(
        (data) => setScan(normalizeScan(data)),
        () => setScan({ items: [] }),
      );
    }
    const entries = result.results ?? [result];
    report(
      entries
        .flatMap((entry) => [entry, ...(entry.syncResults ?? [])])
        .map(
          (entry) =>
            verificationError(entry, gt("Verification failed. Retry verification.")) ??
            entry.message ??
            entry.error ??
            entry.status ??
            entry.discoveryStatus ??
            gt("Done"),
        )
        .join(" · "),
    );
    if (editor) {
      const id = result.connectionId ?? entries.find((e) => e.connectionId)?.connectionId;
      if (id) props.onSaved?.(id);
    } else await reload();
  }
  const [queue, setQueue] = useState<ReturnType<typeof pendingToggles>>([]);
  function nextIssue(items: typeof queue) {
    const [first, ...rest] = items;
    setQueue(rest);
    if (!first) {
      open(null);
      return;
    }
    setRetry(first.input);
    setIssue(first.result as typeof issue);
    open(first.result.status === "conflict" ? "conflict" : "path");
  }
  async function toggle(input: InputData, batch = false, repair = false) {
    const result = await rpc<Result & typeof issue>(
      prefix + (batch ? "batchToggleSync" : repair ? "resync" : "toggleSync"),
      input,
    );
    if (batch) {
      const pending = pendingToggles(
        skill,
        input[skill ? "logicalNameKeys" : "connectionIds"] as string[],
        String(input.agentId),
        Boolean(input.enabled),
        result.results ?? [],
      );
      await done(result);
      if (pending.length) nextIssue(pending);
      return;
    }
    if (result.status === "path_confirmation_required" || result.status === "conflict") {
      setRetry(input);
      setIssue(result);
      open(result.status === "conflict" ? "conflict" : "path");
      return;
    }
    await done(result);
    if (queue.length) nextIssue(queue);
  }
  const [sources, list] = useState<Source[]>([]);
  const [detail, show] = useState<InputData>();
  const [initialBody, setBody] = useState("");
  function review(next?: Row, target?: Cell, view: Panel = "detail") {
    choose(next);
    focus(target);
    report("");
    show(undefined);
    setBody("");
    if (view === "remote")
      return run(async () => {
        list((await rpc<{ sources: Source[] }>(prefix + "remoteSources.list")).sources);
        open(view);
      });
    if (next && skill && ["archive", "detail", "update"].includes(view)) {
      return run(async () => {
        const { skillMdBody, ...rest } = await rpc<InputData & { skillMdBody?: string }>(
          prefix + (view === "archive" ? "archiveActive" : "getDetail"),
          { logicalNameKey: next.logicalNameKey, confirm: false },
        );
        setBody(skillMdBody ?? "");
        show(rest);
        open(view);
      });
    }
    open(view);
  }
  return {
    ...props,
    sources,
    detail,
    initialBody,
    skill,
    prefix,
    matrix,
    scan,
    setScan,
    panel,
    open,
    busy,
    message,
    report,
    row,
    cell,
    issue,
    retry,
    skip: () => nextIssue(queue),
    cancel: () => {
      setQueue([]);
      open(null);
    },
    rpc,
    reload,
    run,
    done,
    toggle,
    review,
  };
}
type Sync = ReturnType<typeof useSync>;
export function StudioSync(props: Props) {
  return <Workspace key={props.environmentId} {...props} />;
}
export function ExpertCapabilityManageDrawer(props: Props) {
  return <Workspace key={props.environmentId} {...props} expert />;
}
function Workspace(props: Props & { expert?: boolean }) {
  const s = useSync(props);
  const gt = useGT();
  const { open, run, rpc, prefix, skill, panel, canManage, busy, message, review } = s;
  const titles = {
    local: gt("Discover local assets"),
    remote: gt("Remote skills"),
    detail: gt("Skill details"),
    groups: gt("Skill groups"),
    settings: gt("Targets and backups"),
    mcp: gt("MCP configuration"),
    cell: gt("Sync diagnostics"),
    path: gt("Confirm target path"),
    conflict: gt("Resolve conflict"),
    archive: gt("Archive skill"),
    update: gt("Review update"),
  };
  const status = (
    <div role="status" className="max-h-28 overflow-auto text-xs break-words text-muted-foreground">
      {busy ? gt("Working…") : message}
    </div>
  );
  const [paste, setPaste] = useState("");
  const inline = props.expert || panel === "remote";
  return (
    <section className="min-w-0 space-y-3 text-sm">
      {!props.expert && skill && <UnmanagedSkillBanner s={s} />}
      <fieldset disabled={busy} className={strip}>
        <Button
          type="button"
          size="sm"
          variant={!panel ? "secondary" : "ghost"}
          aria-pressed={!panel}
          onClick={() => open(null)}
        >
          {gt("Managed library")}
        </Button>
        {skill && (
          <Button
            type="button"
            size="sm"
            variant={panel === "remote" ? "secondary" : "ghost"}
            aria-pressed={panel === "remote"}
            onClick={() => review(undefined, undefined, "remote")}
          >
            {titles.remote}
          </Button>
        )}
        <Action
          onClick={() =>
            run(async () => {
              const next = await rpc<Scan>(prefix + "discoverLocal", {});
              s.setScan(normalizeScan(next));
              open("local");
            })
          }
        >
          {gt("Scan external agents")} {(skill && !props.expert && s.scan.items.length) || ""}
        </Action>
        {props.expert && !skill && (
          <Action
            onClick={() => {
              setPaste("");
              s.setScan({ items: [] });
              open("mcp");
            }}
          >
            {gt("Paste configuration")}
          </Action>
        )}
        {!props.expert && panel !== "remote" && (
          <>
            {skill ? (
              <>
                <Action disabled={!canManage} onClick={() => review()}>
                  {gt("New skill")}
                </Action>
                <Action
                  disabled={!canManage}
                  onClick={() =>
                    run(async () => s.done(await rpc(prefix + "checkUpdates", { force: true })))
                  }
                >
                  {gt("Check for updates")}
                </Action>
                <Action onClick={() => open("groups")}>{titles.groups}</Action>
              </>
            ) : (
              <Action disabled={!canManage} onClick={() => review(undefined, undefined, "mcp")}>
                {gt("Paste or add MCP")}
              </Action>
            )}
            <Action onClick={() => open("settings")}>{titles.settings}</Action>
            <Action onClick={() => run(s.reload)}>{gt("Refresh")}</Action>
          </>
        )}
      </fieldset>
      {(!panel || inline) && status}
      {props.expert && !panel && (
        <>
          {!skill && <VerifyPending s={s} />}
          {props.children}
        </>
      )}
      {!props.expert && (
        <div hidden={panel === "remote"}>
          <CrossAgentSyncMatrix s={s} />
        </div>
      )}
      {inline ? (
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          {panel === "remote" && <RemoteSkillDiscoveryPanel s={s} />}
          {panel === "local" && <SkillImportReviewDrawer s={s} expert />}
          {panel === "mcp" && (
            <>
              <Textarea
                placeholder={gt("JSON / TOML")}
                value={paste}
                onChange={(e) => {
                  setPaste(e.target.value);
                  s.setScan({ items: [] });
                }}
              />
              <Action
                disabled={!paste.trim() || !canManage}
                onClick={() =>
                  run(async () =>
                    s.setScan(
                      normalizeScan(await rpc<Scan>("linx.mcp.parsePaste", { rawText: paste })),
                    ),
                  )
                }
              >
                {gt("Parse")}
              </Action>
              {s.scan.items.length > 0 && s.scan.items.every((i) => i.sourceAgent === "paste") && (
                <SkillImportReviewDrawer s={s} expert rawText={paste} />
              )}
            </>
          )}
        </fieldset>
      ) : (
        <Sheet
          open={panel !== null}
          onOpenChange={(next) => {
            if (!next && !busy) s.cancel();
          }}
        >
          <SheetPopup className="w-full max-w-[520px] overflow-y-auto">
            <SheetTitle>{panel && titles[panel]}</SheetTitle>
            {(panel === "detail" || panel === "archive" || panel === "mcp") &&
              !!s.row?.boundExperts?.length && (
                <p>
                  {gt("Linked Experts")} · {s.row.boundExperts.map((e) => e.name).join(", ")}
                </p>
              )}
            {status}
            <fieldset disabled={busy} className="mt-4 min-w-0 space-y-3">
              {panel === "local" && <SkillImportReviewDrawer s={s} expert={!!props.expert} />}

              {panel === "groups" && <SkillGroupSettingsDrawer s={s} />}
              {panel === "settings" && <SyncSettingsAndBackupDrawer s={s} />}
              {panel === "path" && <TargetPathConfirmModal s={s} />}
              {panel === "conflict" && <SyncConflictResolutionModal s={s} />}
              {panel === "cell" && <SyncCellDiagnosticPopover s={s} />}
              {panel === "mcp" && <McpWorkbenchAndPasteModal s={s} />}
              {(panel === "detail" || panel === "update" || panel === "archive") && (
                <SkillDetailPreviewDrawer s={s} />
              )}
            </fieldset>
          </SheetPopup>
        </Sheet>
      )}
    </section>
  );
}
function UnmanagedSkillBanner({ s }: { s: Sync }) {
  const [hidden, hide] = useState(false);
  const gt = useGT();
  const count = s.scan.items.length;
  return !hidden && count > 0 ? (
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-warning-surface px-3 py-2 text-warning-foreground">
      <span className="mr-auto tabular-nums">
        {gt("Unmanaged skills")} · {count}
      </span>
      <Action onClick={() => s.open("local")}>{gt("Review and import")}</Action>
      <Action onClick={() => hide(true)}>{gt("Dismiss")}</Action>
    </div>
  ) : null;
}
const agents: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  oh_my_pi: "Oh My Pi",
  antigravity: "Antigravity",
};
function CrossAgentSyncMatrix({ s }: { s: Sync }) {
  const gt = useGT();
  const { matrix, skill, run, toggle, review, canManage } = s;
  const [query, search] = useState("");
  const [group, filter] = useState("*");
  const [selected, select] = useState<string[]>([]);
  const [agent, setAgent] = useState("codex");
  const [state, setState] = useState("");
  const groups = matrix.groups ?? [];
  const rows = matrix.rows.filter(
    (r) =>
      (group === "*" || (r.groupId ?? "") === group) &&
      [r.name, r.description, r.sourceKind, r.transportKind]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (!state ||
        (state === "update"
          ? r.availableUpstreamSummary
          : r.cells.some((c) => !["disabled", "synced"].includes(c.status)))),
  );
  const ids = rows.map(idOf).filter((id) => selected.includes(id));
  const batch = (enabled: boolean) =>
    run(async () => {
      await toggle(
        { [skill ? "logicalNameKeys" : "connectionIds"]: ids, agentId: agent, enabled },
        true,
      );
      select([]);
    });
  return (
    <fieldset disabled={s.busy} className="min-w-0 space-y-2">
      <div className={strip}>
        <strong>{gt("Cross-agent sync")}</strong>
        <Input
          className="max-w-48"
          aria-label={gt("Search")}
          placeholder={gt("Search")}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <select
          className={selectStyle}
          aria-label={gt("Status")}
          value={state}
          onChange={(e) => setState(e.target.value)}
        >
          <option value="">{gt("All")}</option>
          <option value="issues">{gt("Issues")}</option>
          {skill && <option value="update">{gt("Updates")}</option>}
        </select>
      </div>
      {skill && (
        <div className={strip}>
          {[
            { groupId: "*", displayName: gt("All"), colorToken: "" },
            ...groups,
            { groupId: "", displayName: gt("Ungrouped"), colorToken: "" },
          ].map((g) => (
            <button
              type="button"
              key={g.groupId}
              aria-pressed={group === g.groupId}
              className="rounded-full border px-2 py-1 text-xs aria-pressed:bg-muted"
              onClick={() => filter(g.groupId)}
            >
              <span style={{ color: palette[g.colorToken as keyof typeof palette] }}>●</span>{" "}
              {g.displayName}{" "}
              {
                matrix.rows.filter((r) => g.groupId === "*" || (r.groupId ?? "") === g.groupId)
                  .length
              }
            </button>
          ))}
        </div>
      )}
      {ids.length > 0 && (
        <div className={strip}>
          {gt("Selected")} {ids.length}
          {skill && (
            <select
              aria-label={gt("Move to group")}
              className={selectStyle}
              value="*"
              onChange={(e) => {
                const groupId = e.target.value || null;
                void run(async () =>
                  s.done(await s.rpc(s.prefix + "assignGroup", { logicalNameKeys: ids, groupId })),
                );
              }}
            >
              <option disabled value="*">
                {gt("Move to group")}
              </option>
              <option value="">{gt("Ungrouped")}</option>
              {groups.map((g) => (
                <option key={g.groupId} value={g.groupId}>
                  {g.displayName}
                </option>
              ))}
            </select>
          )}
          <AgentSelect agent={agent} change={setAgent} />
          <Action onClick={() => batch(true)}>{gt("Enable")}</Action>
          <Action onClick={() => batch(false)}>{gt("Disable")}</Action>
          <Action onClick={() => select([])}>{gt("Clear")}</Action>
        </div>
      )}
      <div className="max-h-[48vh] overflow-auto rounded-xl border">
        <table
          className="w-full text-left text-xs"
          onKeyDown={(event) => {
            const target = event.target;
            if (!(target instanceof HTMLButtonElement) || target.role !== "switch") return;
            const delta: Record<string, number> = {
              ArrowRight: 1,
              ArrowLeft: -1,
              ArrowDown: 5,
              ArrowUp: -5,
            };
            const step = delta[event.key];
            if (!step) return;
            event.preventDefault();
            const cells = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="switch"]'),
            );
            const index = cells.indexOf(target);
            for (let i = index + step; i >= 0 && i < cells.length; i += step) {
              if (Math.abs(step) === 1 && Math.floor(i / 5) !== Math.floor(index / 5)) break;
              if (!cells[i]?.disabled) {
                cells[i]?.focus();
                break;
              }
            }
          }}
        >
          <thead className="sticky top-0 z-10 bg-muted">
            <tr>
              <th className="h-10 px-2">
                <input
                  type="checkbox"
                  aria-label={gt("Select visible")}
                  disabled={!canManage}
                  checked={!!rows.length && ids.length === rows.length}
                  onChange={(e) => select(e.target.checked ? rows.map(idOf) : [])}
                />
              </th>
              <th>{skill ? gt("Skills") : "MCP"}</th>
              {Object.entries(agents).map(([id, name]) => (
                <th key={id} className="min-w-20 text-center">
                  {name}
                  {matrix.targets?.find((t) => t.agentId === id)?.exists === false && (
                    <Tooltip>
                      <TooltipTrigger render={<span />}> ·</TooltipTrigger>
                      <TooltipPopup>{gt("Created on first sync")}</TooltipPopup>
                    </Tooltip>
                  )}
                </th>
              ))}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr className="h-13 border-t hover:bg-muted/40" key={idOf(r)}>
                <td className="px-2">
                  <input
                    type="checkbox"
                    aria-label={r.name}
                    checked={ids.includes(idOf(r))}
                    disabled={!canManage}
                    onChange={(e) =>
                      select(
                        e.target.checked ? [...ids, idOf(r)] : ids.filter((id) => id !== idOf(r)),
                      )
                    }
                  />
                </td>
                <td className="min-w-44 py-2">
                  <button
                    type="button"
                    className="font-medium hover:underline"
                    onClick={() => review(r, undefined, skill ? "detail" : "mcp")}
                  >
                    {r.name}
                  </button>
                  <div className="text-muted-foreground">
                    {skill
                      ? [groups.find((g) => g.groupId === r.groupId)?.displayName, r.sourceKind]
                          .filter(Boolean)
                          .join(" · ")
                      : [r.transportKind, r.discoveryStatus, r.toolCount].join(" · ")}{" "}
                    {!!r.boundExperts?.length && (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <button
                              type="button"
                              className="inline-flex items-center -space-x-1"

                              aria-label={r.boundExperts.map((e) => e.name).join(", ")}
                              onClick={() => review(r, undefined, skill ? "detail" : "mcp")}
                            >
                              {r.boundExperts.slice(0, 3).map((e) => (
                                <LinxIdentityAvatar
                                  key={e.expertId}
                                  environmentId={s.environmentId}
                                  entityId={e.expertId}
                                  name={e.name}
                                  icon={e.icon ?? null}
                                  kind="expert"
                                  size="sm"
                                  className="rounded-full ring-1 ring-background"
                                />
                              ))}
                              {r.boundExperts.length > 3 && (
                                <span className="pl-2">+{r.boundExperts.length - 3}</span>
                              )}
                            </button>
                          }
                        />
                        <TooltipPopup>{r.boundExperts.map((e) => e.name).join(", ")}</TooltipPopup>
                      </Tooltip>
                    )}
                  </div>
                  {!!r.availableUpstreamSummary && (
                    <button
                      type="button"
                      className="text-warning-foreground"
                      onClick={() => review(r, undefined, "update")}
                    >
                      ↑ {gt("Review update")}
                    </button>
                  )}
                </td>
                {Object.keys(agents).map((id) => {
                  const c = r.cells.find((c) => c.agentId === id);
                  if (!c) return <td key={id} />;
                  const issue = !["synced", "disabled"].includes(c.status);
                  const label = [r.name, agents[id], c.incompatibilityReason ?? c.status].join(
                    " · ",
                  );
                  return (
                    <td key={id} className="text-center">
                      <Tooltip>
                        <TooltipTrigger render={<span />}>
                          <button
                            type="button"
                            role="switch"
                            aria-disabled={!canManage || blocked(r, c)}
                            aria-checked={c.enabled}
                            aria-label={label}
                            disabled={!canManage || blocked(r, c)}
                            className="inline-flex h-[18px] w-[34px] items-center rounded-full bg-muted-foreground/40 px-0.5 aria-checked:justify-end aria-checked:bg-success disabled:opacity-40"
                            onClick={() =>
                              issue
                                ? review(r, c, "cell")
                                : run(() =>
                                    toggle({
                                      [skill ? "logicalNameKey" : "connectionId"]: idOf(r),
                                      agentId: id,
                                      enabled: !c.enabled,
                                    }),
                                  )
                            }
                          >
                            <span className="size-3.5 rounded-full bg-white" />
                          </button>
                          <button
                            type="button"
                            className={
                              issue
                                ? "ml-1 rounded border border-dashed px-1 text-destructive"
                                : "ml-1 text-muted-foreground"
                            }
                            aria-label={gt("Sync diagnostics") + " " + label}
                            onClick={() => review(r, c, "cell")}
                          >
                            {issue
                              ? c.status === "drifted"
                                ? "⚠"
                                : c.status === "broken_missing"
                                  ? "×"
                                  : "!"
                              : c.projectionMode === "copy"
                                ? "C"
                                : c.projectionMode === "symlink"
                                  ? "L"
                                  : "⋯"}
                          </button>
                        </TooltipTrigger>
                        <TooltipPopup>{label}</TooltipPopup>
                      </Tooltip>
                    </td>
                  );
                })}
                <td>{skill && <SkillRowActionMenu s={s} row={r} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="p-4 text-muted-foreground">{gt("No matches")}</p>}
      </div>
    </fieldset>
  );
}
function AgentSelect({ agent, change }: { agent: string; change: (id: string) => void }) {
  const gt = useGT();
  return (
    <select
      className={selectStyle}
      aria-label={gt("Agent")}
      value={agent}
      onChange={(e) => change(e.target.value)}
    >
      {Object.entries(agents).map(([id, name]) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  );
}
function SkillRowActionMenu({ s, row }: { s: Sync; row: Row }) {
  const gt = useGT();
  return (
    <select
      className={selectStyle}
      value=""
      aria-label={gt("Actions") + " " + row.name}
      onChange={(e) => {
        const action = e.target.value;
        if (action.startsWith("group:"))
          void s.run(async () =>
            s.done(
              await s.rpc(s.prefix + "assignGroup", {
                logicalNameKeys: [idOf(row)],
                groupId: action.slice(6) || null,
              }),
            ),
          );
        else s.review(row, undefined, action as Panel);
      }}
    >
      <option disabled value="">
        ⋯
      </option>
      <option value="detail">{gt("View or edit")}</option>
      <optgroup label={gt("Move to group")} disabled={!s.canManage}>
        <option value="group:">{gt("Ungrouped")}</option>
        {s.matrix.groups?.map((g) => (
          <option key={g.groupId} value={"group:" + g.groupId}>
            {g.displayName}
          </option>
        ))}
      </optgroup>
      <option disabled={!s.canManage} value="archive">
        {gt("Archive")}
      </option>
    </select>
  );
}
function SyncCellDiagnosticPopover({ s }: { s: Sync }) {
  const gt = useGT();
  const { row, cell, skill, rpc, prefix, canManage } = s;
  const [key, setKey] = useState(cell?.serverKey ?? "");
  const [preview, show] = useState<unknown>();
  if (!row || !cell) return null;
  const input = {
    [skill ? "logicalNameKey" : "connectionId"]: idOf(row),
    agentId: cell.agentId,
    ...(key ? { serverKey: key } : {}),
  };
  return (
    <>
      <strong>
        {row.name} · {agents[cell.agentId]}
      </strong>
      <p>
        {cell.status} · {cell.projectionMode} {cell.incompatibilityReason}
      </p>
      <p className="break-all">{cell.targetPath}</p>
      {!skill && (
        <Input placeholder="serverKey" value={key} onChange={(e) => setKey(e.target.value)} />
      )}
      <div className={strip}>
        <Action
          onClick={() =>
            s.run(async () =>
              show(
                await rpc(skill ? "linx.sync.getConflictDiff" : prefix + "previewWriteback", {
                  ...input,
                  assetType: skill ? "skill" : "mcp",
                  assetKey: idOf(row),
                  enabled: true,
                }),
              ),
            )
          }
        >
          {gt("Preview")}
        </Action>
        <Action
          disabled={!canManage || blocked(row, cell)}
          onClick={() => s.run(() => s.toggle({ ...input, enabled: !cell.enabled }))}
        >
          {cell.enabled ? gt("Disable") : gt("Enable")}
        </Action>
        {cell.enabled && (
          <Action
            disabled={!canManage}
            onClick={() => s.run(() => s.toggle({ ...input, enabled: true }, false, true))}
          >
            {gt("Repair")}
          </Action>
        )}
      </div>
      {preview != null && <Preview value={preview} />}
    </>
  );
}
function TargetPathConfirmModal({ s }: { s: Sync }) {
  const gt = useGT();
  return (
    <>
      {s.issue.candidates?.map((c) => (
        <div key={c.path}>
          <p className="break-all">
            {c.path} · {c.itemCount} {c.isRecommended ? "★" : ""}
          </p>
          <Action
            onClick={() =>
              s.run(async () => {
                await s.rpc("linx.sync.targets.confirm", {
                  agentId: s.retry.agentId,
                  [s.skill ? "skillDir" : "mcpConfigPath"]: c.path,
                });
                await s.toggle(s.retry);
              })
            }
          >
            {gt("Confirm and retry")}
          </Action>
        </div>
      ))}
    </>
  );
}
function SyncConflictResolutionModal({ s }: { s: Sync }) {
  const gt = useGT();
  return (
    <>
      <Preview value={s.issue.diff ?? s.issue} />
      <Action
        onClick={() =>
          s.run(() => s.toggle({ ...s.retry, conflictResolution: "overwrite_with_backup" }))
        }
      >
        {gt("Back up and overwrite")}
      </Action>
      <Action onClick={s.skip}>{gt("Skip")}</Action>
    </>
  );
}
function VerifyPending({ s }: { s: Sync }) {
  const gt = useGT();
  return (
    <>
      {s.matrix.rows
        .filter((r) => !r.disabled && r.discoveryStatus && r.discoveryStatus !== "verified")
        .map((r) => (
          <Action
            key={idOf(r)}
            disabled={s.busy || !s.canManage}
            onClick={() =>
              s.run(async () =>
                s.done(
                  await s.rpc("linx.connections.verify", {
                    connectionId: r.connectionId,
                    expectedRevision: r.currentRevision,
                  }),
                ),
              )
            }
          >
            {gt("Verify")} · {r.name}
          </Action>
        ))}
    </>
  );
}
function SkillImportReviewDrawer({
  s,
  expert,
  rawText,
}: {
  s: Sync;
  expert: boolean;
  rawText?: string;
}) {
  const gt = useGT();
  const { scan, skill } = s;
  const [includeProjectDirs, setDirs] = useState<string[]>([]);
  const [project, setProject] = useState("");
  const [agent, setAgent] = useState("");
  const [selected, select] = useState<number[]>([]);
  const [takeover, take] = useState(!expert);
  const [edits, edit] = useState<Record<number, Record<string, string>>>({});
  const source = (o: Candidate) => o.agentId ?? o.sourceAgent ?? "";
  const visible = scan.items
    .map((item, i) => ({ item, i }))
    .filter(({ item }) => !agent || origins(item).some((o) => source(o) === agent));
  const chosen = visible.filter(({ i }) => selected.includes(i));
  async function submit() {
    const result = skill
      ? await s.rpc(s.prefix + "importBatch", {
          includeProjectDirs,
          items: chosen.map(({ item, i }) => ({
            path: item.path,
            name: item.name,
            version: item.version,
            dirDigest: item.dirDigest,
            sources: item.sources,
            ...edits[i],
          })),
          takeoverMatchingAgents: !expert && takeover,
        })
      : await s.rpc(s.prefix + "importDiscovered", {
          ...(rawText ? { rawText } : {}),
          includeProjectDirs,
          candidates: chosen.map(({ item, i }) => ({
            ...mcpCandidate(item),
            overrideName: edits[i]?.newName,
          })),
          skipDiscovery: true,
        });
    const entries = result.results ?? [];
    if (expert && skill) s.apply?.(entries.flatMap((e) => (e.ref ? [e.ref] : [])));
    if (expert && !skill) {
      s.refresh();
      const { rows } = await s.rpc<Matrix>(s.prefix + "syncMatrix");
      for (const entry of entries) {
        const row = rows.find((r) => r.connectionId === entry.connectionId);
        if (row && !row.disabled && row.discoveryStatus !== "verified") {
          try {
            const verified = await s.rpc("linx.connections.verify", {
              connectionId: row.connectionId,
              expectedRevision: row.currentRevision,
            });
            const problem = verificationError(
              verified,
              gt("Verification failed. Retry verification."),
            );
            if (problem) entry.error = problem;
          } catch {
            entry.error = gt("Verification failed. Retry verification.");
          }
        }
      }
    }
    await s.done(result);
  }
  return (
    <>
      {!rawText && (
        <>
          {" "}
          <Input
            value={project}
            placeholder={gt("Registered project directory (optional)")}
            onChange={(e) => setProject(e.target.value)}
          />
          <Action
            onClick={() =>
              s.run(async () => {
                const next = await s.rpc<Scan>(s.prefix + "discoverLocal", {
                  includeProjectDirs: project ? [project] : [],
                });
                setDirs(project ? [project] : []);
                s.setScan(normalizeScan(next));
                select([]);
                edit({});
                setAgent("");
              })
            }
          >
            {gt("Rescan")}
          </Action>
        </>
      )}{" "}
      <div className={strip}>
        <select
          className={selectStyle}
          aria-label={gt("Agent")}
          value={agent}
          onChange={(e) => {
            setAgent(e.target.value);
            select([]);
          }}
        >
          <option value="">{gt("All")}</option>
          {Array.from(new Set(scan.items.flatMap((item) => origins(item).map(source))))
            .filter(Boolean)
            .map((id) => (
              <option key={id} value={id}>
                {agents[id] ?? id}
              </option>
            ))}
        </select>
        <Action onClick={() => select(visible.map((v) => v.i))}>
          {gt("Select visible")} ({visible.length})
        </Action>
      </div>
      {visible.map(({ item, i }) => (
        <div key={i} className="space-y-1 border-b pb-2">
          <label>
            <input
              type="checkbox"
              checked={selected.includes(i)}
              onChange={(e) =>
                select(e.target.checked ? [...selected, i] : selected.filter((n) => n !== i))
              }
            />{" "}
            {item.name ?? item.serverKey} · {item.version ?? item.transportKind} {item.status}
          </label>
          {origins(item).map((o) => (
            <div
              key={source(o) + (o.path ?? o.sourceLocator)}
              className="text-xs break-all text-muted-foreground"
            >
              {source(o)} · {o.scope} {o.path ?? o.sourceLocator}
            </div>
          ))}
          {item.description}
          <p>{item.protectedKeys?.map((k) => "🔒 " + k).join(" ")}</p>
          {skill && item.conflict && (
            <select
              className={selectStyle}
              aria-label={gt("Resolve conflict")}
              value={edits[i]?.conflictResolution ?? ""}
              onChange={(e) => edit({ ...edits, [i]: { conflictResolution: e.target.value } })}
            >
              <option value="">{gt("Resolve conflict")}</option>
              <option value="new_revision">{gt("Upgrade revision")}</option>
              <option value="rename">{gt("Rename")}</option>
            </select>
          )}
          {(edits[i]?.conflictResolution === "rename" || !skill) && (
            <Input
              placeholder={gt("New name")}
              value={edits[i]?.newName ?? ""}
              onChange={(e) => edit({ ...edits, [i]: { ...edits[i], newName: e.target.value } })}
            />
          )}
        </div>
      ))}
      {!!scan.warnings?.length && <Preview value={scan.warnings} />}
      <div className="sticky bottom-0 space-y-2 bg-background py-2">
        {skill && !expert && (
          <label className="block">
            <input type="checkbox" checked={takeover} onChange={(e) => take(e.target.checked)} />{" "}
            {gt("Take over matching global copies")}
          </label>
        )}
        <Action
          disabled={
            !s.canManage ||
            !chosen.length ||
            chosen.some(
              ({ item, i }) =>
                item.conflict &&
                skill &&
                (!edits[i]?.conflictResolution ||
                  (edits[i]?.conflictResolution === "rename" && !edits[i]?.newName)),
            )
          }
          onClick={() => s.run(submit)}
        >
          {expert ? (skill ? gt("Import into draft") : gt("Import and verify")) : gt("Import")} (
          {chosen.length})
        </Action>
      </div>
    </>
  );
}
function SkillGroupSettingsDrawer({ s }: { s: Sync }) {
  return (
    <>
      {[...(s.matrix.groups ?? []), { groupId: "", displayName: "", colorToken: "blue" }].map(
        (g) => (
          <GroupEditor key={g.groupId} s={s} group={g} />
        ),
      )}
    </>
  );
}
function GroupEditor({ s, group }: { s: Sync; group: Group }) {
  const gt = useGT();
  const [name, rename] = useState(group.displayName);
  const [color, setColor] = useState(group.colorToken);
  const save = (op: string) =>
    s.run(async () =>
      s.done(
        await s.rpc(s.prefix + "groups." + op, {
          groupId: group.groupId || undefined,
          displayName: name,
          colorToken: color,
        }),
      ),
    );
  return (
    <div className="space-y-2 border-b pb-3">
      <Input placeholder={gt("Group name")} value={name} onChange={(e) => rename(e.target.value)} />
      <div className={strip}>
        {Object.entries(palette).map(([k, v]) => (
          <button
            key={k}
            type="button"
            className="size-5 rounded-full aria-pressed:inset-ring-2"
            aria-label={k}
            aria-pressed={k === color}
            style={{ background: v }}
            onClick={() => setColor(k)}
          />
        ))}
        <Action
          disabled={!s.canManage || !name.trim()}
          onClick={() => save(group.groupId ? "update" : "create")}
        >
          {gt("Save")}
        </Action>
        {group.groupId && (
          <Action disabled={!s.canManage} onClick={() => save("delete")}>
            {gt("Delete group")}
          </Action>
        )}
      </div>
    </div>
  );
}
function SkillDetailPreviewDrawer({ s }: { s: Sync }) {
  const gt = useGT();
  const { row, prefix, panel } = s;
  const logicalNameKey = row?.logicalNameKey;
  const [name, rename] = useState(row?.name ?? "");
  const [body, write] = useState(s.initialBody);
  const [category, setCategory] = useState(row?.category ?? "");
  const detail = s.detail;
  const [diff, preview] = useState<unknown>();
  const input = { logicalNameKey, name, category: category || null, skillMdBody: body };
  const save = () =>
    s.run(async () =>
      s.done(
        await s.rpc(
          prefix +
            (panel === "update"
              ? "applyUpdate"
              : panel === "archive"
                ? "archiveActive"
                : row
                  ? "update"
                  : "create"),
          panel === "archive"
            ? { logicalNameKey, confirm: true }
            : panel === "update"
              ? { logicalNameKey, availableUpstreamSha: row?.availableUpstreamSha }
              : input,
        ),
      ),
    );
  return (
    <>
      <Input
        disabled={!!row}
        placeholder={gt("Name")}
        value={name}
        onChange={(e) => rename(e.target.value)}
      />
      {panel === "update" && (
        <>
          <p>{gt("Running Experts remain pinned to their frozen assembly")}</p>
          <Preview value={row?.availableUpstreamSummary} />
        </>
      )}
      {panel === "detail" && (
        <>
          <select
            className={selectStyle}
            aria-label={gt("Category")}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            {["", "meta", "foundation", "professional", "execution"].map((k) => (
              <option key={k} value={k}>
                {k || "…"}
              </option>
            ))}
          </select>
          <Textarea
            className="min-h-64"
            aria-label={gt("Skill details")}
            value={body}
            onChange={(e) => {
              write(e.target.value);
              preview(undefined);
            }}
          />
          {row && (
            <Action
              disabled={!s.canManage || !body}
              onClick={() =>
                s.run(async () =>
                  preview(await s.rpc(prefix + "update", { ...input, dryRunPreview: true })),
                )
              }
            >
              {gt("Preview")}
            </Action>
          )}
        </>
      )}
      {diff != null && <Preview value={diff} />}
      {detail != null && <Preview value={detail} />}
      <Action
        disabled={
          !s.canManage ||
          (!!row && !detail) ||
          (panel === "detail" && (!body.trim() || !name.trim()))
        }
        onClick={save}
      >
        {panel === "archive"
          ? gt("Remove projections and archive")
          : panel === "update"
            ? gt("Apply update")
            : gt("Save")}
      </Action>
    </>
  );
}
function RemoteSkillDiscoveryPanel({ s }: { s: Sync }) {
  type Hit = { installed?: boolean; sourceId: string; skillLocator: string; name: string };
  const gt = useGT();
  const { prefix, run, rpc, canManage } = s;
  const sources = s.sources;
  const [sourceId, pick] = useState("");
  const [branch, setBranch] = useState("");
  const [basePath, setBase] = useState("");
  const [enabled, enable] = useState(true);
  const [cursor, setCursor] = useState<string | null>(null);
  const [repo, setRepo] = useState("");
  const [pat, setPat] = useState("");
  const [query, search] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [hit, select] = useState<Hit>();
  const [preview, show] = useState<unknown>();
  const [targets, setTargets] = useState<string[]>([]);
  const [resolution, resolve] = useState("");
  const [newName, rename] = useState("");
  function findHits(after: string | null) {
    return run(async () => {
      const page = await rpc<{ items: Hit[]; nextCursor: string | null; errors?: string[] }>(
        prefix + "remoteSearch",
        { sourceId: sourceId || undefined, query, cursor: after ?? undefined },
      );
      select(undefined);
      setHits(after ? [...hits, ...page.items] : page.items);
      setCursor(page.nextCursor);
      if (page.errors?.length)
        s.report(gt("Some sources are unavailable") + " · " + page.errors.join(", "));
    });
  }
  const source = sources.find((o) => o.sourceId === sourceId);
  return (
    <>
      <div className={strip}>
        <select
          className={selectStyle}
          aria-label={gt("Source")}
          value={sourceId}
          onChange={(e) => {
            const chosen = sources.find((o) => o.sourceId === e.target.value);
            setRepo(chosen?.repoSlug ?? "");
            setBase(chosen?.basePath ?? "");
            setBranch(chosen?.branch ?? "");
            enable(chosen?.enabled ?? true);
            setCursor(null);
            pick(e.target.value);
            setHits([]);
            select(undefined);
            setPat("");
          }}
        >
          <option value="">{gt("All")}</option>
          {sources.map((o) => (
            <option key={o.sourceId} value={o.sourceId}>
              {o.label}
              {o.hasPat ? " 🔒" : ""}
            </option>
          ))}
        </select>
        {source && !source.isBuiltin && (
          <Action
            disabled={!canManage}
            onClick={() =>
              run(async () => s.done(await rpc(prefix + "remoteSources.delete", { sourceId })))
            }
          >
            {gt("Delete source")}
          </Action>
        )}
      </div>
      {canManage && (
        <details>
          <summary>GitHub</summary>
          <fieldset disabled={source?.isBuiltin} className="space-y-2">
            <Input
              placeholder={gt("Branch")}
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
            />
            <Input
              placeholder={gt("Repository subdirectory")}
              value={basePath}
              onChange={(e) => setBase(e.target.value)}
            />
            <label>
              <input type="checkbox" checked={enabled} onChange={(e) => enable(e.target.checked)} />{" "}
              {gt("Enabled")}
            </label>
          </fieldset>
          <Input
            disabled={source?.isBuiltin}
            placeholder="owner/repo"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
          />
          <Input
            type="password"
            autoComplete="off"
            placeholder="PAT"
            value={pat}
            onChange={(e) => setPat(e.target.value)}
          />
          <Action
            disabled={!repo && !source?.repoSlug}
            onClick={() =>
              run(async () =>
                s.done(
                  await rpc(prefix + "remoteSources.save", {
                    provider: "github",
                    sourceId: sourceId || undefined,
                    branch,
                    basePath,
                    enabled,
                    repoSlug: repo || source?.repoSlug,
                    label: source?.label || repo,
                    patSlot: pat ? { kind: "secret_set", value: pat } : undefined,
                  }),
                ),
              )
            }
          >
            {gt("Save")}
          </Action>
        </details>
      )}
      <Input
        placeholder={gt("Search")}
        value={query}
        onChange={(e) => {
          search(e.target.value);
          setCursor(null);
          setHits([]);
          select(undefined);
        }}
      />
      <Action onClick={() => findHits(null)}>{gt("Search")}</Action>
      {cursor && <Action onClick={() => findHits(cursor)}>{gt("Load more")}</Action>}
      <div className="max-h-52 overflow-auto">
        {hits.map((h) => (
          <button
            type="button"
            className="block w-full border-b py-2 text-left hover:bg-muted"
            key={h.sourceId + h.skillLocator}
            onClick={() =>
              run(async () => {
                show(
                  await rpc(prefix + "remotePreview", {
                    sourceId: h.sourceId,
                    skillLocator: h.skillLocator,
                  }),
                );
                select(h);
                resolve("");
                rename("");
              })
            }
          >
            {h.name} · {h.skillLocator} {h.installed && gt("Already managed")}
          </button>
        ))}
      </div>
      {hit && (
        <>
          <Preview value={preview} />
          {!s.apply && (
            <div className={strip}>
              {Object.entries(agents).map(([id, name]) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    checked={targets.includes(id)}
                    onChange={(e) =>
                      setTargets(
                        e.target.checked ? [...targets, id] : targets.filter((t) => t !== id),
                      )
                    }
                  />{" "}
                  {name}
                </label>
              ))}
            </div>
          )}{" "}
          <select
            aria-label={gt("Resolve conflict")}
            value={resolution}
            className={selectStyle}
            onChange={(e) => resolve(e.target.value)}
          >
            <option value="">{gt("Stop on conflict")}</option>
            <option value="upgrade_revision">{gt("Upgrade revision")}</option>
            <option value="rename">{gt("Rename")}</option>
          </select>
          {resolution === "rename" && (
            <Input
              placeholder={gt("New name")}
              value={newName}
              onChange={(e) => rename(e.target.value)}
            />
          )}
          <Action
            disabled={!canManage || (resolution === "rename" && !newName)}
            onClick={() =>
              run(async () => {
                const result = await rpc(prefix + "remoteInstall", {
                  sourceId: hit.sourceId,
                  skillLocator: hit.skillLocator,
                  conflictResolution: resolution || undefined,
                  newName: resolution === "rename" ? newName : undefined,
                  syncToAgents: s.apply ? [] : targets,
                });
                if (result.ref) s.apply?.([result.ref]);
                await s.done(result);
              })
            }
          >
            {s.apply ? gt("Import into draft") : gt("Install")}
          </Action>
        </>
      )}
    </>
  );
}
function SyncSettingsAndBackupDrawer({ s }: { s: Sync }) {
  const gt = useGT();
  const { run, rpc, skill, canManage } = s;
  const [agent, setAgent] = useState("codex");
  const [path, setPath] = useState("");
  const [mode, setMode] = useState("");
  const [backups, list] = useState<
    { backupId: string; assetKey: string; createdAt: string; isBaseline: boolean }[]
  >([]);
  const [current, pick] = useState("");
  const [preview, show] = useState<unknown>();
  const target = s.matrix.targets?.find((t: Target) => t.agentId === agent);
  const op = (method: string) =>
    run(async () => s.done(await rpc("linx.sync.backups." + method, { backupId: current })));
  return (
    <>
      <AgentSelect
        agent={agent}
        change={(id) => {
          setAgent(id);
          pick("");
          list([]);
          setPath("");
          setMode("");
        }}
      />
      <p className="break-all">{skill ? target?.skillDir : target?.mcpConfigPath}</p>
      {skill && (
        <label>
          {gt("Default projection")}{" "}
          <select
            className={selectStyle}
            disabled={!canManage}
            value={s.matrix.defaultProjectionMode}
            onChange={(e) => {
              const defaultProjectionMode = e.target.value;
              void run(async () =>
                s.done(await rpc("linx.sync.targets.confirm", { defaultProjectionMode })),
              );
            }}
          >
            {["symlink", "copy"].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
      )}
      <select
        className={selectStyle + " max-w-full"}
        aria-label={gt("Target path")}
        value={path}
        onChange={(e) => setPath(e.target.value)}
      >
        <option value="">{gt("Target path")}</option>
        {(skill ? target?.skillCandidates : target?.mcpCandidates)?.map((c) => (
          <option key={c.path} value={c.path}>
            {c.isRecommended ? "★ " : ""}
            {c.path} ({c.itemCount})
          </option>
        ))}
      </select>
      {skill && (
        <select
          className={selectStyle}
          aria-label={gt("Projection")}
          value={mode}
          onChange={(e) => setMode(e.target.value)}
        >
          {["", "symlink", "copy"].map((v) => (
            <option key={v} value={v}>
              {v || "…"}
            </option>
          ))}
        </select>
      )}
      <Action
        disabled={!canManage || (!path && !mode)}
        onClick={() =>
          run(async () =>
            s.done(
              await rpc("linx.sync.targets.confirm", {
                agentId: agent,
                [skill ? "skillDir" : "mcpConfigPath"]: path || undefined,
                preferredProjectionMode: mode || undefined,
              }),
            ),
          )
        }
      >
        {gt("Save")}
      </Action>
      <hr />
      <Action
        onClick={() =>
          run(async () =>
            list(
              (
                await rpc<{ backups: typeof backups }>("linx.sync.backups.list", {
                  agentId: agent,
                  assetType: skill ? "skill" : "mcp",
                })
              ).backups,
            ),
          )
        }
      >
        {gt("List backups")}
      </Action>
      {backups.map((b) => (
        <div key={b.backupId}>
          <Action
            onClick={() =>
              run(async () => {
                show(await rpc("linx.sync.backups.preview", { backupId: b.backupId }));
                pick(b.backupId);
              })
            }
          >
            {b.isBaseline ? "★ " : ""}
            {b.assetKey} · {b.createdAt}
          </Action>
        </div>
      ))}
      {current && (
        <>
          <Preview value={preview} />
          <p>
            {skill
              ? gt("Restoring turns off sync for this skill.")
              : gt("Restoring replaces the entire MCP configuration.")}
          </p>
          <Action disabled={!canManage} onClick={() => op("restore")}>
            {gt("Restore backup")}
          </Action>
          {backups.find((b) => b.backupId === current)?.isBaseline && (
            <Action disabled={!canManage} onClick={() => op("deleteBaseline")}>
              {gt("Delete baseline")}
            </Action>
          )}
        </>
      )}
    </>
  );
}
export function StudioMcpWorkbench(props: Props & { connection: Row | undefined }) {
  const state = useSync({ ...props, editor: true });
  const gt = useGT();
  return (
    <fieldset disabled={state.busy} className="min-w-0 space-y-3">
      <div role="status">{state.busy ? gt("Working…") : state.message}</div>
      <McpWorkbenchAndPasteModal s={{ ...state, row: props.connection }} />
    </fieldset>
  );
}
function McpWorkbenchAndPasteModal({ s }: { s: Sync }) {
  const gt = useGT();
  const { row, rpc, run, canManage } = s;
  const [rawText, paste] = useState("");
  const [items, parse] = useState<Candidate[]>([]);
  const [name, rename] = useState(row?.name ?? "");
  const [kind, change] = useState(row?.transportKind ?? "streamable_http");
  const [auth, setAuth] = useState<"none" | "bearer" | "keep">(
    row?.authKind === "bearer" ? "keep" : "none",
  );
  const [token, setToken] = useState("");
  const [address, setAddress] = useState(
    row?.transportKind === "stdio" ? "" : (row?.endpoint ?? ""),
  );
  const [cwd, setCwd] = useState("");
  const [args, setArgs] = useState("");
  const [slots, setSlots] = useState<{ id: string; key: string; value: string; kind: string }[]>(
    [],
  );
  const invalidAuth =
    (auth === "bearer" && !token.trim()) ||
    (auth !== "none" && slots.some((slot) => slot.key.toLowerCase() === "authorization"));
  const [remove, setRemove] = useState(true);
  const stdio = kind === "stdio";
  const id = { connectionId: row?.connectionId, expectedRevision: row?.currentRevision };
  function draft() {
    const fields = Object.fromEntries(
      slots.map(({ key, value, kind }) => [
        key,
        kind === "env_ref"
          ? { kind, envVarName: value }
          : kind === "secret_keep"
            ? { kind, slotKey: key }
            : { kind, value },
      ]),
    );
    return {
      ...id,
      name,
      transportKind: kind,
      ...(stdio
        ? {
            stdioConfig: {
              command: address,
              cwd: cwd || undefined,
              args: args ? args.split("\n") : [],
            },
            envSlots: fields,
          }
        : {
            endpointUrl: address,
            headerSlots: fields,
            ...(auth === "none"
              ? {}
              : {
                  bearerSlot:
                    auth === "keep"
                      ? { kind: "secret_keep", slotKey: "Authorization" }
                      : { kind: "secret_set", value: token.trim() },
                }),
          }),
    };
  }
  return (
    <>
      <fieldset className="space-y-2" disabled={!canManage || row?.disabled}>
        {row && (
          <p className="text-xs text-muted-foreground">
            {gt(
              "Saving replaces configuration. Re-enter required fields or retain secrets by key.",
            )}
          </p>
        )}
        {!stdio && (
          <>
            <Select
              value={auth}
              onValueChange={(v) => {
                if (v === "none" || v === "keep" || v === "bearer") {
                  setAuth(v);
                  setToken("");
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Authentication")}>
                <SelectValue>
                  {auth === "none"
                    ? gt("No authentication")
                    : auth === "keep"
                      ? gt("Keep current token")
                      : gt("Bearer token")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="none">{gt("No authentication")}</SelectItem>
                <SelectItem value="bearer">{gt("Bearer token")}</SelectItem>
                {row?.authKind === "bearer" && (
                  <SelectItem value="keep">{gt("Keep current token")}</SelectItem>
                )}
              </SelectPopup>
            </Select>
            {auth === "bearer" && (
              <Input
                aria-label={gt("Bearer token")}
                type="password"
                autoComplete="new-password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            )}
          </>
        )}
        {stdio && (
          <Input
            placeholder={gt("Working directory (optional)")}
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
          />
        )}
        {!row && (
          <>
            <Textarea
              placeholder={gt("JSON / TOML")}
              value={rawText}
              onChange={(e) => {
                paste(e.target.value);
                parse([]);
              }}
            />
            <Action
              disabled={!rawText}
              onClick={() =>
                run(async () => {
                  const data = await rpc<Scan>("linx.mcp.parsePaste", { rawText });
                  parse(data.items);
                  if (data.warnings?.length) s.report(JSON.stringify(data.warnings));
                })
              }
            >
              {gt("Parse")}
            </Action>
            {items.map((i) => (
              <p key={i.serverKey}>
                {i.serverKey} · {i.transportKind} · 🔒 {i.protectedKeys?.join(", ")}
              </p>
            ))}
            {!!items.length && (
              <Action
                onClick={() =>
                  run(async () =>
                    s.done(
                      await rpc("linx.mcp.importDiscovered", {
                        rawText,
                        candidates: items.map(mcpCandidate),
                        skipDiscovery: true,
                      }),
                    ),
                  )
                }
              >
                {gt("Import")}
              </Action>
            )}
            <hr />
          </>
        )}
        <Input placeholder={gt("Name")} value={name} onChange={(e) => rename(e.target.value)} />
        <select
          className={selectStyle}
          aria-label={gt("Transport")}
          value={kind}
          onChange={(e) => {
            change(e.target.value);
            setToken("");
            setAuth("none");
            setSlots([]);
            setAddress("");
          }}
        >
          {["stdio", "sse", "streamable_http"].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <Input
          placeholder={stdio ? gt("Command") : "https://"}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        {stdio && (
          <Textarea
            placeholder={gt("One argument per line")}
            value={args}
            onChange={(e) => setArgs(e.target.value)}
          />
        )}
        {slots.map((slot, i) => {
          const update = (patch: Partial<typeof slot>) =>
            setSlots(slots.map((v, j) => (i === j ? { ...v, ...patch } : v)));
          return (
            <div key={slot.id} className="grid grid-cols-2 gap-1">
              <Input
                placeholder={stdio ? gt("Variable") : gt("Header")}
                value={slot.key}
                onChange={(e) => update({ key: e.target.value })}
              />
              <select
                className={selectStyle}
                aria-label={gt("Value type")}
                value={slot.kind}
                onChange={(e) => update({ kind: e.target.value, value: "" })}
              >
                {["secret_set", "env_ref", "literal", ...(row ? ["secret_keep"] : [])].map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
              {slot.kind !== "secret_keep" && (
                <Input
                  autoComplete="off"
                  type={slot.kind === "secret_set" ? "password" : "text"}
                  placeholder={gt("Value")}
                  value={slot.value}
                  onChange={(e) => update({ value: e.target.value })}
                />
              )}
              <Action onClick={() => setSlots(slots.filter((_, j) => i !== j))}>
                {gt("Remove")}
              </Action>
            </div>
          );
        })}
        <Action
          onClick={() =>
            setSlots([...slots, { id: randomUUID(), key: "", value: "", kind: "secret_set" }])
          }
        >
          {stdio ? gt("Add variable") : gt("Add header")}
        </Action>
        <div className={strip}>
          <Action
            disabled={
              invalidAuth ||
              !address.trim() ||
              !name.trim() ||
              slots.some((slot) => !slot.key.trim()) ||
              new Set(slots.map((slot) => (stdio ? slot.key : slot.key.toLowerCase()))).size !==
                slots.length
            }
            onClick={() =>
              run(async () => {
                const test = await rpc<{ tools: { name: string }[] }>(
                  "linx.connections.test",
                  draft(),
                );
                s.report(
                  [gt("Draft test passed"), ...test.tools.map((tool) => tool.name)].join(" · "),
                );
              })
            }
          >
            {gt("Test draft")}
          </Action>
          <Action
            disabled={
              invalidAuth ||
              !address.trim() ||
              !name.trim() ||
              slots.some((slot) => !slot.key.trim()) ||
              new Set(slots.map((slot) => (stdio ? slot.key : slot.key.toLowerCase()))).size !==
                slots.length
            }
            onClick={() =>
              run(async () =>
                s.done(await rpc("linx.connections.save", { ...draft(), skipDiscovery: true })),
              )
            }
          >
            {gt("Save as pending")}
          </Action>
          {row && !row.disabled && (
            <>
              <Action
                onClick={() => run(async () => s.done(await rpc("linx.connections.verify", id)))}
              >
                {gt("Verify saved revision")}
              </Action>
              <label>
                <input
                  type="checkbox"
                  checked={remove}
                  onChange={(e) => setRemove(e.target.checked)}
                />{" "}
                {gt("Remove external entries")}
              </label>
              <Action
                onClick={() =>
                  run(async () =>
                    s.done(
                      await rpc("linx.connections.disable", { ...id, uninstallExternal: remove }),
                    ),
                  )
                }
              >
                {gt("Disable connection")}
              </Action>
            </>
          )}
        </div>
      </fieldset>
    </>
  );
}
