import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuSeparator } from "../ui/menu";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import {
  AlertTriangleIcon,
  CircleCheckIcon,
  CircleMinusIcon,
  EllipsisIcon,
  FolderCogIcon,
  ScrollTextIcon,
  FileUpIcon,
  SearchIcon,
  HistoryIcon,
  PlusIcon,
  RefreshCwIcon,
  ScanSearchIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  RotateCwIcon,
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  GitBranchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
  DialogClose,
} from "../ui/dialog";
import { StudioPermissionNotice } from "./StudioShellChrome";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  NewSkillPanel,
  type NewSkillMode,
  SkillPackageHistory,
  type useSkillExport,
} from "./StudioSkillPackages";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { randomUUID } from "../../lib/utils";
import { ProviderDriverKind, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { studioSync } from "../../state/linx";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Select, SelectTrigger, SelectValue, SelectItem, SelectPopup } from "../ui/select";
import { Input } from "../ui/input";
import { InputGroup, InputGroupInput, InputGroupAddon } from "../ui/input-group";
import { Textarea } from "../ui/textarea";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import {
  verificationError,
  blocked,
  pendingToggles,
  idOf,
  groupSkills,
  studioInput,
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
  refresh?: () => void;
  exportPackage?: ReturnType<typeof useSkillExport>;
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
  provider?: string;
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
  | "history"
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
  const [sources, list] = useState<Source[]>([]);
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
    const result = await studioSync<T>(environmentId, method, input && studioInput(input));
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
    }
    setBusy(false);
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
        if (token !== generation.current) return;
        setMatrix(next);
        if (scanOnMount && next.rows.some((row) => row.remoteSourceId)) {
          void studioSync<{ sources: Source[] }>(environmentId, prefix + "remoteSources.list").then(
            (result) => {
              if (token === generation.current) list(result.sources);
            },
            () => {},
          );
        }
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
    refresh?.();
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
  async function reloadSources() {
    list((await rpc<{ sources: Source[] }>(prefix + "remoteSources.list")).sources);
  }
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
        await reloadSources();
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
    reloadSources,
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
    local: skill ? gt("Review and import") : gt("Discover local assets"),
    remote: gt("Remote skills"),
    detail: s.row ? gt("Skill details") : gt("New skill"),
    history: gt("Package history"),
    groups: gt("Skill groups"),
    settings: gt("Targets and backups"),
    mcp: gt("MCP configuration"),
    cell: gt("Sync details"),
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
  const filters = useMatrixFilters();
  const skillsPage = skill && !props.expert;
  const [mode, setMode] = useState<NewSkillMode>("create");
  const [provider, setProvider] = useState<"github" | "skills_sh">("github");
  const [manageRepo, setManageRepo] = useState(false);
  const browse = (next: "github" | "skills_sh", manage = false) => {
    s.report("");
    setProvider(next);
    setManageRepo(manage);
    if (panel !== "remote") void review(undefined, undefined, "remote");
  };
  const scan = () =>
    run(async () => {
      const next = await rpc<Scan>(prefix + "discoverLocal", {});
      s.setScan(normalizeScan(next));
      open("local");
    });
  const inline = props.expert || panel === "remote";
  const body = (
    <section className="min-w-0 space-y-3 text-sm">
      {skillsPage ? (
        <SkillTabs s={s} active={panel === "remote" ? provider : "installed"} browse={browse} />
      ) : (
        <fieldset disabled={busy} className={strip}>
          <Button
            type="button"
            size="sm"
            className="min-w-0"
            variant={!panel ? "secondary" : "ghost"}
            aria-pressed={!panel}
            onClick={() => open(null)}
          >
            <span className="truncate">{gt("Managed library")}</span>
          </Button>
          {skill && (
            <Button
              type="button"
              size="sm"
              className="min-w-0"
              variant={panel === "remote" ? "secondary" : "ghost"}
              aria-pressed={panel === "remote"}
              onClick={() => review(undefined, undefined, "remote")}
            >
              <span className="truncate">{titles.remote}</span>
            </Button>
          )}
          <Action onClick={scan}>{gt("Scan external agents")}</Action>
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
          {!props.expert && !skill && (
            <>
              <Action disabled={!canManage} onClick={() => review(undefined, undefined, "mcp")}>
                {gt("Paste or add MCP")}
              </Action>
              <Action onClick={() => open("settings")}>{titles.settings}</Action>
              <Action onClick={() => run(s.reload)}>{gt("Refresh")}</Action>
            </>
          )}
        </fieldset>
      )}
      {(!panel || inline) && (busy || message) && status}
      {props.expert && !panel && (
        <>
          {!skill && <VerifyPending s={s} />}
          {props.children}
        </>
      )}
      {!props.expert && (
        <div hidden={panel === "remote"}>
          <CrossAgentSyncMatrix s={s} filters={filters} />
        </div>
      )}
      {inline ? (
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          {panel === "remote" && (
            <RemoteSkillDiscoveryPanel
              key={skillsPage ? provider : "all"}
              s={s}
              provider={skillsPage ? provider : undefined}
              manageRepo={manageRepo}
              onCloseManager={() => setManageRepo(false)}
            />
          )}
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
          <SheetPopup
            className={
              panel === "groups"
                ? "w-full max-w-[480px] overflow-hidden"
                : "w-full max-w-[520px] overflow-hidden"
            }
          >
            <SheetHeader className="shrink-0">
              <SheetTitle>{panel && titles[panel]}</SheetTitle>
              {(panel === "detail" || panel === "archive" || panel === "mcp") &&
                !!s.row?.boundExperts?.length && (
                  <p className="truncate text-xs text-muted-foreground">
                    {gt("Linked Experts")} · {s.row.boundExperts.map((e) => e.name).join(", ")}
                  </p>
                )}
              {(busy || message) && status}
            </SheetHeader>
            <hr />
            <fieldset
              disabled={busy}
              className={
                skill && panel === "local"
                  ? "min-h-0 min-w-0 flex-1 overflow-hidden"
                  : "min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-5 text-sm [overflow-wrap:anywhere]"
              }
            >
              {panel === "local" && <SkillImportReviewDrawer s={s} expert={!!props.expert} />}

              {panel === "groups" && <SkillGroupSettingsDrawer s={s} />}
              {panel === "settings" && <SyncSettingsAndBackupDrawer s={s} />}
              {panel === "path" && <TargetPathConfirmModal s={s} />}
              {panel === "conflict" && <SyncConflictResolutionModal s={s} />}
              {panel === "cell" &&
                (skill ? (
                  <SkillSyncDetails key={s.cell?.agentId} s={s} />
                ) : (
                  <McpSyncDetails s={s} />
                ))}
              {panel === "mcp" && <McpWorkbenchAndPasteModal s={s} />}
              {panel === "history" && props.exportPackage && (
                <SkillPackageHistory
                  environmentId={props.environmentId}
                  rows={s.matrix.rows}
                  run={run}
                  canManage={canManage}
                  exportPackage={props.exportPackage}
                />
              )}
              {panel === "detail" && !s.row && canManage ? (
                <NewSkillPanel
                  initialMode={mode}
                  environmentId={props.environmentId}
                  run={run}
                  onImported={() => s.done({})}
                >
                  <SkillDetailPreviewDrawer s={s} />
                </NewSkillPanel>
              ) : (
                (panel === "detail" || panel === "update" || panel === "archive") && (
                  <SkillDetailPreviewDrawer s={s} />
                )
              )}
            </fieldset>
            {panel === "groups" && (
              <div className="flex shrink-0 justify-end border-t px-5 py-4">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={s.cancel}
                >
                  {gt("Done")}
                </Button>
              </div>
            )}
          </SheetPopup>
        </Sheet>
      )}
    </section>
  );
  if (!skillsPage) return body;
  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto px-4 pb-4 md:px-6">
      <div className="mx-auto w-full max-w-7xl">
        <header className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b py-3">
          <h1 className="flex items-center gap-2 text-base font-semibold text-foreground">
            <ScrollTextIcon className="size-4" />
            {gt("Skills")}
          </h1>
          <SkillActions
            s={s}
            scan={scan}
            add={(next) => {
              setMode(next);
              review();
            }}
            manage={() => browse("github", true)}
          />
        </header>
        {!canManage && <StudioPermissionNotice />}
        {body}
      </div>
    </div>
  );
}
function useMatrixFilters() {
  const [query, search] = useState("");
  const [category, setCategory] = useState("");
  const [state, setState] = useState("");
  return { query, search, category, setCategory, state, setState };
}
type MatrixFilters = ReturnType<typeof useMatrixFilters>;

function MatrixStatus({ filters, skill }: { filters: MatrixFilters; skill: boolean }) {
  const gt = useGT();
  const { state, setState } = filters;
  return (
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
  );
}

function SkillActions({
  s,
  scan,
  add,
  manage,
}: {
  s: Sync;
  scan: () => void;
  add: (mode: NewSkillMode) => void;
  manage: () => void;
}) {
  const gt = useGT();
  const remote = s.panel === "remote";
  return (
    <fieldset className="flex min-w-0 items-center gap-1" disabled={s.busy}>
      <Tooltip>
        <TooltipTrigger
          render={<Button type="button" size="sm" variant="ghost" disabled={!s.canManage} />}
          aria-label={gt("Check for updates")}
          onClick={() =>
            void s.run(async () => s.done(await s.rpc(s.prefix + "checkUpdates", { force: true })))
          }
        >
          <RefreshCwIcon className="size-4" />
          <span className="hidden min-[500px]:inline">{gt("Check for updates")}</span>
        </TooltipTrigger>
        <TooltipPopup>{gt("Check for updates")}</TooltipPopup>
      </Tooltip>
      <Menu>
        <MenuTrigger
          render={
            <Button type="button" size="sm" disabled={!s.canManage} aria-label={gt("Add skill")} />
          }
        >
          <PlusIcon />
          {gt("Add skill")}
          <ChevronDownIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end" width="content">
          <MenuItem onClick={() => add("create")}>
            <ScrollTextIcon />
            {gt("New skill")}
          </MenuItem>
          <MenuItem onClick={() => add("directory")}>
            <FolderIcon />
            {gt("Local directory")}
          </MenuItem>
          <MenuItem onClick={() => add("bundle")}>
            <FileUpIcon />
            {gt("Portable skill bundle")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={scan}>
            <ScanSearchIcon />
            {gt("Scan external agents")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Menu>
        <MenuTrigger
          render={<Button type="button" variant="ghost" size="icon-sm" aria-label={gt("More")} />}
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end" width="content">
          {!remote && (
            <MenuItem onClick={() => void s.run(s.reload)}>
              <RotateCwIcon />
              {gt("Refresh")}
            </MenuItem>
          )}
          <MenuItem disabled={!s.canManage} onClick={manage}>
            <GitBranchIcon />
            {gt("Manage repositories")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={() => s.review(undefined, undefined, "groups")}>
            <FolderCogIcon />
            {gt("Skill groups")}
          </MenuItem>
          {s.exportPackage && (
            <MenuItem
              onClick={() =>
                void s.run(async () => {
                  await s.reload();
                  s.review(undefined, undefined, "history");
                })
              }
            >
              <HistoryIcon />
              {gt("Package history")}
            </MenuItem>
          )}
          <MenuItem onClick={() => s.review(undefined, undefined, "settings")}>
            <SettingsIcon />
            {gt("Targets and backups")}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </fieldset>
  );
}
function SkillTabs({
  s,
  active,
  browse,
}: {
  s: Sync;
  active: "installed" | "github" | "skills_sh";
  browse: (provider: "github" | "skills_sh") => void;
}) {
  const gt = useGT();
  const tabs = [
    ["installed", gt("Installed")],
    ["github", gt("Repositories")],
    ["skills_sh", "skills.sh"],
  ] as const;
  return (
    <fieldset disabled={s.busy} className="@container flex min-w-0 items-center gap-3 border-b">
      <div className="flex min-w-0 flex-1 items-center gap-4 overflow-x-auto">
        {tabs.map(([id, label]) => (
          <button
            type="button"
            key={id}
            aria-pressed={active === id}
            className="shrink-0 cursor-pointer border-b-2 border-transparent px-0.5 py-3 text-sm text-muted-foreground hover:text-foreground aria-pressed:border-foreground aria-pressed:font-semibold aria-pressed:text-foreground"
            onClick={() => {
              if (id === active) return;
              if (id === "installed") {
                s.report("");
                s.open(null);
              } else browse(id);
            }}
          >
            {label}{" "}
            {id === "installed" && (
              <span className="ms-1 tabular-nums">{s.matrix.rows.length}</span>
            )}
          </button>
        ))}
      </div>
      <UnmanagedSkillBanner s={s} />
    </fieldset>
  );
}
function SkillSearch({ filters, count }: { filters: MatrixFilters; count: number }) {
  const gt = useGT();
  const { category, setCategory, query, search, state, setState } = filters;
  const filterCount = Number(!!state) + Number(!!category);
  const filterLabel = gt("Filter", { $context: "noun, filter menu" });
  return (
    <div className="flex min-w-0 items-center gap-2">
      <InputGroup className="min-w-0 max-w-sm flex-1">
        <InputGroupAddon>
          <SearchIcon className="size-4" />
        </InputGroupAddon>
        <InputGroupInput
          size="compact"
          type="search"
          aria-label={gt("Search skills")}
          placeholder={gt("Search name, directory, description or repository")}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {query && (
          <InputGroupAddon align="inline-end">
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt("Clear search")}
              onClick={() => search("")}
            >
              <XIcon />
            </Button>
          </InputGroupAddon>
        )}
      </InputGroup>
      <Popover>
        <PopoverTrigger
          render={<Button size="sm" type="button" variant={filterCount ? "secondary" : "ghost"} />}
          aria-label={filterLabel}
          className="relative"
        >
          <SlidersHorizontalIcon />
          <span>{filterLabel}</span>
          {!!filterCount && (
            <span className="absolute end-0 top-0 size-2 rounded-full bg-primary" />
          )}
        </PopoverTrigger>
        <PopoverPopup width="sm" align="end">
          <div className="space-y-3 text-xs">
            <label className="grid gap-1.5">
              {gt("Status")}
              <MatrixStatus filters={filters} skill />
            </label>
            <label className="grid gap-1.5">
              {gt("Skill category")}
              <select
                className={selectStyle}
                aria-label={gt("Skill category")}
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                <option value="">{gt("All categories")}</option>
                <option value="meta">{gt("Meta")}</option>
                <option value="foundation">{gt("Foundation")}</option>
                <option value="professional">{gt("Professional")}</option>
                <option value="execution">{gt("Execution")}</option>
              </select>
            </label>
            <div className="flex justify-end">
              <Action
                disabled={!filterCount}
                onClick={() => {
                  setState("");
                  setCategory("");
                }}
              >
                {gt("Clear")}
              </Action>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {count} {gt("Skills")}
      </span>
    </div>
  );
}
function UnmanagedSkillBanner({ s }: { s: Sync }) {
  const [hidden, hide] = useState(false);
  const gt = useGT();
  const count = groupSkills(s.scan.items).length;
  return !hidden && count > 0 ? (
    <div className="flex h-7 shrink-0 items-center rounded-md bg-warning-surface text-xs text-warning-foreground">
      <Tooltip>
        <TooltipTrigger
          render={<button type="button" />}
          aria-label={gt("Review and import") + " · " + count}
          onClick={() => s.review(undefined, undefined, "local")}
          className="flex h-full items-center gap-1.5 rounded-md ps-2 pe-1 font-medium hover:bg-current/5"
        >
          <AlertTriangleIcon className="size-3.5" />
          <span className="hidden @[545px]:inline">{gt("Unmanaged skills")}</span>
          <span className="tabular-nums">{count}</span>
        </TooltipTrigger>
        <TooltipPopup>{gt("Review and import")}</TooltipPopup>
      </Tooltip>
      <button
        type="button"
        aria-label={gt("Dismiss")}
        className="grid size-7 place-items-center rounded-md hover:bg-current/10"
        onClick={() => hide(true)}
      >
        <XIcon className="size-3.5" />
      </button>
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
function hasSyncIssue(cell: Cell) {
  return cell.status !== "synced" && cell.status !== "disabled";
}
function useSkillStatusLabels(): Record<string, string> {
  const gt = useGT();
  return {
    synced: gt("Synced"),
    disabled: gt("Not synced"),
    conflict: gt("Conflict"),
    drifted: gt("Out of sync"),
    broken_missing: gt("Target unavailable"),
  };
}
function CrossAgentSyncMatrix({ s, filters }: { s: Sync; filters: MatrixFilters }) {
  const gt = useGT();
  const { matrix, skill, run, toggle, review, canManage } = s;
  const labels = useSkillStatusLabels();
  const { query, category, state } = filters;
  const [group, filter] = useState("*");
  const [selected, select] = useState<string[]>([]);
  const [agent, setAgent] = useState("codex");
  const groups = matrix.groups ?? [];
  const activeGroup = group === "" || groups.some((g) => g.groupId === group) ? group : "*";
  const repositories = new Map(
    s.sources.map((source) => [source.sourceId, [source.repoSlug, source.label].join(" ")]),
  );
  const rows = matrix.rows.filter(
    (r) =>
      (!category || r.category === category) &&
      (activeGroup === "*" || (r.groupId ?? "") === activeGroup) &&
      [
        r.name,
        r.description,
        r.sourceKind,
        r.transportKind,
        r.sourceLocator,
        r.materializedPath,
        r.remoteSourceId && repositories.get(r.remoteSourceId),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (!state || (state === "update" ? r.availableUpstreamSummary : r.cells.some(hasSyncIssue))),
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
      {skill && <SkillSearch filters={filters} count={rows.length} />}
      {skill && groups.length > 0 && (
        <div className={strip}>
          {[
            { groupId: "*", displayName: gt("All"), colorToken: "" },
            ...groups,
            { groupId: "", displayName: gt("Ungrouped"), colorToken: "" },
          ].map((g) => (
            <button
              type="button"
              key={g.groupId}
              aria-pressed={activeGroup === g.groupId}
              className="rounded-full border px-2 py-1 text-xs aria-pressed:bg-muted"
              onClick={() => filter(g.groupId)}
            >
              {g.colorToken && (
                <span style={{ color: palette[g.colorToken as keyof typeof palette] }}>● </span>
              )}
              {g.displayName}{" "}
              {
                matrix.rows.filter((r) => g.groupId === "*" || (r.groupId ?? "") === g.groupId)
                  .length
              }
            </button>
          ))}
        </div>
      )}
      {!skill && (
        <div className={strip}>
          <strong>{gt("Cross-agent sync")}</strong>
          <Input
            className="max-w-48"
            aria-label={gt("Search")}
            placeholder={gt("Search")}
            value={query}
            onChange={(e) => filters.search(e.target.value)}
          />
          <MatrixStatus filters={filters} skill={false} />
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
      <div
        className={
          skill
            ? "max-h-[max(18rem,calc(100dvh-21rem))] overflow-auto rounded-xl border"
            : "max-h-[48vh] overflow-auto rounded-xl border"
        }
      >
        <table
          className="w-full text-left text-xs"
          onKeyDown={(event) => {
            const target = event.target;
            if (!(target instanceof HTMLButtonElement) || !target.hasAttribute("data-sync-cell"))
              return;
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
              event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-sync-cell]"),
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
              <th className="w-full text-muted-foreground">{skill ? gt("Name") : "MCP"}</th>
              {Object.entries(agents).map(([id, name]) => (
                <th key={id} className={skill ? "min-w-16 text-center" : "min-w-20 text-center"}>
                  {skill ? (
                    <Tooltip>
                      <TooltipTrigger
                        aria-label={name}
                        render={<button type="button" />}
                        className="inline-flex flex-col items-center gap-1 py-2"
                      >
                        {id === "oh_my_pi" ? (
                          <span className="inline-grid h-4 place-items-center font-mono text-2xs font-bold">
                            OMP
                          </span>
                        ) : (
                          <ProviderInstanceIcon
                            driverKind={ProviderDriverKind.make(
                              id === "claude_code" ? "claudeAgent" : id,
                            )}
                            displayName={name}
                            iconClassName="size-4"
                            showBadge={false}
                          />
                        )}
                        <span className="text-2xs font-normal text-muted-foreground tabular-nums">
                          {
                            matrix.rows.filter((row) =>
                              row.cells.some((c) => c.agentId === id && c.enabled),
                            ).length
                          }
                        </span>
                      </TooltipTrigger>
                      <TooltipPopup>{name}</TooltipPopup>
                    </Tooltip>
                  ) : (
                    name
                  )}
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
                      ? [
                          groups.find((g) => g.groupId === r.groupId)?.displayName,
                          r.activeRevision && "v" + r.activeRevision,
                          r.sourceKind,
                        ]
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
                  const issue = hasSyncIssue(c);
                  const label = [
                    r.name,
                    agents[id],
                    c.incompatibilityReason ?? (skill ? labels[c.status] : c.status),
                  ].join(" · ");
                  return (
                    <td key={id} className="text-center">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span
                              className={
                                skill ? "relative inline-flex items-center align-middle" : undefined
                              }
                            />
                          }
                        >
                          <button
                            type="button"
                            data-sync-cell=""
                            role={skill ? "checkbox" : "switch"}
                            aria-disabled={!canManage || blocked(r, c)}
                            aria-checked={c.enabled}
                            aria-label={label}
                            disabled={!canManage || blocked(r, c)}
                            className={
                              skill
                                ? "inline-flex size-8 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
                                : "inline-flex h-[18px] w-[34px] items-center rounded-full bg-muted-foreground/40 px-0.5 aria-checked:justify-end aria-checked:bg-success disabled:opacity-40"
                            }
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
                            {skill ? (
                              <CheckboxMark checked={c.enabled} variant="contrast" />
                            ) : (
                              <span className="size-3.5 rounded-full bg-white" />
                            )}
                          </button>
                          {(issue || !skill) && (
                            <button
                              type="button"
                              className={
                                skill
                                  ? "absolute start-full inline-flex h-7 w-4 items-center justify-center rounded text-warning-foreground hover:bg-warning-surface focus-visible:outline-ring"
                                  : "ml-1 text-muted-foreground"
                              }
                              aria-label={gt("Sync details") + " " + label}
                              onClick={() => review(r, c, "cell")}
                            >
                              {issue ? <AlertTriangleIcon className="size-3.5" /> : "⋯"}
                            </button>
                          )}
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
function AgentSelect({
  agent,
  change,
  shared,
}: {
  agent: string;
  change: (id: string) => void;
  shared?: boolean;
}) {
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
      {shared && <option value="common">{gt("Shared")}</option>}
    </select>
  );
}
function SkillRowActionMenu({ s, row }: { s: Sync; row: Row }) {
  const gt = useGT();
  return (
    <select
      className="w-10 cursor-pointer appearance-none rounded-md py-1 text-center hover:bg-muted"
      value=""
      aria-label={gt("Actions") + " " + row.name}
      onChange={(e) => {
        const action = e.target.value;
        if (action === "cell") {
          const cell =
            row.cells.find(hasSyncIssue) ?? row.cells.find((c) => c.enabled) ?? row.cells[0];
          s.review(row, cell, "cell");
        } else if (action === "export" && s.exportPackage && row.activePackageId) {
          const { exportPackage } = s;
          const { activePackageId } = row;
          void s.run(() => exportPackage(activePackageId, row.name));
        } else if (action.startsWith("group:"))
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
      {row.cells.length > 0 && <option value="cell">{gt("Sync details")}</option>}
      {s.exportPackage && row.activePackageId && (
        <option value="export" disabled={!s.canManage}>
          {gt("Export")}
        </option>
      )}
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
function SkillSyncDetails({ s }: { s: Sync }) {
  const gt = useGT();
  const labels = useSkillStatusLabels();
  const { row, cell, canManage } = s;
  const [preview, show] = useState<{ current: Cell | null; desired: string | null }>();
  if (!row || !cell) return null;
  const input = { logicalNameKey: idOf(row), agentId: cell.agentId };
  const current = preview?.current ?? cell;
  const issue = hasSyncIssue(current);
  const Icon = issue ? AlertTriangleIcon : current.enabled ? CircleCheckIcon : CircleMinusIcon;
  const hint = {
    conflict: gt("A different version exists here. Review it before replacing it."),
    broken_missing: gt(
      "The target folder is missing or inaccessible. Check the path and permissions.",
    ),
    drifted: gt(
      "The folder or its contents have changed. Repair sync to restore the managed version.",
    ),
  }[current.status];
  const mode =
    current.projectionMode === "symlink"
      ? gt("Symbolic link")
      : current.projectionMode === "copy"
        ? gt("File copy")
        : undefined;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="min-w-0 flex-1 text-base font-semibold">{row.name}</h3>
        <select
          className={selectStyle}
          aria-label={gt("Agent")}
          value={cell.agentId}
          onChange={(event) => {
            const next = row.cells.find((c) => c.agentId === event.target.value);
            if (next) s.review(row, next, "cell");
          }}
        >
          {row.cells.map(({ agentId }) => (
            <option key={agentId} value={agentId}>
              {agents[agentId] ?? agentId}
            </option>
          ))}
        </select>
      </div>
      <div
        className={
          issue
            ? "rounded-lg bg-warning-surface p-3 text-warning-foreground"
            : "rounded-lg bg-muted/50 p-3"
        }
      >
        <div className="flex items-center gap-2 font-medium">
          <Icon className={current.status === "synced" ? "size-4 text-success" : "size-4"} />
          {labels[current.status] ?? current.status}
          {mode && <span className="ms-auto text-xs text-muted-foreground">{mode}</span>}
        </div>
        {hint && <p className="mt-1.5 text-xs leading-5">{hint}</p>}
      </div>
      <dl className="divide-y rounded-lg border px-3">
        {[
          [gt("Managed folder"), row.materializedPath],
          [gt("Target path"), current.targetPath],
        ].map(
          ([label, path]) =>
            path && (
              <div className="space-y-1 py-3" key={label}>
                <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <FolderIcon className="size-3.5" />
                  {label}
                </dt>
                <dd className="select-text font-mono text-xs leading-5 [overflow-wrap:anywhere]">
                  {path}
                </dd>
              </div>
            ),
        )}
      </dl>
      {preview?.desired && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{gt("Managed version fingerprint")}</summary>
          <code className="mt-2 block select-text break-all">{preview.desired}</code>
        </details>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="me-auto"
          onClick={() =>
            s.run(async () =>
              show(
                await s.rpc<NonNullable<typeof preview>>("linx.sync.getConflictDiff", {
                  ...input,
                  assetType: "skill",
                  assetKey: idOf(row),
                }),
              ),
            )
          }
        >
          <RefreshCwIcon className="size-3.5" />
          {gt("Check status")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={current.enabled ? "outline" : "default"}
          disabled={!canManage || blocked(row, current) || preview?.current === null}
          onClick={() => s.run(() => s.toggle({ ...input, enabled: !current.enabled }))}
        >
          {current.enabled ? gt("Disable") : gt("Enable")}
        </Button>
        {current.enabled && issue && (
          <Button
            type="button"
            size="sm"
            disabled={!canManage}
            onClick={() => s.run(() => s.toggle({ ...input, targets: [input] }, false, true))}
          >
            {gt("Repair")}
          </Button>
        )}
      </div>
    </>
  );
}
function McpSyncDetails({ s }: { s: Sync }) {
  const gt = useGT();
  const { row, cell, rpc, prefix, canManage } = s;
  const [key, setKey] = useState(cell?.serverKey ?? "");
  const [preview, show] = useState<unknown>();
  if (!row || !cell) return null;
  const input = {
    connectionId: idOf(row),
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
      <Input placeholder="serverKey" value={key} onChange={(e) => setKey(e.target.value)} />
      <div className={strip}>
        <Action
          onClick={() =>
            s.run(async () =>
              show(
                await rpc(prefix + "previewWriteback", {
                  ...input,
                  assetType: "mcp",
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
  const [scope, setScope] = useState("");
  const [query, setQuery] = useState("");
  const [showProject, setShowProject] = useState(false);
  const [expanded, expand] = useState<number | null>(null);
  const review = skill && !expert;
  const [takeover, take] = useState(review);
  const [edits, edit] = useState<Record<number, Record<string, string>>>({});
  const source = (o: Candidate) => o.agentId ?? o.sourceAgent ?? "";
  const listRef = useRef<HTMLDivElement>(null);
  const groups = skill ? groupSkills(scan.items) : scan.items.map((item): [Candidate] => [item]);
  const rows = groups.map((variants, i) => {
    const selectedVariant =
      variants.length === 1
        ? variants[0]
        : variants.find((v) => v.path && v.path === edits[i]?.sourcePath);
    const item = selectedVariant ?? variants[0];
    const targets =
      !takeover || !selectedVariant || edits[i]?.conflictResolution === "rename"
        ? []
        : variants.flatMap((variant) =>
            origins(variant).flatMap((origin) => {
              const { agentId, scope } = origin;
              const path = origin.path ?? variant.path;
              if (!path || !agentId || (scope !== "global" && scope !== "common")) return [];
              const different = variant !== selectedVariant;
              const key = "target:" + agentId + ":" + path;
              const checked =
                !origin.importOnly &&
                (edits[i]?.[key] === undefined
                  ? scope === "global" && !different
                  : edits[i]?.[key] === "yes");
              return [
                {
                  key,
                  checked,
                  different,
                  importOnly: origin.importOnly,
                  target: { agentId, path, dirDigest: variant.dirDigest },
                },
              ];
            }),
          );
    return {
      i,
      targets,
      variants,
      item,
      needsSource: !selectedVariant,
      conflict: skill ? !!item.existingRef : !!item.conflict,
    };
  });
  const search = query.trim().toLowerCase();
  const visible = rows.filter(({ variants }) =>
    variants.some((variant) =>
      origins(variant).some(
        (o) =>
          (!agent || source(o) === agent) &&
          (!scope || o.scope === scope) &&
          (!search ||
            [variant.name, variant.description, o.path ?? variant.path]
              .join(" ")
              .toLowerCase()
              .includes(search)),
      ),
    ),
  );
  const chosen = rows.filter(({ i }) => selected.includes(i));
  const pending = chosen.find(
    ({ needsSource, conflict, i }) =>
      needsSource ||
      (skill &&
        conflict &&
        (!edits[i]?.conflictResolution ||
          (edits[i]?.conflictResolution === "rename" && !edits[i]?.newName?.trim()))),
  );
  async function submit() {
    if (pending || !chosen.length) return;
    const result = skill
      ? await s.rpc(s.prefix + "importBatch", {
          includeProjectDirs,
          items: chosen.map(({ item, i, targets }) => ({
            ...(takeover && {
              takeoverTargets: targets.filter((t) => t.checked).map((t) => t.target),
            }),
            path: item.path,
            name: item.name,
            dirDigest: item.dirDigest,
            ...(item.existingRef && {
              conflictResolution: edits[i]?.conflictResolution,
              ...(edits[i]?.conflictResolution === "rename" && {
                newName: edits[i]?.newName?.trim(),
              }),
            }),
            version: edits[i]?.version?.trim() || item.version,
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
      s.refresh?.();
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
  const allSelected = visible.length > 0 && visible.every(({ i }) => selected.includes(i));
  const scopeLabels = { global: gt("Global"), common: gt("Shared"), project: gt("Project") };
  return (
    <div className={review ? "flex h-full min-h-0 flex-col text-sm" : "min-w-0 space-y-3"}>
      <div className={review ? "shrink-0 space-y-3 px-5 py-3" : "space-y-2"}>
        {review && (
          <div className="flex flex-wrap items-center gap-1">
            {Object.entries({ "": gt("All"), ...scopeLabels }).map(([id, label]) => {
              const count = groups.filter(
                (variants) =>
                  !id || variants.some((item) => origins(item).some((o) => o.scope === id)),
              ).length;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={id === scope}
                  onClick={() => {
                    setScope(id);
                    setAgent("");
                  }}
                  className="rounded-full border px-2.5 py-1 text-xs text-muted-foreground tabular-nums hover:bg-muted aria-pressed:border-primary/30 aria-pressed:bg-primary/10 aria-pressed:text-foreground"
                >
                  {label} {count}
                </button>
              );
            })}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="ms-auto"
              aria-expanded={showProject}
              aria-label={gt("Registered project directory (optional)")}
              onClick={() => setShowProject(!showProject)}
            >
              <FolderIcon className="size-4" />
            </Button>
          </div>
        )}
        {!rawText && (!review || showProject) && (
          <div className={strip}>
            <Input
              className="min-w-0 flex-1"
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
                  setQuery("");
                  setScope("");
                  expand(null);
                })
              }
            >
              {gt("Rescan")}
            </Action>
          </div>
        )}
        <div className={strip}>
          {review && (
            <Input
              className="min-w-24 flex-1"
              type="search"
              aria-label={gt("Search skills")}
              placeholder={gt("Search skills")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
          <select
            className={selectStyle + " max-w-32"}
            aria-label={gt("Agent")}
            value={agent}
            onChange={(e) => {
              setAgent(e.target.value);
              if (!review) select([]);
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
          <Action
            disabled={!s.canManage || !visible.length}
            onClick={() =>
              select(
                allSelected
                  ? selected.filter((i) => !visible.some((v) => v.i === i))
                  : Array.from(new Set([...selected, ...visible.map((v) => v.i)])),
              )
            }
          >
            {allSelected ? gt("Clear") : gt("Select visible")} ({visible.length})
          </Action>
        </div>
      </div>
      <div
        ref={listRef}
        className={
          review ? "min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-4" : "min-w-0"
        }
      >
        <div className="divide-y overflow-hidden rounded-xl border">
          {!visible.length && (
            <p className="p-6 text-center text-xs text-muted-foreground">{gt("No matches")}</p>
          )}
          {visible.map(({ item, i, variants, needsSource, conflict, targets }) => {
            const checked = selected.includes(i);
            const detail = !review || expanded === i;
            const sources = needsSource ? variants.flatMap(origins) : origins(item);
            const resolution = edits[i]?.conflictResolution;
            return (
              <div
                key={i}
                data-candidate={i}
                className={
                  conflict
                    ? "space-y-1.5 bg-warning-surface/50 px-3 py-2.5"
                    : "space-y-1.5 px-3 py-2.5 hover:bg-muted/30"
                }
              >
                <div className="flex min-w-0 items-center gap-2">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0 accent-primary"
                      checked={checked}
                      disabled={!s.canManage}
                      onChange={(e) =>
                        select(
                          e.target.checked ? [...selected, i] : selected.filter((n) => n !== i),
                        )
                      }
                    />
                    <span className="truncate">{item.name ?? item.serverKey}</span>
                  </label>
                  {conflict && (
                    <span className="text-xs text-warning-foreground">{gt("Conflict")}</span>
                  )}
                  {skill &&
                    Object.entries(scopeLabels).map(
                      ([id, label]) =>
                        sources.some((o) => o.scope === id) && (
                          <span
                            key={id}
                            className={
                              id === "global"
                                ? "rounded-md bg-warning-surface px-1.5 py-0.5 text-2xs text-warning-foreground"
                                : "rounded-md bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"
                            }
                          >
                            {label}
                          </span>
                        ),
                    )}
                  {review && (
                    <button
                      type="button"
                      aria-label={
                        (detail ? gt("Hide details") : gt("Show details")) +
                        " " +
                        (item.name ?? item.serverKey)
                      }
                      aria-expanded={detail}
                      className="rounded p-1 text-muted-foreground hover:bg-muted aria-expanded:rotate-180"
                      onClick={() => expand(detail ? null : i)}
                    >
                      <ChevronDownIcon className="size-3.5" />
                    </button>
                  )}
                </div>
                <div className="ms-6 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                  {!(checked && targets.length) &&
                    Array.from(new Set(sources.map(source)))
                      .filter((id) => id && id !== "common" && id !== "project")
                      .map((id) => (
                        <span key={id} className="rounded border px-1.5">
                          {agents[id] ?? id}
                        </span>
                      ))}
                  {!needsSource && (
                    <span className="font-mono">
                      {edits[i]?.version || item.version || item.transportKind} {item.status}
                    </span>
                  )}
                  {item.protectedKeys?.map((k) => (
                    <span key={k}>🔒 {k}</span>
                  ))}
                </div>
                {variants.length > 1 && (checked || detail) && (
                  <div className="ms-6">
                    <select
                      className={selectStyle + " w-full min-w-0"}
                      aria-label={gt("Source") + " · " + item.name}
                      disabled={!s.canManage}
                      value={edits[i]?.sourcePath ?? ""}
                      onChange={(e) => edit({ ...edits, [i]: { sourcePath: e.target.value } })}
                    >
                      <option value="" disabled>
                        {gt("Choose a source")}
                      </option>
                      {variants.map((variant) => (
                        <option key={variant.dirDigest ?? variant.path} value={variant.path}>
                          {[
                            origins(variant)
                              .map(source)
                              .map((id) => agents[id] ?? id)
                              .join(", "),
                            variant.version,
                            variant.path,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {checked && targets.length > 0 && (
                  <div className="ms-6 flex flex-wrap items-center gap-1.5 text-xs">
                    {targets.map(({ key, checked: managed, different, importOnly, target }) => (
                      <label
                        key={key}
                        className="flex items-center gap-1.5 rounded-md border px-2 py-1 has-checked:border-primary/40 has-checked:bg-primary/5 has-disabled:text-muted-foreground"
                      >
                        <input
                          type="checkbox"
                          className="accent-primary"
                          checked={managed}
                          disabled={importOnly || !s.canManage}
                          onChange={(e) =>
                            edit({
                              ...edits,
                              [i]: { ...edits[i], [key]: e.target.checked ? "yes" : "no" },
                            })
                          }
                        />
                        {target.agentId === "common"
                          ? gt("Shared")
                          : (agents[target.agentId] ?? target.agentId)}
                        {importOnly ? (
                          <span>· {gt("Import only")}</span>
                        ) : different ? (
                          <span className="text-warning-foreground">
                            · {gt("Replace different version")}
                          </span>
                        ) : null}
                      </label>
                    ))}
                    {targets.some(
                      ({ target, importOnly }) => target.agentId === "common" && !importOnly,
                    ) && (
                      <p className="w-full text-muted-foreground">
                        {gt("Managing the shared folder affects all agents that use it.")}
                      </p>
                    )}
                  </div>
                )}
                {detail && !needsSource && (
                  <div className="ms-6 space-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {review && <p className="font-medium">{item.name ?? item.serverKey}</p>}
                    <p>{item.description}</p>
                    {review && (
                      <label className="flex items-center gap-2">
                        {gt("Version")}
                        <Input
                          className="max-w-44"
                          disabled={!s.canManage}
                          value={edits[i]?.version ?? item.version ?? ""}
                          onChange={(e) =>
                            edit({ ...edits, [i]: { ...edits[i], version: e.target.value } })
                          }
                        />
                      </label>
                    )}
                    {(skill ? variants.flatMap(origins) : sources).map((o) => (
                      <p
                        className="font-mono text-2xs"
                        key={source(o) + (o.path ?? o.sourceLocator)}
                      >
                        {o.path ?? o.sourceLocator}
                      </p>
                    ))}
                  </div>
                )}
                {skill && conflict && checked && !needsSource && (
                  <div className="ms-6 flex flex-wrap gap-2">
                    {Object.entries({
                      rename: gt("Rename"),
                      new_revision: gt("Upgrade revision"),
                    }).map(([key, label]) => (
                      <label
                        key={key}
                        className="flex cursor-pointer items-center gap-1.5 rounded-lg border bg-background px-2 py-1 text-xs has-checked:border-primary"
                      >
                        <input
                          type="radio"
                          name={"resolution-" + i}
                          className="accent-primary"
                          checked={resolution === key}
                          onChange={() =>
                            edit({
                              ...edits,
                              [i]: { ...edits[i], newName: "", conflictResolution: key },
                            })
                          }
                        />
                        {label}
                      </label>
                    ))}
                    <Action
                      onClick={() => {
                        select(selected.filter((n) => n !== i));
                        edit({ ...edits, [i]: {} });
                      }}
                    >
                      {gt("Skip")}
                    </Action>
                  </div>
                )}
                {((checked && resolution === "rename") || !skill) && (
                  <Input
                    placeholder={gt("New name")}
                    value={edits[i]?.newName ?? ""}
                    onChange={(e) =>
                      edit({ ...edits, [i]: { ...edits[i], newName: e.target.value } })
                    }
                  />
                )}
              </div>
            );
          })}
          {!!scan.warnings?.length &&
            scan.warnings.map((warning) => {
              const w = warning as { path?: string; error?: string } | null;
              return (
                <div
                  className="flex items-start gap-2 bg-destructive/5 p-3 text-xs text-destructive [overflow-wrap:anywhere]"
                  key={JSON.stringify(warning)}
                >
                  <input type="checkbox" disabled />
                  <div>
                    {w?.error ?? String(warning)}
                    <p className="font-mono">{w?.path}</p>
                  </div>
                </div>
              );
            })}
        </div>
      </div>
      <div
        className={
          review
            ? "shrink-0 space-y-3 border-t bg-popover px-5 py-4"
            : "sticky bottom-0 space-y-2 bg-background py-2"
        }
      >
        {review && (
          <fieldset className="min-w-0 space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              {[true, false].map((manage) => (
                <label
                  key={String(manage)}
                  className="flex cursor-pointer items-center gap-1.5 font-medium"
                >
                  <input
                    type="radio"
                    name="skill-import-mode"
                    className="accent-primary"
                    checked={takeover === manage}
                    onChange={() => take(manage)}
                  />
                  {manage ? gt("Import and manage") : gt("Import only")}
                </label>
              ))}
            </div>
            <p className="text-muted-foreground">
              {takeover
                ? gt(
                    "LinxWork backs up checked folders and keeps them in sync. Project folders stay unchanged.",
                  )
                : gt("Add to the library without taking over source folders.")}
            </p>
          </fieldset>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {pending && (
            <button
              type="button"
              className="me-auto text-xs text-warning-foreground"
              onClick={() => {
                setAgent("");
                setScope("");
                setQuery("");
                requestAnimationFrame(() => {
                  const row = listRef.current?.querySelector<HTMLElement>(
                    '[data-candidate="' + pending.i + '"]',
                  );
                  row?.scrollIntoView({ block: "center" });
                  row
                    ?.querySelector<HTMLElement>(
                      pending.needsSource
                        ? "select"
                        : edits[pending.i]?.conflictResolution === "rename"
                          ? "input[placeholder]"
                          : 'input[type="radio"]',
                    )
                    ?.focus({ preventScroll: true });
                });
              }}
            >
              {pending.needsSource ? gt("Choose a source") : gt("Resolve conflict")}
            </button>
          )}
          {review && (
            <Button type="button" variant="outline" size="sm" onClick={s.cancel}>
              {gt("Cancel")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={!s.canManage || !chosen.length || !!pending}
            onClick={() => void s.run(submit)}
          >
            {expert ? (skill ? gt("Import into draft") : gt("Import and verify")) : gt("Import")} (
            {chosen.length})
          </Button>
        </div>
      </div>
    </div>
  );
}
function SkillGroupSettingsDrawer({ s }: { s: Sync }) {
  const gt = useGT();
  const groups = s.matrix.groups ?? [];
  return (
    <>
      {s.canManage && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">{gt("Create")}</h3>
          <GroupEditor s={s} group={{ groupId: "", displayName: "", colorToken: "blue" }} />
        </div>
      )}
      <div className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {gt("Skill groups")} · {groups.length}
        </h3>
        <div className="divide-y rounded-xl border">
          {groups.map((g) => (
            <GroupEditor key={g.groupId} s={s} group={g} />
          ))}
          <div className="flex items-center gap-2 px-3 py-3 text-muted-foreground">
            <span className="mx-2 size-3 rounded-full border border-dashed border-current" />
            <span className="flex-1">{gt("Ungrouped")}</span>
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs tabular-nums">
              {s.matrix.rows.filter((r) => !r.groupId).length}
            </span>
          </div>
        </div>
      </div>
    </>
  );
}
function GroupEditor({ s, group }: { s: Sync; group: Group }) {
  const gt = useGT();
  const [name, rename] = useState(group.displayName);
  const [color, setColor] = useState(group.colorToken);
  const [picking, setPicking] = useState(false);
  const creating = !group.groupId;
  const changed = name.trim() !== group.displayName || color !== group.colorToken;
  const save = (op: string) =>
    s.run(async () => {
      await s.rpc(s.prefix + "groups." + op, {
        groupId: group.groupId || undefined,
        displayName: name.trim(),
        colorToken: color,
      });
      if (creating) {
        rename("");
        setColor("blue");
      }
      await s.reload();
    });
  return (
    <form
      className={creating ? "flex items-center gap-2" : "flex items-center gap-2 p-2.5"}
      onSubmit={(e) => {
        e.preventDefault();
        if (s.canManage && changed && name.trim()) void save(creating ? "create" : "update");
      }}
    >
      <Popover open={picking} onOpenChange={setPicking}>
        <PopoverTrigger
          disabled={!s.canManage}
          aria-label={gt("Color") + " " + name}
          render={<Button type="button" size="icon" variant="outline" />}
        >
          <span
            className="size-3.5 rounded-full"
            style={{ background: palette[color as keyof typeof palette] }}
          />
        </PopoverTrigger>
        <PopoverPopup padding="compact" align="start">
          <div className="flex gap-2">
            {Object.entries(palette).map(([k, v]) => (
              <button
                type="button"
                className="grid size-5 place-items-center rounded-full text-white"
                aria-label={k}
                aria-pressed={k === color}
                key={k}
                style={{ background: v }}
                onClick={() => {
                  setColor(k);
                  setPicking(false);
                }}
              >
                {k === color && <CheckIcon className="size-3.5" />}
              </button>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
      <Input
        className="min-w-0 flex-1"
        disabled={!s.canManage}
        aria-label={creating ? gt("Group name") : gt("Rename") + " " + group.displayName}
        placeholder={gt("Group name")}
        value={name}
        onChange={(e) => rename(e.target.value)}
      />
      {!creating && (
        <span className="rounded-md bg-muted px-2 py-0.5 text-xs tabular-nums">
          {s.matrix.rows.filter((r) => r.groupId === group.groupId).length}
        </span>
      )}
      {s.canManage && (creating || changed) && (
        <Button type="submit" size="sm" disabled={!name.trim()}>
          {creating ? gt("Add") : gt("Save")}
        </Button>
      )}
      {s.canManage && !creating && (
        <Button
          size="xs"
          type="button"
          variant="ghost-destructive"
          aria-label={gt("Delete group") + " " + group.displayName}
          onClick={() => void save("delete")}
        >
          <Trash2Icon className="size-4" />
        </Button>
      )}
    </form>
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
function GitHubSourceDialog({
  s,
  source,
  onChange,
  manageRepo,
  onCloseManager,
}: {
  manageRepo: boolean;
  onCloseManager: () => void;
  s: Sync;
  source: Source | undefined;
  onChange: (id: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const repos = s.sources.filter((item) => item.provider === "github");
  const [editing, setEditing] = useState<Source | undefined>(source);
  const [repo, setRepo] = useState(source?.repoSlug ?? "");
  const [branch, setBranch] = useState(source?.branch ?? "");
  const [basePath, setBase] = useState(source?.basePath ?? "");
  const [enabled, enable] = useState(source?.enabled ?? true);
  const [pat, setPat] = useState("");
  function reset(current?: Source) {
    setRepo(current?.repoSlug ?? "");
    setBranch(current?.branch ?? "");
    setBase(current?.basePath ?? "");
    enable(current?.enabled ?? true);
    setPat("");
    setEditing(current);
    s.report("");
  }
  const commit = (remove: boolean) =>
    s.run(async () => {
      const result = await s.rpc<{ sourceId: string }>(
        s.prefix + (remove ? "remoteSources.delete" : "remoteSources.save"),
        remove
          ? { sourceId: editing?.sourceId }
          : {
              provider: "github",
              sourceId: editing?.sourceId,
              branch,
              basePath,
              enabled,
              repoSlug: repo.trim(),
              label: editing?.label || repo.trim(),
              patSlot: pat ? { kind: "secret_set", value: pat } : undefined,
            },
      );
      setPat("");
      setOpen(false);
      onCloseManager();
      onChange(remove ? "" : result.sourceId);
      await s.reloadSources();
    });
  return (
    <Dialog
      open={open || manageRepo}
      onOpenChange={(next) => {
        if (s.busy) return;
        if (!next) onCloseManager();
        reset(next ? source : undefined);
        setOpen(next);
      }}
    >
      <DialogTrigger
        render={<Button type="button" variant="outline" size="sm" className="ms-auto" />}
      >
        <GitBranchIcon className="size-4" />
        GitHub
      </DialogTrigger>
      <DialogPopup bottomStickOnMobile={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>GitHub · {gt("Repository")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {!!repos.length && (
            <select
              className={selectStyle + " w-full"}
              aria-label={gt("Repositories")}
              disabled={s.busy}
              value={editing?.sourceId ?? ""}
              onChange={(event) =>
                reset(repos.find((item) => item.sourceId === event.target.value))
              }
            >
              <option value="">+ {gt("Add")}</option>
              {repos.map((item) => (
                <option value={item.sourceId} key={item.sourceId}>
                  {item.label}
                </option>
              ))}
            </select>
          )}
          <fieldset className="min-w-0 space-y-3 text-sm" disabled={s.busy || editing?.isBuiltin}>
            <label className="block space-y-1.5">
              {gt("Repository")}
              <Input
                placeholder="owner/repo"
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
              />
            </label>
            <label className="block space-y-1.5">
              {gt("Branch")}
              <Input
                placeholder="main"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
              />
            </label>
            <label className="block space-y-1.5">
              {gt("Repository subdirectory")}
              <Input
                placeholder="skills/"
                value={basePath}
                onChange={(e) => setBase(e.target.value)}
              />
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="accent-primary"
                checked={enabled}
                onChange={(e) => enable(e.target.checked)}
              />
              {gt("Enabled")}
            </label>
          </fieldset>
          <label className="block space-y-1.5 text-sm">
            {gt("Access token")}
            <Input
              disabled={s.busy}
              type="password"
              autoComplete="off"
              placeholder={editing?.hasPat ? "••••••••" : "PAT"}
              value={pat}
              onChange={(e) => setPat(e.target.value)}
            />
          </label>
          {s.message && (
            <p role="alert" className="text-xs break-words text-destructive">
              {s.message}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          {editing && !editing.isBuiltin && (
            <Button
              disabled={s.busy}
              type="button"
              variant="ghost-destructive"
              size="sm"
              className="me-auto"
              onClick={() => void commit(true)}
            >
              {gt("Delete source")}
            </Button>
          )}
          <DialogClose render={<Button variant="outline" size="sm" disabled={s.busy} />}>
            {gt("Cancel")}
          </DialogClose>
          <Button size="sm" disabled={s.busy || !repo.trim()} onClick={() => void commit(false)}>
            {gt("Save")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
function RemoteSkillDiscoveryPanel({
  s,
  provider,
  manageRepo,
  onCloseManager,
}: {
  s: Sync;
  provider: "github" | "skills_sh" | undefined;
  manageRepo: boolean;
  onCloseManager: () => void;
}) {
  type Hit = { installed?: boolean; sourceId: string; skillLocator: string; name: string };
  const gt = useGT();
  const { prefix, run, rpc, canManage } = s;
  const sources = s.sources.filter((o) => !provider || o.provider === provider);
  const [selectedSource, pick] = useState("");
  const sourceId =
    selectedSource ||
    (provider ? (sources.find((o) => o.enabled)?.sourceId ?? sources[0]?.sourceId ?? "") : "");
  const [cursor, setCursor] = useState<string | null>(null);
  const [query, search] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [hit, select] = useState<Hit>();
  const [preview, show] = useState<unknown>();
  const [targets, setTargets] = useState<string[]>([]);
  const [resolution, resolve] = useState("");
  const [newName, rename] = useState("");
  function findHits(after: string | null) {
    if (provider && !source?.enabled) return;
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
  function chooseSource(id: string) {
    pick(id);
    setCursor(null);
    setHits([]);
    select(undefined);
  }
  return (
    <>
      {provider !== "skills_sh" && (
        <div className={strip}>
          <select
            className={selectStyle + " min-w-0 max-w-full"}
            aria-label={gt("Source")}
            value={sourceId}
            onChange={(e) => chooseSource(e.target.value)}
          >
            {!provider && <option value="">{gt("All")}</option>}
            {sources.map((o) => (
              <option key={o.sourceId} value={o.sourceId}>
                {o.label}
                {o.hasPat ? " 🔒" : ""}
              </option>
            ))}
          </select>
          {canManage && (
            <GitHubSourceDialog
              s={s}
              key={manageRepo ? "manage" : "trigger"}
              manageRepo={manageRepo}
              onCloseManager={onCloseManager}
              source={source?.provider === "skills_sh" ? undefined : source}
              onChange={chooseSource}
            />
          )}
        </div>
      )}
      <form
        className={strip}
        onSubmit={(e) => {
          e.preventDefault();
          void findHits(null);
        }}
      >
        <Input
          className="min-w-0 flex-1"
          type="search"
          placeholder={gt("Search")}
          value={query}
          onChange={(e) => {
            search(e.target.value);
            setCursor(null);
            setHits([]);
            select(undefined);
          }}
        />
        <Button type="submit" size="sm" disabled={!!provider && !source?.enabled}>
          {gt("Search")}
        </Button>
      </form>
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
        shared={skill}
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
      {agent !== "common" && (
        <>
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
        </>
      )}
      <hr />
      <Action
        onClick={() =>
          run(async () =>
            list(
              (
                await rpc<{ backups: ((typeof backups)[number] & { agentId: string })[] }>(
                  "linx.sync.backups.list",
                  {
                    ...(agent !== "common" && { agentId: agent }),
                    assetType: skill ? "skill" : "mcp",
                  },
                )
              ).backups.filter((backup) => agent !== "common" || backup.agentId === agent),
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
