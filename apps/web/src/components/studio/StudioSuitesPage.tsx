import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type LinxExpertDefinitionSummary,
  type LinxIdentityIcon,
  type LinxSuiteDetail,
  type LinxSuiteMemberInput,
  type LinxSuiteSummary,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, SearchIcon, UsersRoundIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import {
  archiveSuite,
  linxExpertDefinitions,
  linxSuiteDetail,
  linxSuites,
  refreshLinxIdentityCaches,
  saveSuite,
} from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { LinxIdentityIconButton } from "../linx/LinxIdentityIconButton";
import { LinxIdentityIconDialog } from "../linx/LinxIdentityIconDialog";
import {
  StudioIndexItem,
  StudioMasterDetailLayout,
  StudioPermissionNotice,
  StudioSectionCard,
  StudioViewHeader,
} from "./StudioShellChrome";
import { StudioSuiteV2Page } from "./StudioSuiteV2Page";
import { useStudioValue } from "./StudioWorkspace";

export function StudioSuitesPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const suiteSession = resolveSuiteSessionCapabilities(capabilities);
  const [edition, setEdition] = useStudioValue<"v2" | "legacy">(environmentId, "suite:edition");
  if (
    !suiteSession.manage ||
    capabilities?.linxSuiteStudio !== true ||
    (!canManage && !capabilities.studioManagementV2)
  ) {
    return <StudioLegacySuitesPage key={environmentId} environmentId={environmentId} />;
  }

  const showV2 = edition !== "legacy";
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex gap-1 border-b border-border px-5 py-2">
        <Button
          variant={showV2 ? "secondary" : "ghost"}
          size="sm"
          aria-pressed={showV2}
          onClick={() => setEdition("v2")}
        >
          {gt("Team suites")}
        </Button>
        <Button
          variant={showV2 ? "ghost" : "secondary"}
          size="sm"
          aria-pressed={!showV2}
          onClick={() => setEdition("legacy")}
        >
          {gt("Legacy suites")}
        </Button>
      </div>
      {showV2 ? (
        <StudioSuiteV2Page
          key={environmentId}
          environmentId={environmentId}
          summaryOnly={!canManage}
          canWrite={
            canManage &&
            capabilities.studioManagementV2 === true &&
            capabilities.suiteManualsV2 === true
          }
        />
      ) : (
        <StudioLegacySuitesPage key={environmentId} environmentId={environmentId} />
      )}
    </div>
  );
}

function StudioLegacySuitesPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const mf = useMessages();
  // Legacy definitions remain available for inspection only.
  const canManage = false;
  const definitions = useEnvironmentQuery(linxExpertDefinitions({ environmentId, input: {} }));
  const suites = useEnvironmentQuery(linxSuites({ environmentId, input: {} }));

  const [searchQuery, setSearchQuery] = useState("");
  const [showArchived, setShowArchived] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [pendingArchive, setPendingArchive] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  const runArchive = useAtomCommand(archiveSuite, { reportFailure: false });
  const errorText = (result: AtomCommandResult<unknown, unknown> | null): string | null => {
    if (result?._tag !== "Failure") return null;
    return thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed."));
  };

  const experts = definitions.data ?? [];
  const rows = suites.data ?? [];
  const archivedCount = rows.filter((suite) => suite.archived).length;
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visibleSuites = rows.filter((suite) => {
    if (!showArchived && suite.archived && suite.suiteId !== selectedId) return false;
    if (!normalizedQuery) return true;
    return suite.name.toLocaleLowerCase().includes(normalizedQuery);
  });

  const effectiveSelectedId = creating
    ? null
    : (selectedId ?? visibleSuites[0]?.suiteId ?? rows[0]?.suiteId ?? null);

  const detail = useEnvironmentQuery(
    effectiveSelectedId !== null && !creating
      ? linxSuiteDetail({ environmentId, input: { suiteId: effectiveSelectedId } })
      : null,
  );

  const selectedSummary =
    effectiveSelectedId === null
      ? null
      : (rows.find((suite) => suite.suiteId === effectiveSelectedId) ?? null);

  const archiveSelected = async (suite: LinxSuiteSummary) => {
    if (!canManage || pendingArchive) return;
    setPendingArchive(true);
    setArchiveError(null);
    const result = await runArchive({
      environmentId,
      input: { suiteId: suite.suiteId, expectedRevision: suite.currentRevision },
    });
    setPendingArchive(false);
    const failure = errorText(result);
    if (failure !== null) {
      setArchiveError(failure);
      return;
    }
    refreshLinxIdentityCaches();
    suites.refresh();
    detail.refresh();
  };

  const showEditor = creating || effectiveSelectedId !== null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("Suites")}
        description={gt(
          "A Suite freezes a Lead and its members. Members are delegated work through T3's native tasks.",
        )}
        actions={
          <Button
            size="sm"
            disabled={!canManage || pendingArchive}
            onClick={() => {
              setCreating(true);
              setSelectedId(null);
              setArchiveError(null);
            }}
          >
            <PlusIcon className="size-3.5" />
            {gt("New suite")}
          </Button>
        }
      />
      <StudioMasterDetailLayout
        index={
          <>
            <div className="space-y-2 border-b border-border/60 p-3">
              <div className="flex h-8 items-center gap-2 rounded-md border border-border/70 bg-background px-2">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  aria-label={gt("Search suites")}
                  placeholder={gt("Search suites")}
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    aria-label={gt("Clear search")}
                    onClick={() => setSearchQuery("")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <XIcon className="size-3" />
                  </button>
                ) : null}
              </div>
              {archivedCount > 0 ? (
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                  <Checkbox
                    checked={showArchived}
                    onCheckedChange={(checked) => setShowArchived(checked === true)}
                  />
                  <span>{gt("Show archived ({count})", { count: archivedCount })}</span>
                </label>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {suites.isPending ? (
                <div className="flex items-center justify-center py-8">
                  <Spinner />
                </div>
              ) : null}
              <ul className="space-y-1">
                {creating ? (
                  <li className="list-none">
                    <StudioIndexItem selected draft onClick={() => setCreating(true)}>
                      <LinxIdentityAvatar
                        environmentId={environmentId}
                        icon={null}
                        name={gt("New suite")}
                        kind="suite"
                        className="size-6"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          {gt("New suite")}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {gt("Unsaved draft")}
                        </span>
                      </span>
                      <Badge size="sm" variant="secondary">
                        {gt("Draft")}
                      </Badge>
                    </StudioIndexItem>
                  </li>
                ) : null}
                {visibleSuites.map((suite) => (
                  <li key={suite.suiteId} className="list-none">
                    <StudioIndexItem
                      selected={!creating && effectiveSelectedId === suite.suiteId}
                      onClick={() => {
                        setCreating(false);
                        setSelectedId(suite.suiteId);
                        setArchiveError(null);
                      }}
                    >
                      <LinxIdentityAvatar
                        environmentId={environmentId}
                        icon={suite.icon ?? null}
                        name={suite.name}
                        entityId={suite.suiteId}
                        kind="suite"
                        className="size-6"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{suite.name}</span>
                        <span className="block truncate font-mono text-xs text-muted-foreground">
                          <T>
                            v<Var>{suite.currentRevision}</Var> · <Var>{suite.memberCount}</Var>{" "}
                            members
                          </T>
                        </span>
                      </span>
                      {suite.archived ? (
                        <Badge size="sm" variant="secondary">
                          {gt("Archived")}
                        </Badge>
                      ) : null}
                    </StudioIndexItem>
                  </li>
                ))}
              </ul>
              {!suites.isPending && !creating && visibleSuites.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  {normalizedQuery ? gt("No matching suites.") : gt("No suites yet.")}
                </p>
              ) : null}
            </div>
          </>
        }
        editor={
          !showEditor ? (
            <Empty className="flex-1">
              <EmptyMedia variant="icon">
                <UsersRoundIcon />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>{gt("No suites yet")}</EmptyTitle>
                <EmptyDescription>
                  {gt(
                    "Create a Suite to pair a Lead expert with delegated specialist members and execution policies.",
                  )}
                </EmptyDescription>
              </EmptyHeader>
              <Button
                size="sm"
                disabled={!canManage}
                onClick={() => {
                  setCreating(true);
                  setSelectedId(null);
                }}
              >
                <PlusIcon className="size-3.5" />
                {gt("New suite")}
              </Button>
            </Empty>
          ) : !creating && (detail.isPending || detail.data == null) ? (
            <div className="flex flex-1 items-center justify-center">
              <Spinner />
            </div>
          ) : (
            <StudioSuiteEditor
              key={
                creating
                  ? "new"
                  : `${detail.data?.suiteId}:${detail.data?.currentRevision}:${detail.data?.archived ? "archived" : "active"}`
              }
              environmentId={environmentId}
              experts={experts}
              canManage={canManage}
              initial={creating ? null : (detail.data ?? null)}
              pendingArchive={pendingArchive}
              archiveError={archiveError}
              onArchive={
                !creating && selectedSummary && !selectedSummary.archived
                  ? () => void archiveSelected(selectedSummary)
                  : undefined
              }
              onSaved={(savedSuiteId) => {
                setCreating(false);
                if (savedSuiteId) setSelectedId(savedSuiteId);
                suites.refresh();
                detail.refresh();
              }}
              onCancel={creating ? () => setCreating(false) : undefined}
            />
          )
        }
      />
    </div>
  );
}

function StudioSuiteEditor({
  environmentId,
  experts,
  canManage,
  initial,
  pendingArchive,
  archiveError,
  onArchive,
  onSaved,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly experts: ReadonlyArray<LinxExpertDefinitionSummary>;
  readonly canManage: boolean;
  readonly initial: LinxSuiteDetail | null;
  readonly pendingArchive: boolean;
  readonly archiveError: string | null;
  readonly onArchive?: (() => void) | undefined;
  readonly onSaved: (suiteId?: string) => void;
  readonly onCancel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const mf = useMessages();
  const [name, setName] = useState(initial?.name ?? "");
  const available = experts.filter((expert) => !expert.archived);
  const [leadExpertId, setLeadExpertId] = useState(initial?.leadExpertId ?? available[0]?.expertId);
  const [leadRevision, setLeadRevision] = useState(
    initial?.leadExpertRevision ?? available[0]?.currentRevision,
  );
  const [members, setMembers] = useState<ReadonlyArray<LinxSuiteMemberInput>>(
    () => initial?.members.map(({ snapshotId: _snapshotId, ...member }) => member) ?? [],
  );
  const [policy, setPolicy] = useState<
    Required<Pick<LinxSuiteDetail["policy"], "sandbox" | "workspaceIsolation" | "approval">>
  >(() => {
    const stored = initial?.policy;
    return stored?.sandbox === "workspace-write"
      ? {
          sandbox: "workspace-write",
          workspaceIsolation: "worktree",
          approval: stored.approval ?? "never",
        }
      : {
          sandbox: "read-only",
          workspaceIsolation: stored?.workspaceIsolation ?? "shared",
          approval: "never",
        };
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [icon, setIcon] = useState<LinxIdentityIcon | null>(initial?.icon ?? null);
  const [iconDialogOpen, setIconDialogOpen] = useState(false);
  const runSave = useAtomCommand(saveSuite, { reportFailure: false });

  const archived = initial?.archived ?? false;
  const readOnly = !canManage || archived || pending || pendingArchive;
  const memberOptions = experts.filter(
    (expert) =>
      expert.expertId !== leadExpertId &&
      (!expert.archived || members.some((member) => member.expertId === expert.expertId)),
  );
  const lead = experts.find((expert) => expert.expertId === leadExpertId);
  const workspaceWrite = policy.sandbox === "workspace-write";
  const sandboxLabel = gt("Sandbox");
  const isolationLabel = gt("Workspace isolation");
  const approvalLabel = gt("Approval");
  const readOnlyLabel = gt("Read-only");
  const workspaceWriteLabel = gt("Workspace write");
  const sharedLabel = gt("Shared");
  const worktreeLabel = gt("Worktree");
  const neverLabel = gt("Never");
  const onRequestLabel = gt("On request");

  const toggleMember = (expert: LinxExpertDefinitionSummary, checked: boolean) => {
    setMembers((current) => {
      const remaining = current.filter((member) => member.expertId !== expert.expertId);
      return checked
        ? [
            ...remaining,
            {
              memberKey: expert.expertId,
              expertId: expert.expertId,
              revision: expert.currentRevision,
              title: expert.title,
            },
          ]
        : remaining;
    });
  };

  const save = async () => {
    if (readOnly) return;
    if (name.trim().length === 0 || leadExpertId === undefined || leadRevision === undefined) {
      setError(mf(m("Choose a name and a Lead expert.")));
      return;
    }
    if (members.length === 0) {
      setError(mf(m("Choose at least one member.")));
      return;
    }
    setPending(true);
    setError(null);
    const result = await runSave({
      environmentId,
      input: {
        ...(initial === null
          ? {}
          : { suiteId: initial.suiteId, expectedRevision: initial.currentRevision }),
        name: name.trim(),
        leadExpertId,
        leadExpertRevision: leadRevision,
        members,
        policy: { maxActiveDelegations: initial?.policy.maxActiveDelegations ?? 4, ...policy },
        icon,
      },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(thrownErrorMessage(result.cause, mf) ?? mf(m("The suite could not be saved.")));
      return;
    }
    refreshLinxIdentityCaches();
    onSaved(result.value.suiteId);
  };

  const combinedError = error ?? archiveError;

  return (
    <>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto w-full max-w-3xl space-y-5">
          {!canManage ? <StudioPermissionNotice /> : null}
          <StudioSectionCard
            title={initial === null ? gt("New suite") : initial.name}
            description={
              archived
                ? gt("This suite is archived. Existing chats keep their snapshot.")
                : gt("Saving appends a new immutable Suite revision.")
            }
            headerRight={
              initial ? (
                <Badge size="sm" variant={archived ? "secondary" : "outline"}>
                  <T>
                    v<Var>{initial.currentRevision}</Var>
                  </T>
                </Badge>
              ) : null
            }
          >
            <div className="flex items-start gap-3">
              <LinxIdentityIconButton
                environmentId={environmentId}
                icon={icon}
                name={name}
                entityId={initial?.suiteId}
                kind="suite"
                disabled={readOnly}
                onClick={() => setIconDialogOpen(true)}
              />
              <label className="block min-w-0 flex-1 space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">{gt("Name")}</span>
                <Input
                  value={name}
                  disabled={readOnly}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
            </div>
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">{gt("Lead expert")}</span>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  disabled={readOnly}
                  value={leadExpertId ?? null}
                  onValueChange={(value) => {
                    if (value === leadExpertId) return;
                    const next = available.find((expert) => expert.expertId === value);
                    if (!next) return;
                    setLeadExpertId(next.expertId);
                    setLeadRevision(next.currentRevision);
                    setMembers((current) => current.filter((member) => member.expertId !== value));
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt("Lead expert")}>
                    <SelectValue>
                      {leadExpertId !== undefined && leadRevision !== undefined
                        ? gt("{expert} · v{revision}", {
                            expert: lead?.title ?? leadExpertId,
                            revision: leadRevision,
                          })
                        : gt("Choose a Lead")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start">
                    {available.map((expert) => (
                      <SelectItem key={expert.expertId} value={expert.expertId}>
                        {expert.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {lead && !lead.archived && lead.currentRevision !== leadRevision ? (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={readOnly}
                    aria-label={gt("Use version {revision} of {expert}", {
                      revision: lead.currentRevision,
                      expert: lead.title,
                    })}
                    onClick={() => setLeadRevision(lead.currentRevision)}
                  >
                    {gt("Use v{revision}", { revision: lead.currentRevision })}
                  </Button>
                ) : null}
              </div>
            </div>
          </StudioSectionCard>

          <StudioSectionCard
            title={gt("Members")}
            description={gt("Select the specialist experts the Lead can delegate tasks to.")}
          >
            {memberOptions.length === 0 ? (
              <p className="text-sm text-muted-foreground">{gt("No other experts available.")}</p>
            ) : (
              <ul className="space-y-2">
                {memberOptions.map((expert) => {
                  const selected = members.filter((member) => member.expertId === expert.expertId);
                  const revisions =
                    selected.length > 0
                      ? new Set(selected.map((member) => member.revision))
                      : [expert.currentRevision];
                  const canUpdate =
                    !expert.archived &&
                    selected.some((member) => member.revision !== expert.currentRevision);
                  return (
                    <li key={expert.expertId} className="flex items-center gap-2.5 text-sm">
                      <Checkbox
                        aria-label={expert.title}
                        checked={selected.length > 0}
                        disabled={readOnly}
                        onCheckedChange={(checked) => toggleMember(expert, checked === true)}
                      />
                      <LinxIdentityAvatar
                        environmentId={environmentId}
                        icon={expert.icon ?? null}
                        name={expert.title}
                        entityId={expert.expertId}
                        kind="expert"
                        size="sm"
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">{expert.title}</span>
                      {Array.from(revisions, (revision) => (
                        <span key={revision} className="font-mono text-xs text-muted-foreground">
                          <T>
                            v<Var>{revision}</Var>
                          </T>
                        </span>
                      ))}
                      {canUpdate ? (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={readOnly}
                          aria-label={gt("Use version {revision} of {expert}", {
                            revision: expert.currentRevision,
                            expert: expert.title,
                          })}
                          onClick={() =>
                            setMembers((current) =>
                              current.map((member) =>
                                member.expertId === expert.expertId
                                  ? { ...member, revision: expert.currentRevision }
                                  : member,
                              ),
                            )
                          }
                        >
                          {gt("Use v{revision}", { revision: expert.currentRevision })}
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </StudioSectionCard>

          <StudioSectionCard
            title={gt("Member execution policy")}
            description={
              workspaceWrite
                ? gt("Workspace write requires a worktree. Approvals cannot expand sandbox access.")
                : gt("Read-only members cannot request approvals.")
            }
          >
            <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-3">
              <div className="space-y-1.5">
                <span className="block text-xs text-muted-foreground">{sandboxLabel}</span>
                <Select
                  disabled={readOnly}
                  value={policy.sandbox}
                  onValueChange={(value) => {
                    if (value === "workspace-write") {
                      setPolicy((current) => ({
                        ...current,
                        sandbox: value,
                        workspaceIsolation: "worktree",
                      }));
                    } else if (value === "read-only") {
                      setPolicy((current) => ({ ...current, sandbox: value, approval: "never" }));
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={sandboxLabel} className="w-full">
                    <SelectValue>
                      {workspaceWrite ? workspaceWriteLabel : readOnlyLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="read-only">{readOnlyLabel}</SelectItem>
                    <SelectItem value="workspace-write">{workspaceWriteLabel}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs text-muted-foreground">{isolationLabel}</span>
                <Select
                  disabled={readOnly || workspaceWrite}
                  value={policy.workspaceIsolation}
                  onValueChange={(value) => {
                    if (value === "shared" || value === "worktree") {
                      setPolicy((current) =>
                        current.sandbox === "read-only"
                          ? { ...current, workspaceIsolation: value }
                          : current,
                      );
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={isolationLabel} className="w-full">
                    <SelectValue>
                      {policy.workspaceIsolation === "shared" ? sharedLabel : worktreeLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="shared">{sharedLabel}</SelectItem>
                    <SelectItem value="worktree">{worktreeLabel}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs text-muted-foreground">{approvalLabel}</span>
                <Select
                  disabled={readOnly || !workspaceWrite}
                  value={policy.approval}
                  onValueChange={(value) => {
                    if (value === "never" || value === "on-request") {
                      setPolicy((current) =>
                        current.sandbox === "workspace-write"
                          ? { ...current, approval: value }
                          : current,
                      );
                    }
                  }}
                >
                  <SelectTrigger size="sm" aria-label={approvalLabel} className="w-full">
                    <SelectValue>
                      {policy.approval === "never" ? neverLabel : onRequestLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="never">{neverLabel}</SelectItem>
                    <SelectItem value="on-request">{onRequestLabel}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>
          </StudioSectionCard>
        </div>
      </div>

      <div
        data-studio-actions=""
        className="shrink-0 border-t border-border/60 bg-background/95 px-6 py-3 backdrop-blur-sm"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {onArchive ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={!canManage || pending || pendingArchive}
                onClick={onArchive}
              >
                {gt("Archive suite")}
              </Button>
            ) : null}
            {combinedError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {combinedError}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {pending || pendingArchive ? <Spinner /> : null}
            {onCancel ? (
              <Button size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
                {gt("Cancel")}
              </Button>
            ) : null}
            <Button size="sm" disabled={readOnly} onClick={() => void save()}>
              {initial === null ? gt("Create suite") : gt("Save revision")}
            </Button>
          </div>
        </div>
      </div>
      <LinxIdentityIconDialog
        environmentId={environmentId}
        kind="suite"
        name={name.trim() || gt("Suite")}
        entityId={initial?.suiteId}
        current={icon}
        open={iconDialogOpen}
        onOpenChange={setIconDialogOpen}
        onSelect={setIcon}
      />
    </>
  );
}
