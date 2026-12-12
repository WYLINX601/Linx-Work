import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  ProviderInstanceId,
  type EnvironmentId,
  type LinxExpertSummary,
  type LinxSuiteSummary,
  type LinxSuiteWorkspaceCatalog,
  type ProjectId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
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
import { createContext, useContext, useRef, useState, type ReactNode, type RefObject } from "react";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import { useContextualThreadLocation } from "../../lib/contextualThreadLocation";
import { cn } from "../../lib/utils";
import { linxExperts, linxSuites } from "../../state/linx";
import { openSuiteContext, openSuiteMember, suiteWorkspaceCatalog } from "../../state/linxSuite";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { readIdentityTitle } from "../linx/linxIdentityName";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { composerFloatingLayerProps } from "./composerEventScope";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";

export interface RoleShortcut {
  readonly prompt: string;
  readonly before: string;
}

export const RoleShortcutContext = createContext<RefObject<RoleShortcut | null> | null>(null);

type RoleView = "root" | "experts" | "suites" | "teams" | "seats";
type SuiteWorkspaceChoice =
  | { readonly kind: "new"; readonly workspace: LinxSuiteWorkspaceCatalog["suites"][number] }
  | {
      readonly kind: "existing";
      readonly workspace: LinxSuiteWorkspaceCatalog["contexts"][number];
    };

function hasPendingDraftAttachments(key: string): boolean {
  return pendingDraftWork.has(key) || countPreparingComposerImages(key) > 0;
}

/**
 * The composer's single Expert/Suite entry point. Engine identifiers, revisions, and snapshot
 * hashes stay out of everything a person reads here.
 */
export function LinxRolePicker({
  environmentId,
  draftTarget,
  suiteProjectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly suiteProjectId?: ProjectId | undefined;
}) {
  const gt = useGT();
  const router = useRouter();
  const threadLocation = useContextualThreadLocation();
  const [open, setOpen] = useState(false);
  const shortcutRequest = useContext(RoleShortcutContext);
  const shortcut = useRef<RoleShortcut | null>(null);
  const [view, setView] = useState<RoleView>("root");
  const [query, setQuery] = useState("");
  const [workspaceChoice, setWorkspaceChoice] = useState<SuiteWorkspaceChoice | null>(null);
  const [seatOpening, setSeatOpening] = useState(false);
  const [seatOpenError, setSeatOpenError] = useState<string | null>(null);
  const opening = useRef(false);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOpenContext = useAtomValue(openSuiteContext.permissionAtom(environmentId));
  const canOpenMember = useAtomValue(openSuiteMember.permissionAtom(environmentId));
  const runOpenContext = useAtomCommand(openSuiteContext, { reportFailure: false });
  const runOpenMember = useAtomCommand(openSuiteMember, { reportFailure: false });
  const canPickSuiteSeat = suiteProjectId !== undefined && canOpenContext && canOpenMember;
  const workspaceCatalog = useEnvironmentQuery(
    canPickSuiteSeat && suiteProjectId !== undefined && (view === "teams" || view === "seats")
      ? suiteWorkspaceCatalog({ environmentId, input: { projectId: suiteProjectId } })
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
    setWorkspaceChoice(null);
    setSeatOpenError(null);
  };

  const withoutShortcut = (text: string) => {
    const request = shortcut.current;
    return request?.prompt === text ? request.before : text;
  };
  const consumeShortcut = () => {
    const store = useComposerDraftStore.getState();
    const text = store.getComposerDraft(draftTarget)?.prompt;
    if (text && shortcut.current?.prompt === text)
      store.setPrompt(draftTarget, withoutShortcut(text));
  };

  const selectExpert = (expert: LinxExpertSummary) => {
    // Reselecting the frozen identity keeps its launch attempt, so a lost response can be
    // retried under the same client request id.
    if (selectedExpert?.snapshotId === expert.snapshotId) {
      close();
      return;
    }
    consumeShortcut();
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
    consumeShortcut();
    store.setLinxSuiteLaunch(draftTarget, { environmentId, suite, attempt: null });
    store.setLinxLaunch(draftTarget, null);
    close();
  };

  const clearSelection = () => {
    const store = useComposerDraftStore.getState();
    store.setLinxLaunch(draftTarget, null);
    store.setLinxSuiteLaunch(draftTarget, null);
  };

  const chooseWorkspace = (choice: SuiteWorkspaceChoice) => {
    setWorkspaceChoice(choice);
    setSeatOpenError(null);
    setView("seats");
  };

  const openSeat = async (memberKey: string) => {
    if (opening.current || suiteProjectId === undefined || workspaceChoice === null) return;
    const store = useComposerDraftStore.getState();
    const source = store.getComposerDraft(draftTarget);
    const draftKey = composerTargetKey(draftTarget);
    if (hasPendingDraftAttachments(draftKey)) {
      setSeatOpenError(gt("Wait for attachments to finish preparing before opening a Suite seat."));
      return;
    }
    if (source && composerDraftHasUserContent({ ...source, prompt: "" })) {
      setSeatOpenError(gt("Remove attachments and linked context before opening a Suite seat."));
      return;
    }
    const explicitModel =
      source?.modelSelectionExplicit && source.activeProvider !== null
        ? source.modelSelectionByProvider[source.activeProvider]
        : undefined;
    const sourceThread = store.getDraftThread(draftTarget);
    const sourceProjectKey = sourceThread?.logicalProjectKey;
    const sourceHref = router.state.location.href;
    const openError = gt("Could not open this Suite seat.");
    opening.current = true;
    setSeatOpening(true);
    setSeatOpenError(null);
    try {
      let suiteContextId: string;
      if (workspaceChoice.kind === "existing") {
        suiteContextId = workspaceChoice.workspace.suiteContextId;
      } else {
        const { suiteId, revision } = workspaceChoice.workspace;
        // The same draft and Suite revision resume the same Context after a lost response.
        const clientRequestId = `composer:${JSON.stringify([
          draftKey,
          suiteProjectId,
          suiteId,
          revision,
        ])}`;
        const context = await runOpenContext({
          environmentId,
          input: {
            suiteId,
            revision,
            projectId: suiteProjectId,
            scope: { kind: "project" },
            clientRequestId,
          },
        });
        if (context._tag === "Failure") {
          setSeatOpenError(errorDisplayMessage(squashAtomCommandFailure(context), m) ?? openError);
          return;
        }
        suiteContextId = context.value.suiteContextId;
      }
      // This claims an empty seat. The unsent draft never enters the launch RPC.
      const member = await runOpenMember({
        environmentId,
        input: {
          suiteContextId,
          memberKey,
          ...(explicitModel === undefined ? {} : { modelSelection: explicitModel }),
        },
      });
      if (member._tag === "Failure") {
        setSeatOpenError(errorDisplayMessage(squashAtomCommandFailure(member), m) ?? openError);
        return;
      }
      if (member.value.memberKey !== memberKey) {
        setSeatOpenError(openError);
        return;
      }
      const currentDraftThread = useComposerDraftStore.getState().getDraftThread(draftTarget);
      if (
        router.state.location.href !== sourceHref ||
        (sourceThread !== null &&
          (currentDraftThread?.environmentId !== environmentId ||
            currentDraftThread.projectId !== suiteProjectId))
      ) {
        return;
      }
      const threadRef = scopeThreadRef(environmentId, member.value.threadId);
      const route = threadLocation({ kind: "server", threadRef }, sourceProjectKey);
      const targetPathname = router.buildLocation(route).pathname;
      await router.navigate(route);
      if (router.state.location.pathname !== targetPathname) {
        setSeatOpenError(openError);
        return;
      }
      const latestStore = useComposerDraftStore.getState();
      const latestSource = latestStore.getComposerDraft(draftTarget);
      const latestExplicitModel =
        latestSource?.modelSelectionExplicit && latestSource.activeProvider !== null
          ? latestSource.modelSelectionByProvider[latestSource.activeProvider]
          : undefined;
      // An existing seat can ignore the proposed model. Preserve the draft when
      // its selection was not applied or changed while the request was in flight.
      const keepSourceModel =
        latestExplicitModel !== undefined &&
        (member.value.reused ||
          explicitModel === undefined ||
          !modelSelectionsEqual(latestExplicitModel, explicitModel));
      if (
        !keepSourceModel &&
        !hasPendingDraftAttachments(draftKey) &&
        !hasPendingDraftAttachments(composerTargetKey(threadRef)) &&
        (!latestSource || !composerDraftHasUserContent({ ...latestSource, prompt: "" })) &&
        !composerDraftHasUserContent(latestStore.getComposerDraft(threadRef))
      ) {
        const transferred = withoutShortcut(latestSource?.prompt ?? "");
        if (transferred) latestStore.setPrompt(threadRef, transferred);
        latestStore.clearDraftThread(draftTarget);
      }
      close();
    } catch {
      setSeatOpenError(openError);
    } finally {
      opening.current = false;
      setSeatOpening(false);
    }
  };

  const stepBack = () => {
    setQuery("");
    setSeatOpenError(null);
    if (view === "seats") {
      setWorkspaceChoice(null);
      setView("teams");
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
  const suiteOptions = (suites.data ?? []).filter(
    (suite) =>
      !suite.archived &&
      (!normalizedQuery || suite.name.toLocaleLowerCase().includes(normalizedQuery)),
  );
  const workspaces: SuiteWorkspaceChoice[] = [
    ...(workspaceCatalog.data?.contexts ?? [])
      .filter((workspace) => workspace.status === "open" && workspace.seats.length > 0)
      .map((workspace) => ({ kind: "existing" as const, workspace })),
    ...(workspaceCatalog.data?.suites ?? []).map((workspace) => ({
      kind: "new" as const,
      workspace,
    })),
  ];
  const workspaceOptions = workspaces.filter(
    ({ workspace }) =>
      !normalizedQuery || workspace.name.toLocaleLowerCase().includes(normalizedQuery),
  );
  const showSearch =
    (view === "experts" && (experts.data?.length ?? 0) > 6) ||
    (view === "suites" && (suites.data?.length ?? 0) > 6) ||
    (view === "teams" && workspaces.length > 6);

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
        if (opening.current) return;
        if (next) {
          shortcut.current = shortcutRequest?.current ?? null;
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
          if (view === "root" || opening.current) return;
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
              onClick={() => {
                setView("suites");
                setQuery("");
              }}
            />
            {canPickSuiteSeat ? (
              <RoleEntry
                icon={<UsersRoundIcon className="size-4" strokeWidth={1.75} />}
                label={gt("Suite teams")}
                onClick={() => setView("teams")}
              />
            ) : null}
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
                disabled={seatOpening}
                onClick={stepBack}
              >
                <ArrowLeftIcon className="size-3.5" />
              </button>
              <span className="text-xs font-medium text-foreground">
                {view === "experts"
                  ? gt("Experts")
                  : view === "suites"
                    ? gt("Suites")
                    : view === "seats"
                      ? workspaceChoice?.workspace.name
                      : gt("Suite teams")}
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
                <>
                  {workspaceChoice?.workspace.seats.map((seat) => (
                    <RoleRow
                      key={seat.memberKey}
                      selected={false}
                      disabled={seatOpening}
                      avatar={<BotIcon className="size-4 shrink-0" strokeWidth={1.75} />}
                      label={seat.title}
                      detail={
                        seat.roleType === "coordinator" ? gt("Coordinator") : gt("Specialist")
                      }
                      onClick={() => void openSeat(seat.memberKey)}
                    />
                  ))}
                  {seatOpening ? (
                    <p className="px-2 py-2 text-xs text-muted-foreground" role="status">
                      {gt("Opening Suite seat…")}
                    </p>
                  ) : null}
                  {seatOpenError ? (
                    <p className="p-2 text-xs text-destructive" role="alert">
                      {seatOpenError}
                    </p>
                  ) : null}
                </>
              ) : view === "teams" ? (
                workspaceCatalog.error ? (
                  <RoleHint>{gt("Suites could not be loaded.")}</RoleHint>
                ) : workspaceCatalog.isPending ? (
                  <RoleHint>{gt("Loading Suites…")}</RoleHint>
                ) : workspaceOptions.length === 0 ? (
                  normalizedQuery.length > 0 ? (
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
                      key={
                        choice.kind === "new"
                          ? choice.workspace.suiteId
                          : choice.workspace.suiteContextId
                      }
                      selected={false}
                      avatar={<UsersRoundIcon className="size-4 shrink-0" strokeWidth={1.75} />}
                      label={choice.workspace.name}
                      detail={choice.kind === "new" ? gt("New workspace") : gt("Open workspace")}
                      onClick={() => chooseWorkspace(choice)}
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
