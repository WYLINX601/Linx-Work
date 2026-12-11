import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type LinxExpertSummary,
  type LinxSuiteSummary,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  SearchIcon,
  UsersRoundIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { linxExperts, linxSuites } from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { readIdentityTitle } from "../linx/linxIdentityName";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";

type RoleView = "root" | "experts" | "suites";

/**
 * The composer's single Expert/Suite entry point. Engine identifiers, revisions, and snapshot
 * hashes stay out of everything a person reads here.
 */
export function LinxRolePicker({
  environmentId,
  draftTarget,
}: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<RoleView>("root");
  const [query, setQuery] = useState("");
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const expertChoice = useComposerDraftStore(
    (store) => store.getComposerDraft(draftTarget)?.linxLaunch,
  );
  const suiteChoice = useComposerDraftStore(
    (store) => store.getComposerDraft(draftTarget)?.linxSuiteLaunch,
  );
  const experts = useEnvironmentQuery(
    canOperate && view === "experts" ? linxExperts({ environmentId, input: {} }) : null,
  );
  const suites = useEnvironmentQuery(
    canOperate && view === "suites" ? linxSuites({ environmentId, input: {} }) : null,
  );
  if (!canOperate) return null;

  const selectedExpert = expertChoice?.environmentId === environmentId ? expertChoice.expert : null;
  const selectedSuite = suiteChoice?.environmentId === environmentId ? suiteChoice.suite : null;
  const selectedName =
    (selectedExpert === null || selectedExpert === undefined
      ? null
      : (readIdentityTitle(selectedExpert.title, selectedExpert.expertId) ??
        gt("Untitled Expert"))) ??
    selectedSuite?.name ??
    null;
  const selectedIcon = selectedExpert?.icon ?? selectedSuite?.icon ?? null;

  const close = () => {
    setOpen(false);
    setView("root");
    setQuery("");
  };

  const selectExpert = (expert: LinxExpertSummary) => {
    // Reselecting the frozen identity keeps its launch attempt, so a lost response can be
    // retried under the same client request id.
    if (selectedExpert?.snapshotId === expert.snapshotId) {
      close();
      return;
    }
    const { personaPreview: _preview, ...stored } = expert;
    const store = useComposerDraftStore.getState();
    store.setLinxLaunch(draftTarget, { environmentId, expert: stored, attempt: null });
    store.setLinxSuiteLaunch(draftTarget, null);
    close();
  };

  const selectSuite = (suite: LinxSuiteSummary) => {
    if (
      selectedSuite?.suiteId === suite.suiteId &&
      selectedSuite.currentRevision === suite.currentRevision
    ) {
      close();
      return;
    }
    const store = useComposerDraftStore.getState();
    store.setLinxSuiteLaunch(draftTarget, { environmentId, suite, attempt: null });
    store.setLinxLaunch(draftTarget, null);
    close();
  };

  const clearSelection = () => {
    const store = useComposerDraftStore.getState();
    store.setLinxLaunch(draftTarget, null);
    store.setLinxSuiteLaunch(draftTarget, null);
  };

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const expertLabel = (expert: LinxExpertSummary) =>
    readIdentityTitle(expert.title, expert.expertId) ?? gt("Untitled Expert");
  const expertOptions = (experts.data ?? []).filter(
    (expert) => !normalizedQuery || expert.title.toLocaleLowerCase().includes(normalizedQuery),
  );
  const suiteOptions = (suites.data ?? []).filter(
    (suite) =>
      !suite.archived &&
      (!normalizedQuery || suite.name.toLocaleLowerCase().includes(normalizedQuery)),
  );
  const showSearch =
    (view === "experts" && (experts.data?.length ?? 0) > 6) ||
    (view === "suites" && (suites.data?.length ?? 0) > 6);

  const trigger =
    selectedName !== null ? (
      <span
        data-chat-role-picker
        className="inline-flex h-7 max-w-40 items-center gap-1 rounded-full border border-border/70 bg-accent/60 ps-1.5 pe-1"
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={gt("{name}, choose an Expert or Suite", { name: selectedName })}
              className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <LinxIdentityAvatar
            environmentId={environmentId}
            icon={selectedIcon}
            name={selectedName}
            entityId={selectedExpert?.expertId ?? selectedSuite?.suiteId ?? null}
            kind={selectedSuite === null ? "expert" : "suite"}
            size="xs"
          />
          <span className="truncate text-xs font-medium text-foreground">{selectedName}</span>
        </PopoverTrigger>
        <button
          type="button"
          aria-label={gt("Clear selection")}
          onClick={(event) => {
            event.stopPropagation();
            clearSelection();
          }}
          className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <XIcon className="size-3" />
        </button>
      </span>
    ) : (
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <ComposerControl
                  size="xs"
                  aria-label={gt("Choose an Expert or Suite")}
                  data-chat-role-picker
                />
              }
            />
          }
        >
          <BotIcon className="size-4" strokeWidth={1.75} />
        </TooltipTrigger>
        <TooltipPopup side="top">{gt("Choose an Expert or Suite")}</TooltipPopup>
      </Tooltip>
    );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setView("root");
          setQuery("");
        }
      }}
    >
      {trigger}
      <PopoverPopup
        side="top"
        align="start"
        padding="compact"
        className="w-60"
        {...composerFloatingLayerProps}
        onKeyDown={(event) => {
          if (view === "root") return;
          const editing =
            event.target instanceof HTMLElement &&
            (event.target.tagName === "INPUT" ||
              event.target.tagName === "TEXTAREA" ||
              event.target.isContentEditable);
          if (event.key === "Escape" || (event.key === "ArrowLeft" && !editing)) {
            event.preventDefault();
            event.stopPropagation();
            setView("root");
            setQuery("");
          }
        }}
      >
        {view === "root" ? (
          <div className="flex flex-col py-1" data-linx-role-picker-menu="root">
            <RoleEntry
              icon={<BotIcon className="size-4" strokeWidth={1.75} />}
              label={gt("Experts")}
              onClick={() => {
                setView("experts");
                setQuery("");
              }}
            />
            <RoleEntry
              icon={<UsersRoundIcon className="size-4" strokeWidth={1.75} />}
              label={gt("Suites")}
              onClick={() => {
                setView("suites");
                setQuery("");
              }}
            />
            {selectedName !== null ? (
              <button
                type="button"
                className="mt-1 border-t border-border/60 px-2 py-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:bg-accent"
                onClick={() => {
                  clearSelection();
                  close();
                }}
              >
                {gt("Clear selection")}
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex min-h-0 flex-col py-1">
            <div className="flex items-center gap-1 px-1 pb-1">
              <button
                type="button"
                aria-label={gt("Back")}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  setView("root");
                  setQuery("");
                }}
              >
                <ArrowLeftIcon className="size-3.5" />
              </button>
              <span className="text-xs font-medium text-foreground">
                {view === "experts" ? gt("Experts") : gt("Suites")}
              </span>
            </div>
            {showSearch ? (
              <div className="flex h-7 items-center gap-1.5 rounded-md bg-accent/40 px-2">
                <SearchIcon className="size-3 shrink-0 text-muted-foreground" />
                <input
                  value={query}
                  aria-label={gt("Search")}
                  placeholder={gt("Search")}
                  onChange={(event) => setQuery(event.currentTarget.value)}
                  className="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
              </div>
            ) : null}
            <div className="mt-1 max-h-64 overflow-y-auto">
              {view === "experts" ? (
                experts.error ? (
                  <RoleEmpty
                    message={gt("Experts could not be loaded.")}
                    actionLabel={gt("Create in AI Studio")}
                    onAction={() => {
                      close();
                      void router.navigate({
                        to: "/studio/experts",
                        search: { environment: environmentId },
                      });
                    }}
                  />
                ) : experts.isPending ? (
                  <RoleHint>{gt("Loading Experts…")}</RoleHint>
                ) : normalizedQuery.length > 0 &&
                  expertOptions.length === 0 &&
                  (experts.data?.length ?? 0) > 0 ? (
                  <RoleHint>{gt("No matching experts.")}</RoleHint>
                ) : expertOptions.length === 0 ? (
                  <RoleEmpty
                    message={gt("No Experts yet")}
                    actionLabel={gt("Create in AI Studio")}
                    onAction={() => {
                      close();
                      void router.navigate({
                        to: "/studio/experts",
                        search: { environment: environmentId },
                      });
                    }}
                  />
                ) : (
                  expertOptions.map((expert) => (
                    <RoleRow
                      key={expert.expertId}
                      selected={selectedExpert?.expertId === expert.expertId}
                      avatar={
                        <LinxIdentityAvatar
                          environmentId={environmentId}
                          icon={expert.icon ?? null}
                          name={expertLabel(expert)}
                          entityId={expert.expertId}
                          kind="expert"
                          size="sm"
                        />
                      }
                      label={expertLabel(expert)}
                      onClick={() => selectExpert(expert)}
                    />
                  ))
                )
              ) : suites.error ? (
                <RoleEmpty
                  message={gt("Suites could not be loaded.")}
                  actionLabel={gt("Create in AI Studio")}
                  onAction={() => {
                    close();
                    void router.navigate({
                      to: "/studio/suites",
                      search: { environment: environmentId },
                    });
                  }}
                />
              ) : suites.isPending ? (
                <RoleHint>{gt("Loading Suites…")}</RoleHint>
              ) : normalizedQuery.length > 0 &&
                suiteOptions.length === 0 &&
                (suites.data?.length ?? 0) > 0 ? (
                <RoleHint>{gt("No matching suites.")}</RoleHint>
              ) : suiteOptions.length === 0 ? (
                <RoleEmpty
                  message={gt("No Suites yet")}
                  actionLabel={gt("Create in AI Studio")}
                  onAction={() => {
                    close();
                    void router.navigate({
                      to: "/studio/suites",
                      search: { environment: environmentId },
                    });
                  }}
                />
              ) : (
                suiteOptions.map((suite) => (
                  <RoleRow
                    key={suite.suiteId}
                    selected={selectedSuite?.suiteId === suite.suiteId}
                    avatar={
                      <LinxIdentityAvatar
                        environmentId={environmentId}
                        icon={suite.icon ?? null}
                        name={suite.name}
                        entityId={suite.suiteId}
                        kind="suite"
                        size="sm"
                      />
                    }
                    label={suite.name}
                    detail={gt("{count} members", { count: suite.memberCount })}
                    onClick={() => selectSuite(suite)}
                  />
                ))
              )}
            </div>
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
}

function RoleEntry({
  icon,
  label,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent"
    >
      <span className="text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <ChevronRightIcon className="size-3.5 text-muted-foreground" />
    </button>
  );
}

function RoleRow({
  avatar,
  label,
  detail,
  selected,
  onClick,
}: {
  readonly avatar: ReactNode;
  readonly label: string;
  readonly detail?: string;
  readonly selected: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent",
        selected && "bg-accent/60",
      )}
    >
      {avatar}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {detail !== undefined ? (
        <span className="shrink-0 text-2xs text-muted-foreground">{detail}</span>
      ) : null}
      {selected ? <CheckIcon className="size-3.5 shrink-0 text-foreground" /> : null}
    </button>
  );
}

function RoleHint({ children }: { readonly children: ReactNode }) {
  return <p className="px-2 py-4 text-center text-xs text-muted-foreground">{children}</p>;
}

function RoleEmpty({
  message,
  actionLabel,
  onAction,
}: {
  readonly message: string;
  readonly actionLabel: string;
  readonly onAction: () => void;
}) {
  return (
    <div className="px-2 py-4 text-center text-xs text-muted-foreground">
      <p>{message}</p>
      <button
        type="button"
        onClick={onAction}
        className="mt-1 text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {actionLabel} →
      </button>
    </div>
  );
}
