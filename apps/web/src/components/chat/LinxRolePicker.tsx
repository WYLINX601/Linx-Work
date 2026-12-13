import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  ProviderInstanceId,
  type EnvironmentId,
  type LinxExpertSummary,
  type LinxSuiteContextScope,
  type LinxSuiteWorkspaceSeat,
  type LinxSuiteWorkspaceCatalog,
  type ProjectId,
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
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import {
  type ComposerThreadTarget,
  type LinxSuiteDraftLaunch,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { cn, randomUUID } from "../../lib/utils";
import { linxExperts } from "../../state/linx";
import { openSuiteContext, openSuiteMember, suiteWorkspaceCatalog } from "../../state/linxSuite";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { readIdentityTitle } from "../linx/linxIdentityName";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";

type RoleView = "root" | "experts" | "suites" | "seats";
type SuiteWorkspaceChoice =
  | { readonly kind: "new"; readonly workspace: LinxSuiteWorkspaceCatalog["suites"][number] }
  | {
      readonly kind: "existing";
      readonly workspace: LinxSuiteWorkspaceCatalog["contexts"][number];
    };

/**
 * The composer's single Expert/Suite entry point. Engine identifiers, revisions, and snapshot
 * hashes stay out of everything a person reads here.
 */
export function LinxRolePicker({
  environmentId,
  draftTarget,
  suiteScope,
  suiteUnavailableReason,
  suiteNextSession = false,
  onSelected,
}: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly suiteUnavailableReason?: string | undefined;
  readonly suiteNextSession?: boolean;
  readonly onSelected?: () => void;
  readonly suiteScope?:
    | {
        readonly projectId: ProjectId;
        readonly scope: LinxSuiteContextScope;
      }
    | undefined;
}) {
  const gt = useGT();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<RoleView>("root");
  const [query, setQuery] = useState("");
  const [workspaceChoice, setWorkspaceChoice] = useState<SuiteWorkspaceChoice | null>(null);
  const [workflowChoice, setWorkflowChoice] = useState<{
    readonly workflowId: string;
    readonly title: string;
  } | null>(null);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOpenContext = useAtomValue(openSuiteContext.permissionAtom(environmentId));
  const canOpenMember = useAtomValue(openSuiteMember.permissionAtom(environmentId));
  const suiteProjectId = suiteScope?.projectId;
  const suiteContextScope = suiteScope?.scope ?? { kind: "project" as const };
  const canPickSuiteSeat = suiteProjectId !== undefined && canOpenContext && canOpenMember;
  const workspaceCatalog = useEnvironmentQuery(
    canPickSuiteSeat && suiteProjectId !== undefined && (view === "suites" || view === "seats")
      ? suiteWorkspaceCatalog({
          environmentId,
          input: {
            projectId: suiteProjectId,
            ...(suiteNextSession ? { sessionProtocol: 1 as const, scope: suiteContextScope } : {}),
          },
        })
      : null,
  );
  const expertChoice = useComposerDraftStore(
    (store) => store.getComposerDraft(draftTarget)?.linxLaunch,
  );
  const suiteChoice = useComposerDraftStore(
    (store) => store.getComposerDraft(draftTarget)?.linxSuiteLaunch,
  );
  const experts = useEnvironmentQuery(
    canOperate && view === "experts"
      ? linxExperts({ environmentId, input: { includeV2: true } })
      : null,
  );
  if (!canOperate) return null;

  const selectedExpert = expertChoice?.environmentId === environmentId ? expertChoice.expert : null;
  const selectedSuite = suiteChoice ?? null;
  const selectedName =
    (selectedExpert === null || selectedExpert === undefined
      ? null
      : (readIdentityTitle(selectedExpert.title, selectedExpert.expertId) ??
        gt("Untitled Expert"))) ??
    (selectedSuite ? selectedSuite.name + " · " + selectedSuite.seat.title : null);
  const selectedIcon = selectedExpert?.icon ?? null;

  const close = () => {
    setOpen(false);
    setView("root");
    setQuery("");
    setWorkspaceChoice(null);
    setWorkflowChoice(null);
  };

  const selectExpert = (expert: LinxExpertSummary) => {
    // Reselecting the frozen identity keeps its launch attempt, so a lost response can be
    // retried under the same client request id.
    if (selectedExpert?.snapshotId === expert.snapshotId) {
      close();
      onSelected?.();
      return;
    }
    const { personaPreview: _preview, ...stored } = expert;
    const store = useComposerDraftStore.getState();
    if (expert.preferredModel && !store.getComposerDraft(draftTarget)?.modelSelectionExplicit) {
      store.setModelSelection(
        draftTarget,
        {
          instanceId: ProviderInstanceId.make(expert.preferredModel.instanceId),
          model: expert.preferredModel.model,
        },
        { replaceOptions: true },
      );
    }
    store.setLinxLaunch(draftTarget, { environmentId, expert: stored, attempt: null });
    store.setLinxSuiteLaunch(draftTarget, null);
    close();
    onSelected?.();
  };

  const selectSeat = (seat: LinxSuiteWorkspaceSeat) => {
    if (!workspaceChoice || !suiteScope) return;
    const { workspace } = workspaceChoice;
    const store = useComposerDraftStore.getState();
    const prior = selectedSuite?.suiteId === workspace.suiteId ? selectedSuite : null;
    const target =
      workspaceChoice.kind === "existing"
        ? { kind: "existing" as const, suiteContextId: workspaceChoice.workspace.suiteContextId }
        : prior?.target.kind === "new" &&
            prior.target.revision === workspaceChoice.workspace.revision
          ? prior.target
          : {
              kind: "new" as const,
              revision: workspaceChoice.workspace.revision,
              requestId: randomUUID(),
            };
    const sameSelection =
      prior?.seat.memberKey === seat.memberKey &&
      (prior.target === target ||
        (prior.target.kind === "existing" &&
          target.kind === "existing" &&
          prior.target.suiteContextId === target.suiteContextId) ||
        (prior.target.kind === "new" &&
          target.kind === "new" &&
          prior.target.revision === target.revision &&
          prior.target.requestId === target.requestId));
    store.setLinxLaunch(draftTarget, null);
    store.setLinxSuiteLaunch(draftTarget, {
      environmentId,
      projectId: suiteScope.projectId,
      scope: suiteScope.scope,
      ...(suiteNextSession ? { sessionProtocol: 1 as const } : {}),
      suiteId: workspace.suiteId,
      name: workspace.name,
      seat,
      ...(workflowChoice === null ? {} : { workflowId: workflowChoice.workflowId }),
      target,
      attempt: sameSelection && prior !== null ? prior.attempt : null,
      ...(sameSelection && prior !== null
        ? {
            memberRequestId: prior.memberRequestId,
            memberThreadId: prior.memberThreadId,
            memberGeneration: prior.memberGeneration,
            stage: prior.stage,
          }
        : {}),
    });
    close();
    onSelected?.();
  };

  const clearSelection = () => {
    const store = useComposerDraftStore.getState();
    store.setLinxLaunch(draftTarget, null);
    store.setLinxSuiteLaunch(draftTarget, null);
  };

  const chooseWorkspace = (choice: SuiteWorkspaceChoice) => {
    setQuery("");
    setWorkspaceChoice(choice);
    setWorkflowChoice(null);
    setView("seats");
  };

  const stepBack = () => {
    setQuery("");
    if (view === "seats") {
      setWorkspaceChoice(null);
      setWorkflowChoice(null);
      setView("suites");
    } else {
      setView("root");
    }
  };

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const expertLabel = (expert: LinxExpertSummary) =>
    readIdentityTitle(expert.title, expert.expertId) ?? gt("Untitled Expert");
  const expertOptions = (experts.data ?? []).filter(
    (expert) => !normalizedQuery || expert.title.toLocaleLowerCase().includes(normalizedQuery),
  );
  const inherited =
    selectedSuite?.target.kind === "existing" ? selectedSuite.target.suiteContextId : null;
  const workspaces: SuiteWorkspaceChoice[] = inherited
    ? (workspaceCatalog.data?.contexts ?? [])
        .filter(
          (c) =>
            c.suiteContextId === inherited &&
            c.status === "open" &&
            c.suiteId === selectedSuite?.suiteId,
        )
        .map((workspace) => ({
          kind: "existing",
          workspace: {
            ...workspace,
            name:
              workspaceCatalog.data?.suites.find((s) => s.suiteId === workspace.suiteId)?.name ??
              selectedSuite?.name ??
              workspace.name,
          },
        }))
    : (workspaceCatalog.data?.suites ?? []).map((workspace) => ({ kind: "new", workspace }));
  const workspaceOptions = workspaces.filter(
    ({ workspace }) =>
      !normalizedQuery || workspace.name.toLocaleLowerCase().includes(normalizedQuery),
  );
  const showSearch =
    (view === "experts" && (experts.data?.length ?? 0) > 6) ||
    (view === "suites" && workspaces.length > 6);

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
        if (next) {
          setOpen(true);
        } else close();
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
            stepBack();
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
              disabledReason={
                suiteProjectId === undefined
                  ? (suiteUnavailableReason ??
                    gt("Suites require a project. Choose one to start a team."))
                  : !canPickSuiteSeat
                    ? gt("You do not have permission to open Suite members.")
                    : undefined
              }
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
                onClick={stepBack}
              >
                <ArrowLeftIcon className="size-3.5" />
              </button>
              <span className="text-xs font-medium text-foreground">
                {view === "experts"
                  ? gt("Experts")
                  : view === "seats"
                    ? workspaceChoice?.workspace.name
                    : gt("Suites")}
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
              ) : view === "seats" ? (
                <SuiteSeatChoices
                  workspace={workspaceChoice?.workspace ?? null}
                  selectedSuite={selectedSuite}
                  workflowChoice={workflowChoice}
                  onWorkflow={(workflowId, title) =>
                    setWorkflowChoice(workflowId === null ? null : { workflowId, title })
                  }
                  onSeat={selectSeat}
                />
              ) : workspaceCatalog.error ? (
                <RoleHint>{gt("Suites could not be loaded.")}</RoleHint>
              ) : workspaceCatalog.isPending ? (
                <RoleHint>{gt("Loading Suites…")}</RoleHint>
              ) : workspaceOptions.length === 0 ? (
                inherited ? (
                  <RoleHint>{gt("Could not open this Suite seat.")}</RoleHint>
                ) : normalizedQuery ? (
                  <RoleHint>{gt("No matching suites.")}</RoleHint>
                ) : (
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
                )
              ) : (
                workspaceOptions.map((choice) => (
                  <RoleRow
                    key={choice.workspace.suiteId}
                    selected={choice.workspace.suiteId === selectedSuite?.suiteId}
                    avatar={<UsersRoundIcon className="size-4 shrink-0" strokeWidth={1.75} />}
                    label={choice.workspace.name}
                    detail={
                      "workflows" in choice.workspace && choice.workspace.workflows.length > 0
                        ? gt("{count} members · {workflows} Workflows", {
                            count: choice.workspace.seats.length,
                            workflows: choice.workspace.workflows.length,
                          })
                        : gt("{count} members", { count: choice.workspace.seats.length })
                    }
                    onClick={() => chooseWorkspace(choice)}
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
  disabledReason,
  icon,
  label,
  onClick,
}: {
  readonly disabledReason?: string | undefined;
  readonly icon: ReactNode;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={Boolean(disabledReason)}
      aria-description={disabledReason}
      aria-label={label}
      onClick={onClick}
      className="disabled:opacity-60 disabled:cursor-not-allowed flex min-h-8 py-1.5 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent"
    >
      <span className="text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1">
        {label}
        {disabledReason && (
          <span className="block text-xs text-muted-foreground">{disabledReason}</span>
        )}
      </span>
      <ChevronRightIcon className="size-3.5 text-muted-foreground" />
    </button>
  );
}

function RoleRow({
  avatar,
  label,
  detail,
  selected,
  disabled = false,
  onClick,
}: {
  readonly avatar: ReactNode;
  readonly label: string;
  readonly detail?: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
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

function SuiteSeatChoices({
  workspace,
  selectedSuite,
  workflowChoice,
  onWorkflow,
  onSeat,
}: {
  readonly workspace:
    | LinxSuiteWorkspaceCatalog["suites"][number]
    | LinxSuiteWorkspaceCatalog["contexts"][number]
    | null;
  readonly selectedSuite: LinxSuiteDraftLaunch | null;
  readonly workflowChoice: { readonly workflowId: string; readonly title: string } | null;
  readonly onWorkflow: (workflowId: string | null, title: string) => void;
  readonly onSeat: (seat: LinxSuiteWorkspaceSeat) => void;
}) {
  const gt = useGT();
  if (workspace === null) return null;
  const coordinator = workspace.seats.find(({ roleType }) => roleType === "coordinator");
  const specialists = workspace.seats.filter(({ roleType }) => roleType === "specialist");
  // The catalog only carries Workflows for Suite definitions, not existing Contexts.
  const workflows = "workflows" in workspace ? workspace.workflows : [];
  const selectedWorkflowId = selectedSuite?.workflowId ?? workflowChoice?.workflowId ?? null;
  return (
    <>
      {workflows.length > 0 ? (
        <div className="pb-1">
          <RoleSectionLabel>{gt("Start Workflow")}</RoleSectionLabel>
          <RoleRow
            selected={selectedWorkflowId !== null}
            avatar={<WorkflowIcon className="size-4 shrink-0" strokeWidth={1.75} />}
            label={gt("Start Workflow")}
            detail={gt("New Context")}
            disabled={coordinator === undefined}
            onClick={() => onWorkflow(workflows[0]!.workflowId, workflows[0]!.title)}
          />
          {workflows.map((workflow) => (
            <RoleRow
              key={workflow.workflowId}
              selected={selectedWorkflowId === workflow.workflowId}
              avatar={<WorkflowIcon className="size-4 shrink-0" strokeWidth={1.75} />}
              label={workflow.title}
              detail={gt("Read-only runbook")}
              onClick={() => onWorkflow(workflow.workflowId, workflow.title)}
            />
          ))}
        </div>
      ) : null}
      <RoleSectionLabel>{gt("Chat with members")}</RoleSectionLabel>
      {coordinator !== undefined ? (
        <RoleRow
          selected={
            selectedWorkflowId === null && selectedSuite?.seat.memberKey === coordinator.memberKey
          }
          avatar={<BotIcon className="size-4 shrink-0" strokeWidth={1.75} />}
          label={coordinator.title}
          detail={gt("Coordinator · Specialist")}
          onClick={() => onSeat(coordinator)}
        />
      ) : null}
      {specialists.map((seat) => (
        <RoleRow
          key={seat.memberKey}
          selected={selectedWorkflowId === null && selectedSuite?.seat.memberKey === seat.memberKey}
          avatar={<BotIcon className="size-4 shrink-0" strokeWidth={1.75} />}
          label={seat.title}
          detail={gt("Specialist")}
          onClick={() => onSeat(seat)}
        />
      ))}
    </>
  );
}

function RoleSectionLabel({ children }: { readonly children: ReactNode }) {
  return (
    <p className="px-2 pb-1 pt-2 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
      {children}
    </p>
  );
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
