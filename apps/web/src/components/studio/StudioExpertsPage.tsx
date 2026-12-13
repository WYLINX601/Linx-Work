import {
  AuthProvidersManageScope,
  LinxExpertSkillFailure,
  type EnvironmentId,
  type LinxExpertConfiguration,
  type LinxExpertSkillPreview,
  type LinxExpertPreferredModel,
  type LinxPublishExpertV2Input,
  type LinxIdentityIcon,
  type LinxMcpConnectionSummary,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { BotIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { StudioExpertModel } from "./StudioExpertModel";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import {
  archiveExpert,
  linxExpertDefinition,
  linxExpertDefinitions,
  linxMcpConnection,
  linxMcpConnections,
  linxSkillPackages,
  refreshLinxIdentityCaches,
  saveExpert,
} from "../../state/linx";
import {
  archiveExpertV2,
  expertV2Definition,
  previewExpertClosure,
  publishExpertV2,
  updateExpertMetadata,
} from "../../state/linxExpertV2";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { LinxIdentityIconButton } from "../linx/LinxIdentityIconButton";
import { LinxIdentityIconDialog } from "../linx/LinxIdentityIconDialog";
import { ExpertClosurePreviewModal } from "./ExpertClosurePreviewModal";
import {
  StudioIndexItem,
  StudioMasterDetailLayout,
  StudioPermissionNotice,
  StudioSectionCard,
  StudioViewHeader,
} from "./StudioShellChrome";

interface SkillChoice {
  readonly packageId: string;
  readonly revision: number;
  readonly contentHash: string;
}

interface GrantChoice {
  readonly connectionId: string;
  readonly revision: number;
  readonly tools: ReadonlyArray<string>;
}

interface ExpertEditorForm {
  readonly title: string;
  readonly persona: string;
  readonly description: string;
  readonly instructions: string;
  readonly roleType: LinxExpertConfiguration["roleType"];
  readonly preferredModel: LinxExpertPreferredModel | null;
  readonly skills: ReadonlyArray<SkillChoice>;
  readonly nativeTools: LinxExpertConfiguration["nativeTools"];
  readonly grants: ReadonlyArray<GrantChoice>;
  readonly icon: LinxIdentityIcon | null;
}

const EMPTY_FORM: ExpertEditorForm = {
  title: "",
  persona: "",
  description: "",
  instructions: "",
  roleType: "specialist",
  preferredModel: null,
  skills: [],
  nativeTools: [],
  grants: [],
  icon: null,
};

interface ExpertPublication {
  readonly selectionKey: string;
  readonly input: Omit<LinxPublishExpertV2Input, "approvedAssemblyHash">;
  readonly preview: LinxExpertSkillPreview | null;
  readonly error: string | null;
  readonly resolution: LinxExpertSkillFailure["resolution"];
}

const isExpertSkillFailure = Schema.is(LinxExpertSkillFailure);

function getExpertSkillFailure(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure") return undefined;
  const failure = Option.getOrUndefined(Cause.findErrorOption(result.cause));
  return isExpertSkillFailure(failure) ? failure : undefined;
}

export function StudioExpertsPage({
  environmentId,
  environmentSearch,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentSearch?: string | undefined;
}) {
  const gt = useGT();
  const mf = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const v2Enabled =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .linxStudioV2 === true;
  const definitions = useEnvironmentQuery(linxExpertDefinitions({ environmentId, input: {} }));
  const skills = useEnvironmentQuery(linxSkillPackages({ environmentId, input: {} }));
  const connections = useEnvironmentQuery(linxMcpConnections({ environmentId, input: {} }));

  const [searchQuery, setSearchQuery] = useState("");
  const [showArchived, setShowArchived] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [edit, setEdit] = useState<{
    readonly key: string;
    readonly form: ExpertEditorForm;
  } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [iconDialogOpen, setIconDialogOpen] = useState(false);
  const [upgradeKey, setUpgradeKey] = useState<string | null>(null);
  const [publication, setPublication] = useState<ExpertPublication | null>(null);
  const previewTrigger = useRef<HTMLButtonElement>(null);

  const runSave = useAtomCommand(saveExpert, { reportFailure: false });
  const runArchive = useAtomCommand(archiveExpert, { reportFailure: false });
  const runArchiveV2 = useAtomCommand(archiveExpertV2, { reportFailure: false });
  const runPreview = useAtomCommand(previewExpertClosure, { reportFailure: false });
  const runPublish = useAtomCommand(publishExpertV2, { reportFailure: false });
  const runUpdateMetadata = useAtomCommand(updateExpertMetadata, { reportFailure: false });

  const errorText = (result: AtomCommandResult<unknown, unknown> | null): string | null => {
    if (result?._tag !== "Failure") return null;
    return thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed."));
  };

  const experts = definitions.data ?? [];
  const packages = skills.data ?? [];
  const mcpConnections = connections.data ?? [];
  const archivedCount = experts.filter((expert) => expert.archived).length;
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visibleExperts = experts.filter((expert) => {
    if (!showArchived && expert.archived && expert.expertId !== selectedId) return false;
    if (!normalizedQuery) return true;
    return expert.title.toLocaleLowerCase().includes(normalizedQuery);
  });

  const effectiveSelectedId = creating
    ? null
    : (selectedId ?? visibleExperts[0]?.expertId ?? experts[0]?.expertId ?? null);

  const detail = useEnvironmentQuery(
    effectiveSelectedId !== null && !creating
      ? linxExpertDefinition({ environmentId, input: { expertId: effectiveSelectedId } })
      : null,
  );

  const v2Detail = useEnvironmentQuery(
    v2Enabled && effectiveSelectedId !== null
      ? expertV2Definition({ environmentId, input: { expertId: effectiveSelectedId } })
      : null,
  );
  const loaded = creating ? null : detail.data;
  const loadedV2 = v2Detail.data;
  const archived = loaded?.archived ?? false;
  const selectionKey = creating
    ? "new"
    : loaded === null || loaded === undefined
      ? "empty"
      : `${loaded.expertId}:${loaded.currentRevision}`;
  const wantsUpgrade = upgradeKey === selectionKey;
  const v2Mode = v2Enabled && (creating || loadedV2 !== null || wantsUpgrade);
  const revisionReady =
    creating ||
    (loaded !== null &&
      (!v2Enabled ||
        (v2Detail.isSuccess &&
          (loadedV2 === null || loadedV2.currentRevision === loaded.currentRevision))));
  const canEdit = canManage && !archived && pending === null && revisionReady;
  const canUpgrade = v2Enabled && loaded !== null && loadedV2 === null && v2Detail.isSuccess;
  const upgradeBlocked = canUpgrade && loaded.references.length > 0;
  const selectedPublication = publication?.selectionKey === selectionKey ? publication : null;
  const editorKey = loadedV2 === null ? selectionKey : `${selectionKey}:v2`;

  const form: ExpertEditorForm =
    edit?.key === editorKey
      ? edit.form
      : creating || loaded === null || loaded === undefined
        ? EMPTY_FORM
        : {
            title: loadedV2?.configuration.title ?? loaded.title,
            persona: loadedV2?.configuration.persona ?? loaded.persona,
            description: loadedV2?.configuration.description ?? "",
            instructions: loadedV2?.configuration.instructions ?? "",
            roleType: loadedV2?.configuration.roleType ?? "specialist",
            preferredModel: loadedV2?.preferredModel ?? null,
            skills:
              loadedV2?.configuration.skillRoots ??
              (v2Mode ? (loaded.skillRoots ?? loaded.skillSelection) : loaded.skillSelection),
            nativeTools:
              loadedV2?.configuration.nativeTools.filter((tool) => tool !== "skill-script") ?? [],
            grants: loadedV2?.configuration.mcpGrants ?? loaded.mcpGrants,
            icon: loadedV2?.icon ?? loaded.icon ?? null,
          };

  const updateForm = (update: (current: ExpertEditorForm) => ExpertEditorForm) => {
    setEdit({ key: editorKey, form: update(form) });
  };

  const startNew = () => {
    if (pending !== null) return;
    setCreating(true);
    setUpgradeKey(null);
    setPublication(null);
    setSelectedId(null);
    setEdit(null);
    setError(null);
  };

  const selectExpert = (expertId: string) => {
    if (pending !== null) return;
    setCreating(false);
    setUpgradeKey(null);
    setPublication(null);
    setSelectedId(expertId);
    setEdit(null);
    setError(null);
  };

  const toggleSkill = (packageId: string, checked: boolean) => {
    updateForm((current) => {
      if (!checked) {
        return {
          ...current,
          skills: current.skills.filter((skill) => skill.packageId !== packageId),
        };
      }
      const installed = packages.find((entry) => entry.packageId === packageId);
      if (installed === undefined) return current;
      return {
        ...current,
        skills: [
          ...current.skills.filter((skill) => skill.packageId !== packageId),
          {
            packageId: installed.packageId,
            revision: installed.currentRevision,
            contentHash: installed.contentHash,
          },
        ],
      };
    });
  };

  const save = async () => {
    if (!canEdit) return;
    if (form.title.trim().length === 0) {
      setError(mf(m("Give the expert a title.")));
      return;
    }
    if (form.grants.some((grant) => grant.tools.length === 0)) {
      setError(mf(m("Select at least one MCP tool for every granted connection.")));
      return;
    }
    if (v2Mode) {
      if (upgradeBlocked) {
        setError(gt("Migrate this expert’s legacy references before upgrading."));
        return;
      }
      if (form.persona.trim() === "") {
        setError(gt("Enter a persona for the expert."));
        return;
      }
      const configuration: LinxExpertConfiguration = {
        ...(loadedV2?.configuration ?? {
          roleSource: null,
          references: [],
        }),
        nativeTools: form.nativeTools,
        title: form.title.trim(),
        persona: form.persona,
        description: form.description,
        instructions: form.instructions,
        roleType: form.roleType,
        skillRoots: form.skills,
        mcpGrants: form.grants,
      };
      if (loadedV2 !== null) {
        const configurationUnchanged =
          JSON.stringify(configuration) === JSON.stringify(loadedV2.configuration);
        const iconUnchanged = JSON.stringify(form.icon) === JSON.stringify(loadedV2.icon);
        const preferredModelChanged =
          form.preferredModel?.instanceId !== loadedV2.preferredModel?.instanceId ||
          form.preferredModel?.model !== loadedV2.preferredModel?.model;
        if (configurationUnchanged && iconUnchanged && preferredModelChanged) {
          setError(null);
          setPending("metadata");
          const metadata = await runUpdateMetadata({
            environmentId,
            input: {
              expertId: loadedV2.expertId,
              expectedMetadataRevision: loadedV2.metadataRevision,
              clientRequestId: randomUUID(),
              preferredModel: form.preferredModel,
            },
          });
          setPending(null);
          const failure = errorText(metadata);
          if (failure !== null) {
            setError(failure);
            v2Detail.refresh();
            return;
          }
          setEdit(null);
          refreshLinxIdentityCaches();
          definitions.refresh();
          detail.refresh();
          v2Detail.refresh();
          return;
        }
      }
      const input = {
        ...(loaded === null
          ? {}
          : { expertId: loaded.expertId, expectedRevision: loaded.currentRevision }),
        configuration,
        preferredModel: form.preferredModel,
        icon: form.icon,
        clientRequestId: randomUUID(),
      };
      const review: ExpertPublication = {
        selectionKey,
        input,
        preview: null,
        error: null,
        resolution: undefined,
      };
      setError(null);
      setPublication(review);
      setPending("preview");
      const result = await runPreview({
        environmentId,
        input: {
          ...(input.expertId === undefined ? {} : { expertId: input.expertId }),
          skillRoots: configuration.skillRoots,
        },
      });
      setPending(null);
      const failure = getExpertSkillFailure(result);
      const preview = result._tag === "Success" ? result.value : null;
      setPublication({
        ...review,
        preview,
        error:
          preview !== null && preview.baseRevision !== (input.expectedRevision ?? null)
            ? gt("The expert changed. Close the preview and reload the current revision.")
            : errorText(result),
        resolution: failure?.resolution,
      });
      return;
    }

    setPending("save");
    setError(null);
    const content = {
      title: form.title.trim(),
      persona: form.persona,
      references: loaded?.references ?? [],
      skillSelection: form.skills,
      mcpGrants: form.grants,
      icon: form.icon,
    };
    const result = await runSave({
      environmentId,
      input:
        loaded === null || loaded === undefined
          ? content
          : {
              ...content,
              expertId: loaded.expertId,
              expectedRevision: loaded.currentRevision,
            },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setCreating(false);
    setEdit(null);
    if (result._tag === "Success") {
      setSelectedId(result.value.expertId);
    }
    refreshLinxIdentityCaches();
    definitions.refresh();
    detail.refresh();
  };

  const confirmPublication = async () => {
    const review = selectedPublication;
    if (
      !v2Mode ||
      !canEdit ||
      review === null ||
      review.preview === null ||
      review.preview.baseRevision !== (review.input.expectedRevision ?? null)
    )
      return;
    setPending("publish");
    const result = await runPublish({
      environmentId,
      input: { ...review.input, approvedAssemblyHash: review.preview.assembly.assemblyHash },
    });
    setPending(null);
    if (result._tag === "Success") {
      setPublication(null);
      setCreating(false);
      setEdit(null);
      setSelectedId(result.value.expertId);
      setUpgradeKey(null);
      refreshLinxIdentityCaches();
      definitions.refresh();
      detail.refresh();
      v2Detail.refresh();
      return;
    }
    const failure = getExpertSkillFailure(result);
    const stalePreview = failure?.preview;
    const revisionChanged =
      stalePreview !== undefined
        ? stalePreview.baseRevision !== (review.input.expectedRevision ?? null)
        : failure?.code === "revision_conflict";
    setPublication({
      ...review,
      ...(stalePreview === undefined
        ? {}
        : { input: { ...review.input, clientRequestId: randomUUID() }, preview: stalePreview }),
      error: revisionChanged
        ? gt("The expert changed. Close the preview and reload the current revision.")
        : stalePreview === undefined
          ? errorText(result)
          : gt("The skill assembly changed. Review the updated closure before publishing."),
      resolution: failure?.resolution,
      ...(failure?.resolution === undefined && !revisionChanged ? {} : { preview: null }),
    });
    if (revisionChanged) {
      detail.refresh();
      v2Detail.refresh();
    }
  };

  const archive = async () => {
    if (!canEdit || loaded === null) return;
    setPending("archive");
    setError(null);
    const archiveDefinition = loadedV2 === null ? runArchive : runArchiveV2;
    const result = await archiveDefinition({
      environmentId,
      input: { expertId: loaded.expertId, expectedRevision: loaded.currentRevision },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refreshLinxIdentityCaches();
    definitions.refresh();
    detail.refresh();
    v2Detail.refresh();
  };

  const skillNames = new Map(packages.map(({ packageId, name }) => [packageId, name]));
  const studioSearch = environmentSearch ? { environment: environmentSearch } : {};
  const showEditor = creating || effectiveSelectedId !== null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("Experts")}
        description={gt(
          "Experts freeze a persona and skill set into an immutable snapshot. Chats keep the snapshot they started with.",
        )}
        actions={
          <Button size="sm" disabled={!canManage || pending !== null} onClick={startNew}>
            <PlusIcon className="size-3.5" />
            {gt("New expert")}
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
                  aria-label={gt("Search experts")}
                  placeholder={gt("Search experts")}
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
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      checked={showArchived}
                      onCheckedChange={(checked) => setShowArchived(checked === true)}
                    />
                    <span>{gt("Show archived ({count})", { count: archivedCount })}</span>
                  </label>
                </div>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {definitions.isPending ? (
                <div className="flex items-center justify-center py-8">
                  <Spinner />
                </div>
              ) : null}
              <ul className="space-y-1">
                {creating ? (
                  <li className="list-none">
                    <StudioIndexItem selected draft onClick={startNew}>
                      <LinxIdentityAvatar
                        environmentId={environmentId}
                        icon={form.icon}
                        name={form.title}
                        entityId={loaded?.expertId}
                        kind="expert"
                        className="size-6"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">
                          {form.title.trim() || gt("Untitled expert")}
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
                {visibleExperts.map((expert) => (
                  <li key={expert.expertId} className="list-none">
                    <StudioIndexItem
                      selected={!creating && effectiveSelectedId === expert.expertId}
                      onClick={() => selectExpert(expert.expertId)}
                    >
                      <LinxIdentityAvatar
                        environmentId={environmentId}
                        icon={expert.icon ?? null}
                        name={expert.title}
                        entityId={expert.expertId}
                        kind="expert"
                        className="size-6"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{expert.title}</span>
                        <span className="block truncate font-mono text-xs text-muted-foreground">
                          <T>
                            v<Var>{expert.currentRevision}</Var> ·{" "}
                            <Var>{expert.contentHash.slice(0, 8)}</Var>
                          </T>
                        </span>
                      </span>
                      {expert.archived ? (
                        <Badge size="sm" variant="secondary">
                          {gt("Archived")}
                        </Badge>
                      ) : null}
                    </StudioIndexItem>
                  </li>
                ))}
              </ul>
              {!definitions.isPending && !creating && visibleExperts.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  {normalizedQuery
                    ? gt("No matching experts.")
                    : gt("No experts yet. Create one to use it from the composer.")}
                </p>
              ) : null}
            </div>
          </>
        }
        editor={
          !showEditor ? (
            <Empty className="flex-1">
              <EmptyMedia variant="icon">
                <BotIcon />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>{gt("No experts yet")}</EmptyTitle>
                <EmptyDescription>
                  {gt("Create an expert to freeze a persona, skill set, and MCP tool grants.")}
                </EmptyDescription>
              </EmptyHeader>
              <Button size="sm" disabled={!canManage} onClick={startNew}>
                <PlusIcon className="size-3.5" />
                {gt("New expert")}
              </Button>
            </Empty>
          ) : !creating && !revisionReady && (detail.isPending || v2Detail.isPending) ? (
            <div className="flex flex-1 items-center justify-center">
              <Spinner />
            </div>
          ) : (
            <>
              <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <div className="mx-auto w-full max-w-3xl space-y-5">
                  {!canManage ? <StudioPermissionNotice /> : null}
                  {!creating && !revisionReady ? (
                    <div
                      role="status"
                      className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
                    >
                      {detail.error ??
                        v2Detail.error ??
                        gt("The current expert revision is unavailable.")}
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          detail.refresh();
                          v2Detail.refresh();
                        }}
                      >
                        {gt("Reload")}
                      </Button>
                    </div>
                  ) : null}
                  {upgradeBlocked ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      {gt("Migrate this expert’s legacy references before upgrading.")}
                    </p>
                  ) : null}
                  <StudioSectionCard
                    title={creating ? gt("New expert") : (loaded?.title ?? gt("Expert editor"))}
                    description={
                      archived
                        ? gt("This expert is archived. Existing chats keep their snapshot.")
                        : gt("Saving appends a new immutable revision; saved chats do not move.")
                    }
                    headerRight={
                      loaded ? (
                        <Badge size="sm" variant={archived ? "secondary" : "outline"}>
                          <T>
                            v<Var>{loaded.currentRevision}</Var>
                          </T>
                        </Badge>
                      ) : null
                    }
                  >
                    <div className="flex items-start gap-3">
                      <LinxIdentityIconButton
                        environmentId={environmentId}
                        icon={form.icon}
                        name={form.title}
                        entityId={loaded?.expertId}
                        kind="expert"
                        disabled={!canEdit}
                        onClick={() => setIconDialogOpen(true)}
                      />
                      <label className="block min-w-0 flex-1 space-y-1.5">
                        <span className="text-xs font-medium text-muted-foreground">
                          {gt("Title")}
                        </span>
                        <Input
                          value={form.title}
                          disabled={!canEdit}
                          onChange={(event) =>
                            updateForm((current) => ({ ...current, title: event.target.value }))
                          }
                        />
                      </label>
                    </div>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-muted-foreground">
                        {gt("Persona")}
                      </span>
                      <Textarea
                        rows={8}
                        value={form.persona}
                        disabled={!canEdit}
                        onChange={(event) =>
                          updateForm((current) => ({ ...current, persona: event.target.value }))
                        }
                      />
                    </label>
                    {v2Mode ? (
                      <>
                        <label className="block space-y-1.5">
                          <span className="text-xs font-medium text-muted-foreground">
                            {gt("Description")}
                          </span>
                          <Input
                            value={form.description}
                            disabled={!canEdit}
                            onChange={(event) =>
                              updateForm((current) => ({
                                ...current,
                                description: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <div className="space-y-1.5">
                          <span className="text-xs font-medium text-muted-foreground">
                            {gt("Role")}
                          </span>
                          <Select
                            value={form.roleType}
                            disabled={!canEdit}
                            onValueChange={(roleType) => {
                              if (roleType === "specialist" || roleType === "coordinator")
                                updateForm((current) => ({ ...current, roleType }));
                            }}
                          >
                            <SelectTrigger aria-label={gt("Expert role")}>
                              <SelectValue>
                                {form.roleType === "specialist"
                                  ? gt("Specialist")
                                  : gt("Coordinator")}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="specialist">{gt("Specialist")}</SelectItem>
                              <SelectItem value="coordinator">{gt("Coordinator")}</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <StudioExpertModel
                          environmentId={environmentId}
                          value={form.preferredModel}
                          disabled={!canEdit}
                          onChange={(preferredModel) =>
                            updateForm((current) => ({ ...current, preferredModel }))
                          }
                        />
                        <label className="block space-y-1.5">
                          <span className="text-xs font-medium text-muted-foreground">
                            {gt("Instructions")}
                          </span>
                          <Textarea
                            rows={5}
                            value={form.instructions}
                            disabled={!canEdit}
                            onChange={(event) =>
                              updateForm((current) => ({
                                ...current,
                                instructions: event.target.value,
                              }))
                            }
                          />
                        </label>
                      </>
                    ) : null}
                  </StudioSectionCard>

                  <StudioSectionCard
                    title={gt("Skills")}
                    description={gt(
                      "Select imported skill packages to freeze into this expert's snapshot.",
                    )}
                    headerRight={
                      <Button
                        size="xs"
                        variant="ghost"
                        render={<Link to="/studio/skills" search={studioSearch} />}
                      >
                        {gt("Manage skills")}
                      </Button>
                    }
                  >
                    {packages.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        {gt("No skill packages imported yet.")}
                      </p>
                    ) : (
                      <ul className="space-y-2">
                        {packages.map((installed) => {
                          const selected = form.skills.find(
                            (skill) => skill.packageId === installed.packageId,
                          );
                          return (
                            <li
                              key={installed.packageId}
                              className="flex items-center gap-2.5 text-sm"
                            >
                              <Checkbox
                                aria-label={installed.name}
                                checked={selected !== undefined}
                                disabled={
                                  !canEdit || (installed.archived && selected === undefined)
                                }
                                onCheckedChange={(checked) =>
                                  toggleSkill(installed.packageId, checked === true)
                                }
                              />
                              <span className="min-w-0 flex-1 truncate">
                                <span className="font-medium">{installed.name}</span>
                                <span className="ml-2 font-mono text-xs text-muted-foreground">
                                  <T>
                                    v<Var>{installed.currentRevision}</Var> ·{" "}
                                    <Var>{installed.contentHash.slice(0, 8)}</Var>
                                  </T>
                                </span>
                              </span>
                              {selected !== undefined &&
                              selected.revision !== installed.currentRevision ? (
                                <span className="shrink-0 text-xs text-muted-foreground">
                                  <T>
                                    frozen at v<Var>{selected.revision}</Var>
                                  </T>
                                </span>
                              ) : null}
                              {installed.archived ? (
                                <Badge size="sm" variant="secondary">
                                  {gt("Archived")}
                                </Badge>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </StudioSectionCard>

                  <StudioSectionCard
                    title={gt("MCP tools")}
                    description={gt(
                      "Grant specific approved tools from configured MCP connections.",
                    )}
                    headerRight={
                      <Button
                        size="xs"
                        variant="ghost"
                        render={<Link to="/studio/mcp" search={studioSearch} />}
                      >
                        {gt("Manage connections")}
                      </Button>
                    }
                  >
                    {mcpConnections.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        {gt("No MCP connections yet. Add one in MCP connections to grant tools.")}
                      </p>
                    ) : (
                      <ul className="space-y-3">
                        {mcpConnections.map((connection) => (
                          <StudioMcpGrantPicker
                            key={connection.connectionId}
                            environmentId={environmentId}
                            connection={connection}
                            grant={form.grants.find(
                              (grant) => grant.connectionId === connection.connectionId,
                            )}
                            disabled={!canEdit}
                            onChange={(next) =>
                              updateForm((current) => ({
                                ...current,
                                grants:
                                  next === null
                                    ? current.grants.filter(
                                        (grant) => grant.connectionId !== connection.connectionId,
                                      )
                                    : [
                                        ...current.grants.filter(
                                          (grant) => grant.connectionId !== connection.connectionId,
                                        ),
                                        next,
                                      ],
                              }))
                            }
                          />
                        ))}
                      </ul>
                    )}
                  </StudioSectionCard>
                </div>
              </div>

              <div
                data-studio-actions=""
                className="shrink-0 border-t border-border/60 bg-background/95 px-6 py-3 backdrop-blur-sm"
              >
                <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {!creating && loaded !== null && loaded !== undefined && !archived ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!canManage || pending !== null}
                        onClick={() => void archive()}
                      >
                        {gt("Archive expert")}
                      </Button>
                    ) : null}
                    {error !== null ? (
                      <p role="alert" className="text-xs text-destructive">
                        {error}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    {pending !== null ? <Spinner /> : null}
                    {creating || edit !== null ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pending !== null}
                        onClick={() => {
                          setCreating(false);
                          setEdit(null);
                          setUpgradeKey(null);
                          setError(null);
                        }}
                      >
                        {gt("Cancel")}
                      </Button>
                    ) : null}
                    {canUpgrade && !upgradeBlocked && !wantsUpgrade ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canEdit}
                        onClick={() => {
                          setUpgradeKey(selectionKey);
                          const storedRoots = loaded.skillRoots;
                          if (storedRoots !== undefined && form.skills === loaded.skillSelection) {
                            updateForm((current) => ({ ...current, skills: storedRoots }));
                          }
                        }}
                      >
                        {gt("Upgrade to v2")}
                      </Button>
                    ) : null}
                    <Button
                      ref={previewTrigger}
                      size="sm"
                      disabled={!canEdit}
                      onClick={() => void save()}
                    >
                      {v2Mode
                        ? gt("Preview and publish")
                        : creating
                          ? gt("Create expert")
                          : gt("Save revision")}
                    </Button>
                  </div>
                </div>
              </div>
            </>
          )
        }
      />
      {selectedPublication !== null && v2Enabled ? (
        <ExpertClosurePreviewModal
          preview={selectedPublication.preview}
          requestId={selectedPublication.input.clientRequestId}
          nameFor={(packageId) => skillNames.get(packageId) ?? packageId}
          busy={pending !== null}
          canPublish={
            canEdit &&
            selectedPublication.preview !== null &&
            selectedPublication.preview.baseRevision ===
              (selectedPublication.input.expectedRevision ?? null)
          }
          error={selectedPublication.error}
          resolution={selectedPublication.resolution}
          triggerRef={previewTrigger}
          onClose={() => setPublication(null)}
          onConfirm={() => void confirmPublication()}
        />
      ) : null}
      <LinxIdentityIconDialog
        environmentId={environmentId}
        kind="expert"
        name={form.title.trim() || gt("Expert")}
        entityId={loaded?.expertId}
        current={form.icon}
        open={iconDialogOpen}
        onOpenChange={setIconDialogOpen}
        onSelect={(icon) => updateForm((current) => ({ ...current, icon }))}
      />
    </div>
  );
}

function StudioMcpGrantPicker({
  environmentId,
  connection,
  grant,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly connection: LinxMcpConnectionSummary;
  readonly grant: GrantChoice | undefined;
  readonly disabled: boolean;
  readonly onChange: (next: GrantChoice | null) => void;
}) {
  const gt = useGT();
  const detail = useEnvironmentQuery(
    grant === undefined
      ? null
      : linxMcpConnection({
          environmentId,
          input: { connectionId: connection.connectionId },
        }),
  );
  const tools = detail.data?.tools ?? [];
  const unavailable = disabled || connection.disabled;
  return (
    <li className="space-y-1.5 text-sm">
      <div className="flex items-center gap-2">
        <Checkbox
          aria-label={connection.name}
          checked={grant !== undefined}
          disabled={unavailable}
          onCheckedChange={(checked) =>
            onChange(
              checked === true
                ? {
                    connectionId: connection.connectionId,
                    revision: connection.currentRevision,
                    tools: [],
                  }
                : null,
            )
          }
        />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{connection.name}</span>
          <span className="ml-2 font-mono text-xs text-muted-foreground">
            <T>
              v<Var>{connection.currentRevision}</Var> · <Var>{connection.toolCount}</Var> tools
            </T>
          </span>
        </span>
        {connection.disabled ? (
          <Badge size="sm" variant="secondary">
            {gt("Disabled")}
          </Badge>
        ) : null}
        {grant !== undefined && grant.revision !== connection.currentRevision ? (
          <span className="text-xs text-muted-foreground">
            <T>
              frozen at v<Var>{grant.revision}</Var>
            </T>
          </span>
        ) : null}
      </div>
      {grant === undefined ? null : detail.isPending ? (
        <p className="pl-6 text-xs text-muted-foreground">{gt("Loading tools…")}</p>
      ) : detail.error ? (
        <p className="pl-6 text-xs text-destructive">{gt("Tools could not be loaded.")}</p>
      ) : (
        <ul className="space-y-1 pl-6">
          {tools.map((tool) => (
            <li key={tool.name} className="flex items-center gap-2">
              <Checkbox
                aria-label={tool.name}
                checked={grant.tools.includes(tool.name)}
                disabled={unavailable}
                onCheckedChange={(checked) =>
                  onChange({
                    ...grant,
                    tools:
                      checked === true
                        ? [...grant.tools, tool.name].sort()
                        : grant.tools.filter((name) => name !== tool.name),
                  })
                }
              />
              <span className="min-w-0 truncate font-mono text-xs">{tool.name}</span>
              {tool.description.length > 0 ? (
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {tool.description}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
