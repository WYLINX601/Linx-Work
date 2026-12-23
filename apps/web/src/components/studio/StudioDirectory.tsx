import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, LinxIdentityIcon } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronDownIcon,
  EllipsisIcon,
  PackageIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { createContext, useContext, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import { cn } from "../../lib/utils";
import { linxExpertDefinitions, refreshLinxIdentityCaches } from "../../state/linx";
import { archiveExpertV2 } from "../../state/linxExpertV2";
import {
  archiveStudioSuiteV2,
  previewExpertArchive,
  studioSuitesV2,
} from "../../state/linxSuiteStudio";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { useStudioSearch, useStudioSelection, useStudioValue } from "./StudioWorkspace";

type Kind = "expert" | "suite";
type Target = {
  kind: Kind;
  id: string;
  name: string;
  revision: number;
  archived?: boolean;
  archivedAt?: string | null | undefined;
  deleted?: boolean | undefined;
  icon?: LinxIdentityIcon | null | undefined;
  legacy?: boolean;
  subtitle?: string;
};

export const SuiteArchiveTime = createContext<string | undefined>(undefined);

export function StudioMenu({
  environmentId,
  target,
  onCreate,
  onEdit,
  onChanged,
  onDiscard,
  disabled,
}: {
  environmentId: EnvironmentId;
  target: Target;
  onCreate?: () => void;
  onEdit: () => void;
  onChanged: () => void;
  onDiscard?: (() => void) | undefined;
  disabled?: boolean;
}) {
  const gt = useGT();
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const management = capabilities?.studioManagementV2 === true;
  const trash = capabilities?.linxStudioTrash === true;
  const preview = useAtomCommand(previewExpertArchive);
  const expert = useAtomCommand(archiveExpertV2);
  const suite = useAtomCommand(archiveStudioSuiteV2);
  const isExpert = target.kind === "expert";
  const suiteArchiveTime = useContext(SuiteArchiveTime);
  const archivedAt = target.archivedAt ?? (isExpert ? undefined : suiteArchiveTime);
  if (!management) return null;
  const change = async (action: "archive" | "delete" | "restore") => {
    if (busy || disabled || (target.archived && !archivedAt && !target.deleted)) return;
    setBusy(true);
    if (action === "archive") {
      let message = gt`Archive ${target.name}? It will be unavailable for new sessions.`;
      if (isExpert) {
        const impact = await preview({ environmentId, input: { affectedExpertId: target.id } });
        if (impact._tag !== "Success") {
          setBusy(false);
          return;
        }
        if (impact.value.length)
          message +=
            "\n" +
            gt`Affected teams (${impact.value.length})` +
            "\n" +
            impact.value.map((row) => row.name).join("\n");
      }
      if (!(await requestConfirmDialog(message))) {
        setBusy(false);
        return;
      }
    }
    if (
      action === "delete" &&
      !(await requestConfirmDialog(
        gt`Move ${target.name} to Trash? Existing chats keep their snapshots. You can restore it later.`,
      ))
    ) {
      setBusy(false);
      return;
    }
    const input =
      action === "delete"
        ? { expectedRevision: target.revision, action: "delete" as const }
        : action === "restore" && target.deleted
          ? { expectedRevision: target.revision, action: "restore" as const }
          : {
              expectedRevision: target.revision,
              expectedArchivedAt: archivedAt ?? null,
              archived: action === "archive",
            };
    const result = isExpert
      ? await expert({ environmentId, input: { ...input, expertId: target.id } })
      : await suite({ environmentId, input: { ...input, suiteId: target.id } });
    setBusy(false);
    if (result._tag !== "Success") return;
    refreshLinxIdentityCaches();
    onChanged();
    toastManager.add({
      type: "success",
      title:
        action === "restore"
          ? gt`Restored ${target.name}`
          : action === "delete"
            ? gt`Moved ${target.name} to Trash`
            : gt`Archived ${target.name}`,
    });
  };
  return (
    <Menu
      onOpenChangeComplete={(open) => {
        if (open) return;
        const action = afterClose.current;
        afterClose.current = undefined;
        action?.();
      }}
    >
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled || busy}
            aria-label={gt`Manage ${target.name}`}
          />
        }
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end" width="content" finalFocus={() => !afterClose.current}>
        {onCreate ? (
          <MenuItem
            onClick={() => {
              afterClose.current = onCreate;
            }}
          >
            <PlusIcon />
            {isExpert ? gt`New expert` : gt`New suite`}
          </MenuItem>
        ) : null}
        {!target.archived ? (
          <MenuItem
            onClick={() => {
              afterClose.current = onEdit;
            }}
          >
            <PencilIcon />
            {gt`Edit details`}
          </MenuItem>
        ) : null}
        {onDiscard ? (
          <MenuItem variant="destructive" onClick={onDiscard}>
            <Trash2Icon />
            {gt`Discard draft`}
          </MenuItem>
        ) : target.archived ? (
          <MenuItem
            disabled={!archivedAt && !target.deleted}
            onClick={() => void change("restore")}
          >
            <ArchiveRestoreIcon />
            {gt`Restore`}
          </MenuItem>
        ) : (
          <>
            <MenuItem onClick={() => void change("archive")}>
              <ArchiveIcon />
              {isExpert ? gt`Archive expert` : gt`Archive suite`}
            </MenuItem>
            {trash ? (
              <>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={() => void change("delete")}>
                  <Trash2Icon />
                  {isExpert ? gt`Delete expert` : gt`Delete suite`}
                </MenuItem>
              </>
            ) : null}
          </>
        )}
      </MenuPopup>
    </Menu>
  );
}

export function DirectoryRow({
  environmentId,
  target,
  selected,
  open,
  onChanged,
  canManage,
  draftId,
}: {
  environmentId: EnvironmentId;
  target: Target;
  selected: boolean;
  open: (edit: boolean) => void;
  onChanged: () => void;
  canManage: boolean;
  draftId?: string;
}) {
  const gt = useGT();
  const key = draftId ?? target.id;
  const [draft] = useStudioValue<{ title?: string; name?: string; icon?: LinxIdentityIcon | null }>(
    environmentId,
    `${target.kind}:form:${{ key }}`,
  );
  const name = draft?.title?.trim() || draft?.name?.trim() || target.name;
  const [shortName, job] = name.split(/\s+\u2014\s+/, 2);
  return (
    <div
      className={cn(
        "flex items-center rounded-lg hover:bg-sidebar-row-hover",
        selected && "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border/70",
      )}
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => open(false)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <LinxIdentityAvatar
          environmentId={environmentId}
          icon={draft?.icon === undefined ? (target.icon ?? null) : draft.icon}
          name={name}
          entityId={target.id}
          kind={target.kind}
          className="size-7"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{job ? shortName : name}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {draftId ? gt`Unsaved draft` : job || target.subtitle || `v${target.revision}`}
          </span>
        </span>
        {draft || draftId ? (
          <span className="size-1.5 shrink-0 rounded-full bg-primary">
            {!draftId ? <span className="sr-only">{gt`Unsaved draft`}</span> : null}
          </span>
        ) : null}
      </button>
      {canManage && !draftId && !target.legacy ? (
        <StudioMenu
          environmentId={environmentId}
          target={target}
          onEdit={() => open(true)}
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}

export function StudioDirectory({
  environmentId,
  canManage,
  search,
}: {
  environmentId: EnvironmentId;
  canManage: boolean;
  search: { environment?: string };
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const path = useLocation({ select: (location) => location.pathname });
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const useTeams =
    (canManage || capabilities?.studioManagementV2 === true) &&
    capabilities?.linxSuiteStudio === true &&
    resolveSuiteSessionCapabilities(capabilities).manage;
  const experts = useEnvironmentQuery(linxExpertDefinitions({ environmentId, input: {} }));
  const suites = useEnvironmentQuery(
    useTeams
      ? studioSuitesV2({ environmentId, input: canManage ? {} : { summaryOnly: true } })
      : null,
  );
  const expert = useStudioSelection(environmentId, "expert");
  const suite = useStudioSelection(environmentId, "suite");
  const [edition, setEdition] = useStudioValue<"v2" | "legacy">(environmentId, "suite:edition");
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<readonly string[]>([]);
  const needle = query.trim().toLocaleLowerCase();
  const matches = useStudioSearch(environmentId, needle);
  const targets: Target[] = [
    ...(experts.data ?? []).map((item) => ({
      kind: "expert" as const,
      id: item.expertId,
      name: item.title,
      revision: item.currentRevision,
      archived: item.archived,
      archivedAt: item.archivedAt,
      deleted: item.deleted,
      icon: item.icon,
      legacy: !item.roleType,
      subtitle:
        item.roleType === "coordinator"
          ? gt`Coordinator`
          : item.roleType === "specialist"
            ? gt`Specialist`
            : gt`Legacy`,
    })),
    ...(suites.data ?? []).map((item) => ({
      kind: "suite" as const,
      id: item.suiteId,
      icon: item.icon,
      name: item.name,
      revision: item.currentRevision,
      archived: item.archived,
      archivedAt: item.archivedAt,
      deleted: item.deleted,
    })),
  ];
  const groups = [
    {
      key: "expert",
      label: gt`Experts`,
      items: targets.filter((item) => item.kind === "expert" && !item.archived && !item.deleted),
    },
    {
      key: "suite",
      label: gt`Suites`,
      items: targets.filter((item) => item.kind === "suite" && !item.archived && !item.deleted),
    },
    {
      key: "archive",
      label: gt`Archived`,
      items: targets.filter((item) => item.archived && !item.deleted),
    },
    {
      key: "trash",
      label: gt`Trash`,
      items: targets.filter((item) => item.deleted),
    },
  ];
  const go = (kind: Kind) => {
    if (kind === "suite") setEdition("v2");
    void navigate({ to: kind === "expert" ? "/studio/experts" : "/studio/suites", search });
  };
  return (
    <>
      <div className="mx-3 mb-3 flex h-8 items-center gap-2 rounded-lg border border-border bg-background px-2">
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          type="search"
          aria-label={gt`Search experts and suites`}
          placeholder={gt`Search experts and suites`}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
          className="min-w-0 flex-1 bg-transparent text-xs outline-none"
        />
      </div>
      {needle ? (
        <Button variant="ghost" onClick={() => setQuery("")}>
          {gt`Clear search`}
        </Button>
      ) : null}
      <div className="min-h-0 flex-1 space-y-3 overflow-auto px-2">
        {groups.map(({ key, label, items }) => {
          const kind = key === "expert" || key === "suite" ? key : null;
          if (!kind && !items.length) return null;
          const selection = kind === "expert" ? expert : suite;
          const expanded = !!needle || !collapsed.includes(key);
          const visible = items.filter((item) => matches(item.kind, item.id, item.name));
          const draftTitle = kind === "expert" ? gt`Untitled expert` : gt`New suite`;
          const drafts = kind
            ? selection.drafts.filter((draftId) => matches(kind, draftId, draftTitle))
            : [];
          return (
            <section key={key}>
              <div className="flex items-center gap-1 px-1">
                <button
                  type="button"
                  className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-xs font-semibold"
                  aria-expanded={expanded}
                  onClick={() =>
                    setCollapsed(
                      expanded ? [...collapsed, key] : collapsed.filter((entry) => entry !== key),
                    )
                  }
                >
                  <ChevronDownIcon
                    className={cn("size-3.5 text-muted-foreground", !expanded && "-rotate-90")}
                  />
                  {label}
                  <span className="font-normal text-muted-foreground">
                    {visible.length + drafts.length}
                  </span>
                </button>
                {kind &&
                capabilities?.studioManagementV2 === true &&
                canManage &&
                (kind === "expert" || (useTeams && capabilities.suiteManualsV2 === true)) ? (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={kind === "expert" ? gt`New expert` : gt`New suite`}
                    onClick={() => {
                      setQuery("");
                      setCollapsed(collapsed.filter((entry) => entry !== key));
                      selection.create();
                      go(kind);
                    }}
                  >
                    <PlusIcon />
                  </Button>
                ) : null}
              </div>
              {expanded ? (
                <div className="space-y-0.5">
                  {kind && canManage && selection.discarded && (
                    <Button
                      className="max-w-full"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        selection.undo();
                        setQuery("");
                        go(kind);
                      }}
                    >
                      <span className="truncate">
                        {gt`Undo discard of ${selection.discarded.name}`}
                      </span>
                    </Button>
                  )}
                  {kind
                    ? drafts.map((draftId) => (
                        <DirectoryRow
                          key={draftId}
                          environmentId={environmentId}
                          draftId={draftId}
                          target={{
                            kind,
                            id: draftId,
                            name: draftTitle,
                            revision: 0,
                          }}
                          selected={
                            selection.draftId === draftId &&
                            path === `/studio/${{ kind }}s` &&
                            (kind !== "suite" || edition !== "legacy")
                          }
                          open={() => {
                            selection.resume(draftId);
                            go(kind);
                          }}
                          onChanged={() => {}}
                          canManage={canManage}
                        />
                      ))
                    : null}
                  {visible.map((item) => {
                    const active = item.kind === "expert" ? expert : suite;
                    const first = groups.find((group) => group.key === item.kind)?.items[0];
                    return (
                      <DirectoryRow
                        key={`${item.kind}:${item.id}`}
                        environmentId={environmentId}
                        target={item}
                        canManage={canManage}
                        selected={
                          path === `/studio/${item.kind}s` &&
                          (item.kind !== "suite" || edition !== "legacy") &&
                          !active.draftId &&
                          (active.id ?? first?.id) === item.id
                        }
                        open={(edit) => {
                          active.select(item.id, edit);
                          go(item.kind);
                        }}
                        onChanged={() => {
                          if (item.kind === "suite") suites.refresh();
                          else experts.refresh();
                          if ((active.id ?? first?.id) === item.id && !active.draftId)
                            active.select(null);
                        }}
                      />
                    );
                  })}
                  {!visible.length && kind && !drafts.length ? (
                    <Link
                      to={kind === "expert" ? "/studio/experts" : "/studio/suites"}
                      search={search}
                      className="block px-3 py-2 text-xs text-muted-foreground hover:underline"
                    >
                      {needle
                        ? gt`No matches`
                        : kind === "expert"
                          ? gt`No experts yet`
                          : useTeams
                            ? gt`No suites yet.`
                            : gt`Legacy suites`}
                    </Link>
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })}
        {experts.error || suites.error ? (
          <p role="alert" className="p-2 text-xs text-destructive">
            {experts.error ?? suites.error}
            <Button
              onClick={() => {
                experts.refresh();
                suites.refresh();
              }}
            >
              {gt`Retry`}
            </Button>
          </p>
        ) : null}
      </div>
      <div className="mx-2 border-t border-sidebar-border py-2">
        {(
          [
            { to: "/studio/skills", label: gt`Skills`, icon: PackageIcon },
            { to: "/studio/mcp", label: gt`MCP connections`, icon: PlugIcon },
          ] as const
        ).map(({ to, label, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            search={search}
            aria-current={path === to ? "page" : undefined}
            className={cn(
              "flex h-9 items-center gap-2.5 rounded-lg px-3 text-sm hover:bg-sidebar-row-hover",
              path === to && "bg-sidebar-row-active",
            )}
          >
            <Icon className="size-4" />
            {label}
          </Link>
        ))}
      </div>
    </>
  );
}
