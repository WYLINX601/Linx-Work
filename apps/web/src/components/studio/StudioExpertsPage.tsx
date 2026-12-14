import { ExpertCapabilityManageDrawer } from "./StudioSync";
import { canGrant, mergeRefs } from "./studioSyncModel";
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
import { BotIcon, ChevronRightIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { DirectoryRow, StudioMenu } from "./StudioDirectory";
import { useStudioName, useStudioSelection, useStudioValue } from "./StudioWorkspace";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";

import { StudioExpertModel } from "./StudioExpertModel";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import {
  linxExpertDefinition,
  linxExpertDefinitions,
  linxMcpConnection,
  linxMcpConnections,
  linxSkillPackages,
  refreshLinxIdentityCaches,
} from "../../state/linx";
import {
  expertV2Definition,
  expertRevisionV2,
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
  StudioRevisionTabs,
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
  readonly base?: LinxExpertConfiguration;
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

export function StudioExpertsPage(props: {
  environmentId: EnvironmentId;
  environmentSearch?: string | undefined;
}) {
  const selection = useStudioSelection(props.environmentId, "expert");
  return <ExpertEditor key={JSON.stringify([selection.id, selection.draftId])} {...props} />;
}
function ExpertEditor({
  environmentId,
  environmentSearch,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentSearch?: string | undefined;
}) {
  const gt = useGT();
  const mf = useMessages();
  const flags = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const v2Enabled = flags?.linxStudioV2 === true;
  const canManage =
    useEnvironmentScope(environmentId, AuthProvidersManageScope) &&
    flags?.studioManagementV2 === true &&
    v2Enabled;
  const definitions = useEnvironmentQuery(linxExpertDefinitions({ environmentId, input: {} }));
  const skills = useEnvironmentQuery(linxSkillPackages({ environmentId, input: {} }));
  const connections = useEnvironmentQuery(linxMcpConnections({ environmentId, input: {} }));

  const [searchQuery, setSearchQuery] = useState("");
  const [showArchived, setShowArchived] = useState(true);
  const selection = useStudioSelection(environmentId, "expert");
  const selectedId = selection.id;
  const creating = selection.draftId !== null;
  const [skillFilter, setSkillFilter] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);

  const { ref: titleRef, focus: focusTitle } = useStudioName(selection.focus);

  const [capabilities, setCapabilities] = useState<ExpertEditorForm | null>(null);
  const [iconDialogOpen, setIconDialogOpen] = useState(false);
  const [upgradeKey, setUpgradeKey] = useState<string | null>(null);

  const previewTrigger = useRef<HTMLButtonElement>(null);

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
    : (selectedId ??
      (v2Enabled ? experts.find((expert) => !expert.archived) : visibleExperts[0])?.expertId ??
      null);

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
  const archived =
    experts.find((item) => item.expertId === effectiveSelectedId)?.archived ??
    loaded?.archived ??
    false;
  const selectionKey = creating
    ? selection.draftId!
    : loaded === null || loaded === undefined
      ? "empty"
      : loaded.expertId;
  const wantsUpgrade = upgradeKey === selectionKey;
  const v2Mode = v2Enabled && (creating || loadedV2 !== null || wantsUpgrade);
  const revisionReady =
    creating ||
    (loaded !== null &&
      (!v2Enabled ||
        (v2Detail.isSuccess &&
          (loadedV2 === null || loadedV2.currentRevision === loaded.currentRevision))));
  const [pending = null, setPending] = useStudioValue<string | null>(
    environmentId,
    `expert:pending:${selectionKey}`,
  );
  const [metadataAttempt, rememberMetadata] = useStudioValue<{ payload: string; id: string }>(
    environmentId,
    `expert:metadata-request:${selectionKey}`,
  );
  const canEdit = canManage && !archived && pending === null && revisionReady;
  const canUpgrade = v2Enabled && loaded !== null && loadedV2 === null && v2Detail.isSuccess;
  const upgradeBlocked = canUpgrade && loaded.references.length > 0;
  const [publication = null, setPublication] = useStudioValue<ExpertPublication | null>(
    environmentId,
    `expert:publication:${selectionKey}`,
  );
  const selectedPublication = publication?.selectionKey === selectionKey ? publication : null;
  const editorKey = `expert:form:${selectionKey}`;
  const [edit, storeEdit] = useStudioValue<ExpertEditorForm>(environmentId, editorKey);
  const [baseline, setBaseline] = useStudioValue<{
    form: ExpertEditorForm;
    revision: number;
    metadataRevision: number;
    configuration?: LinxExpertConfiguration | undefined;
  }>(environmentId, `expert:baseline:${selectionKey}`);
  const [error = null, setError] = useStudioValue<string | null>(
    environmentId,
    `expert:error:${selectionKey}`,
  );
  const [revision = null, setRevision] = useStudioValue<number | null>(
    environmentId,
    `expert:history:${selectionKey}`,
  );
  const history = revision !== null;
  const [scrollTop = 0, saveScroll] = useStudioValue<number>(
    environmentId,
    `expert:scroll:${selectionKey}:${history}`,
  );
  const previous = useEnvironmentQuery(
    history && revision !== null && loadedV2 && revision < loadedV2.currentRevision
      ? expertRevisionV2({ environmentId, input: { expertId: loadedV2.expertId, revision } })
      : null,
  );

  const latest: ExpertEditorForm =
    creating || loaded === null || loaded === undefined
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

  const original = baseline?.form ?? latest;
  const setEdit = (next: ExpertEditorForm | undefined) => {
    setBaseline(
      next
        ? (baseline ?? {
            form: latest,
            revision: loaded?.currentRevision ?? 0,
            metadataRevision: loadedV2?.metadataRevision ?? 0,
            configuration: loadedV2?.configuration,
          })
        : undefined,
    );
    storeEdit(next);
  };
  const form = capabilities ?? edit ?? original;
  const applyForm = (next: ExpertEditorForm) => {
    setEdit(JSON.stringify(next) === JSON.stringify(original) ? undefined : next);
    setError(null);
  };
  const updateForm = (update: (current: ExpertEditorForm) => ExpertEditorForm) => {
    if (capabilities) setCapabilities(update(form));
    else applyForm(update(form));
  };
  const manageCapabilities = {
    onOpen: () => {
      setOnlySelected(false);
      setSkillFilter("");
      setCapabilities(form);
    },
    onClose: (apply: boolean) => {
      if (apply && capabilities && canEdit) applyForm(capabilities);
      setCapabilities(null);
    },
  };
  const changes = (
    [
      ["title", gt("Title")],
      ["icon", gt("Icon")],
      ["roleType", gt("Expert role")],
      ["description", gt("Responsibilities")],
      ["persona", gt("Persona")],
      ["instructions", gt("Instructions")],
      ["preferredModel", gt("Execution model")],
      ["skills", gt("Skills")],
      ["grants", gt("MCP tools")],
      ["nativeTools", gt("Native tools")],
      ["base", gt("Version history")],
    ] as const
  )
    .filter(([field]) => JSON.stringify(form[field]) !== JSON.stringify(original[field]))
    .map(([, label]) => label);
  const diff = selectedPublication?.preview?.diff;
  const publishable =
    creating ||
    wantsUpgrade ||
    changes.length > 0 ||
    !!(diff && (diff.added.length || diff.removed.length || diff.changed.length));

  const startNew = () => {
    if (pending !== null) return;
    selection.create();
    setUpgradeKey(null);
    setPublication(null);
    setError(null);
  };

  const selectExpert = (expertId: string) => {
    if (pending !== null) return;
    setUpgradeKey(null);
    setPublication(null);
    selection.select(expertId);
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

  const modelChanged =
    JSON.stringify(form.preferredModel) !== JSON.stringify(original.preferredModel);
  const iconChanged = JSON.stringify(form.icon) !== JSON.stringify(original.icon);
  const metadataOnly =
    loadedV2 !== null &&
    (modelChanged || iconChanged) &&
    changes.length === Number(modelChanged) + Number(iconChanged);
  const metadata = {
    ...(modelChanged ? { preferredModel: form.preferredModel } : {}),
    ...(iconChanged ? { icon: form.icon } : {}),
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
      const source = form.base ?? baseline?.configuration ?? loadedV2?.configuration;
      const configuration: LinxExpertConfiguration = {
        roleSource: source?.roleSource ?? null,
        references: source?.references ?? [],
        nativeTools: form.nativeTools,
        title: form.title.trim(),
        persona: form.persona,
        description: form.description,
        instructions: form.instructions,
        roleType: form.roleType,
        skillRoots: form.skills,
        mcpGrants: form.grants,
      };
      const expectedMetadataRevision =
        baseline?.metadataRevision ?? loadedV2?.metadataRevision ?? 0;
      if (metadataOnly && loadedV2) {
        setPending("metadata");
        const payload = JSON.stringify([loadedV2.expertId, expectedMetadataRevision, metadata]);
        const id = metadataAttempt?.payload === payload ? metadataAttempt.id : randomUUID();
        rememberMetadata({ payload, id });
        const result = await runUpdateMetadata({
          environmentId,
          input: {
            expertId: loadedV2.expertId,
            expectedMetadataRevision,
            clientRequestId: id,
            ...metadata,
          },
        });
        setPending(null);
        if (result._tag === "Success") {
          rememberMetadata(undefined);
          setEdit(undefined);
          refreshLinxIdentityCaches();
        } else setError(errorText(result));
        definitions.refresh();
        detail.refresh();
        v2Detail.refresh();
        return;
      }
      const input = {
        ...(loaded === null
          ? {}
          : {
              expertId: loaded.expertId,
              expectedRevision: baseline?.revision ?? loaded.currentRevision,
            }),
        configuration,
        ...(loadedV2 === null
          ? { preferredModel: form.preferredModel, icon: form.icon }
          : modelChanged || iconChanged
            ? { expectedMetadataRevision, ...metadata }
            : {}),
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
  };

  const confirmPublication = async () => {
    const review = selectedPublication;
    if (
      !v2Mode ||
      !publishable ||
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
      setEdit(undefined);
      selection.finish(result.value.expertId);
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
    if (revisionChanged || review.input.expectedMetadataRevision !== undefined) {
      detail.refresh();
      v2Detail.refresh();
    }
  };

  const skillNames = new Map(packages.map(({ packageId, name }) => [packageId, name]));
  const studioSearch = environmentSearch ? { environment: environmentSearch } : {};
  const showEditor = creating || effectiveSelectedId !== null;
  const cancelEdit = () => {
    if (creating) {
      void selection.discard(form.title.trim() || gt("Untitled expert"));
      return;
    }
    setEdit(undefined);
    setUpgradeKey(null);
    setError(null);
  };
  const filteredPackages = packages.filter(
    (item) =>
      item.name.toLocaleLowerCase().includes(skillFilter.trim().toLocaleLowerCase()) &&
      (!onlySelected || form.skills.some((skill) => skill.packageId === item.packageId)),
  );
  const historical =
    revision === loadedV2?.currentRevision ? loadedV2?.configuration : previous.data?.configuration;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("Experts")}
        titlebarOnly={v2Enabled}
        actions={
          v2Enabled ? null : (
            <Button size="sm" disabled={!canManage || pending !== null} onClick={startNew}>
              <PlusIcon className="size-3.5" />
              {gt("New expert")}
            </Button>
          )
        }
      />
      <StudioMasterDetailLayout
        unified={v2Enabled}
        index={
          <>
            <div className="space-y-2 border-b border-border/60 p-2 md:p-3">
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
                {v2Enabled && canManage ? (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt("New expert")}
                    onClick={startNew}
                  >
                    <PlusIcon />
                  </Button>
                ) : null}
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
                {v2Enabled ? (
                  selection.drafts.map((draftId) => (
                    <li key={draftId}>
                      <DirectoryRow
                        environmentId={environmentId}
                        draftId={draftId}
                        target={{
                          kind: "expert",
                          id: draftId,
                          name: gt("Untitled expert"),
                          revision: 0,
                        }}
                        selected={selection.draftId === draftId}
                        open={() => selection.resume(draftId)}
                        onChanged={() => {}}
                        canManage={canManage}
                      />
                    </li>
                  ))
                ) : creating ? (
                  <li className="list-none">
                    <StudioIndexItem
                      selected
                      draft
                      onClick={() => selection.resume(selection.draftId!)}
                    >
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
              <div
                key={JSON.stringify([selectionKey, history])}
                ref={(node) => {
                  if (node && node.scrollTop !== scrollTop) node.scrollTop = scrollTop;
                }}
                onScroll={(event) => saveScroll(event.currentTarget.scrollTop)}
                className="@container scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
              >
                <div className="mx-auto w-full max-w-6xl space-y-5">
                  {baseline &&
                  loadedV2 &&
                  (baseline.revision !== loadedV2.currentRevision ||
                    ((modelChanged || iconChanged) &&
                      baseline.metadataRevision !== loadedV2.metadataRevision)) ? (
                    <details role="alert" className="text-sm text-destructive">
                      <summary>
                        {gt(
                          "The expert changed. Close the preview and reload the current revision.",
                        )}
                      </summary>
                      <pre className="whitespace-pre-wrap">
                        {JSON.stringify({ current: latest, draft: form }, null, 2)}
                      </pre>
                    </details>
                  ) : null}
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
                  {v2Mode ? (
                    <>
                      <section className="relative grid rounded-xl border border-border bg-card text-card-foreground @[660px]:grid-cols-[38%_1fr]">
                        <div className="flex min-w-0 items-start gap-3 p-4 pe-12 @[660px]:pe-4">
                          <LinxIdentityIconButton
                            cameraBadge
                            environmentId={environmentId}
                            icon={form.icon}
                            name={form.title}
                            entityId={loaded?.expertId}
                            kind="expert"
                            disabled={!canEdit}
                            onClick={() => setIconDialogOpen(true)}
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <textarea
                              ref={titleRef}
                              aria-label={gt("Title")}
                              rows={1}
                              placeholder={gt("Untitled expert")}
                              value={form.title}
                              disabled={!canEdit}
                              onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                  event.preventDefault();
                                  event.currentTarget.blur();
                                }
                              }}
                              onChange={(event) =>
                                updateForm((current) => ({
                                  ...current,
                                  title: event.target.value.replace(/[\r\n]+/g, " "),
                                }))
                              }
                              className="block w-full resize-none rounded-md bg-transparent px-1 text-base leading-snug font-semibold outline-none [field-sizing:content] hover:bg-muted/40 focus:bg-muted/50 focus:ring-1 focus:ring-inset focus:ring-ring"
                            />
                            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <Select
                                value={form.roleType}
                                disabled={!canEdit}
                                onValueChange={(roleType) => {
                                  if (roleType === "specialist" || roleType === "coordinator")
                                    updateForm((current) => ({ ...current, roleType }));
                                }}
                              >
                                <SelectTrigger
                                  variant="ghost"
                                  size="compact"
                                  aria-label={gt("Expert role")}
                                >
                                  <SelectValue>
                                    {form.roleType === "specialist"
                                      ? gt("Specialist")
                                      : gt("Coordinator")}
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectContent
                                  alignItemWithTrigger={false}
                                  matchTriggerWidth={false}
                                >
                                  <SelectItem value="specialist">{gt("Specialist")}</SelectItem>
                                  <SelectItem value="coordinator">{gt("Coordinator")}</SelectItem>
                                </SelectContent>
                              </Select>
                              {loaded ? <span>{`v${loaded.currentRevision}`}</span> : null}
                              {archived
                                ? gt("Archived")
                                : creating || edit
                                  ? gt("Draft")
                                  : gt("Published")}
                            </div>
                          </div>
                        </div>
                        <label className="min-w-0 border-t border-border p-4 @[660px]:border-s @[660px]:border-t-0">
                          <span className="block pe-9 text-xs font-medium">
                            {gt("Responsibilities")}
                          </span>
                          <textarea
                            rows={3}
                            aria-label={gt("Description")}
                            placeholder={gt("Describe what this expert is responsible for.")}
                            value={form.description}
                            disabled={!canEdit}
                            onChange={(event) =>
                              updateForm((current) => ({
                                ...current,
                                description: event.target.value,
                              }))
                            }
                            className="mt-1 block max-h-60 min-h-16 w-full resize-none rounded-md bg-transparent py-1 text-sm leading-relaxed outline-none [field-sizing:content] hover:bg-muted/40 focus:bg-muted/50 focus:ring-1 focus:ring-inset focus:ring-ring"
                          />
                        </label>
                        {canManage ? (
                          <div className="absolute end-2 top-2">
                            <StudioMenu
                              environmentId={environmentId}
                              target={{
                                kind: "expert",
                                id: loaded?.expertId ?? "",
                                revision: loaded?.currentRevision ?? 0,
                                name: form.title || gt("New expert"),
                                archived,
                                archivedAt: loadedV2?.archivedAt,
                              }}
                              disabled={pending !== null || !revisionReady}
                              onCreate={startNew}
                              onEdit={focusTitle}
                              onDiscard={creating ? cancelEdit : undefined}
                              onChanged={() => {
                                definitions.refresh();
                                detail.refresh();
                                v2Detail.refresh();
                                selection.select(null);
                              }}
                            />
                          </div>
                        ) : null}
                      </section>
                      {archived ? (
                        <p className="text-sm text-muted-foreground">
                          {gt("This expert is archived. Existing chats keep their snapshot.")}
                        </p>
                      ) : null}
                      <StudioRevisionTabs
                        current={loadedV2?.currentRevision}
                        revision={history ? revision : null}
                        onChange={(next) => {
                          setRevision(next);
                        }}
                      />
                      {history && loadedV2 ? (
                        <StudioSectionCard title={gt("Version history")}>
                          {historical ? (
                            <>
                              <h3 className="font-semibold">{historical.title}</h3>
                              <p className="text-sm">{historical.description}</p>
                              <p className="whitespace-pre-wrap text-sm">{historical.persona}</p>
                              <p className="whitespace-pre-wrap text-sm">
                                {historical.instructions}
                              </p>
                              <p className="text-sm">
                                {historical.skillRoots
                                  .map(
                                    (skill) =>
                                      `${skillNames.get(skill.packageId) ?? skill.packageId} v${skill.revision}`,
                                  )
                                  .join(", ")}
                              </p>
                              {revision !== loadedV2.currentRevision ? (
                                <Button
                                  disabled={!canEdit}
                                  onClick={() => {
                                    setEdit({
                                      ...form,
                                      title: historical.title,
                                      description: historical.description,
                                      roleType: historical.roleType,
                                      persona: historical.persona,
                                      instructions: historical.instructions,
                                      preferredModel: form.preferredModel,
                                      skills: historical.skillRoots,
                                      grants: historical.mcpGrants,
                                      nativeTools: historical.nativeTools.filter(
                                        (tool) => tool !== "skill-script",
                                      ),
                                      base: historical,
                                    });
                                    setRevision(null);
                                  }}
                                >
                                  {gt("Load as draft")}
                                </Button>
                              ) : null}
                            </>
                          ) : previous.isPending ? (
                            <Spinner />
                          ) : (
                            <p role="status">
                              {previous.error ?? gt("This revision is unavailable.")}
                            </p>
                          )}
                        </StudioSectionCard>
                      ) : null}
                    </>
                  ) : (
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
                    </StudioSectionCard>
                  )}

                  {!history ? (
                    <div
                      className={
                        v2Mode
                          ? "grid items-start gap-6 @[700px]:grid-cols-[1.1fr_1fr]"
                          : "space-y-5"
                      }
                    >
                      {v2Mode ? (
                        <div className="min-w-0 space-y-3">
                          <h2 className="text-sm font-semibold">
                            {gt("Persona and instructions")}
                          </h2>
                          <div className="divide-y divide-border rounded-xl border border-border bg-card">
                            {(["persona", "instructions"] as const).map((field) => (
                              <ExpertText
                                key={field}
                                title={field === "persona" ? gt("Persona") : gt("Instructions")}
                                value={form[field]}
                                disabled={!canEdit}
                                onSave={(value) =>
                                  updateForm((current) => ({ ...current, [field]: value }))
                                }
                              />
                            ))}
                          </div>
                        </div>
                      ) : null}
                      <div className="min-w-0 space-y-3">
                        {v2Mode ? (
                          <h2 className="text-sm font-semibold">{gt("Model and capabilities")}</h2>
                        ) : null}
                        <div
                          className={
                            v2Mode
                              ? "divide-y divide-border rounded-xl border border-border bg-card"
                              : "space-y-5"
                          }
                        >
                          {v2Mode ? (
                            <div className="px-4 py-2.5">
                              <StudioExpertModel
                                environmentId={environmentId}
                                value={form.preferredModel}
                                disabled={!canEdit}
                                onChange={(preferredModel) =>
                                  updateForm((current) => ({ ...current, preferredModel }))
                                }
                              />
                            </div>
                          ) : null}

                          <CapabilityPanel
                            {...manageCapabilities}
                            compact={v2Mode}
                            summary={
                              <span className="mt-2 flex flex-wrap gap-1">
                                {form.skills.slice(0, 5).map((skill) => (
                                  <span
                                    key={skill.packageId}
                                    className="max-w-full truncate rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs"
                                  >
                                    {skillNames.get(skill.packageId) ?? skill.packageId}
                                  </span>
                                ))}
                                {form.skills.length > 5 ? `+${form.skills.length - 5}` : null}
                              </span>
                            }
                            count={form.skills.length}
                            total={packages.length}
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
                            <ExpertCapabilityManageDrawer
                              kind="skills"
                              environmentId={environmentId}
                              canManage={canEdit}
                              refresh={skills.refresh}
                              apply={(refs) =>
                                setCapabilities((current) =>
                                  current
                                    ? { ...current, skills: mergeRefs(current.skills, refs) }
                                    : null,
                                )
                              }
                            >
                              {v2Mode ? (
                                <div className="flex flex-wrap items-center gap-3">
                                  <Input
                                    aria-label={gt("Search skills")}
                                    placeholder={gt("Search skills")}
                                    value={skillFilter}
                                    onChange={(event) => setSkillFilter(event.target.value)}
                                  />
                                  <label className="flex items-center gap-2 text-sm">
                                    <Checkbox
                                      checked={onlySelected}
                                      onCheckedChange={(checked) =>
                                        setOnlySelected(checked === true)
                                      }
                                    />
                                    {gt("Selected only")}
                                  </label>
                                </div>
                              ) : null}
                              {packages.length === 0 ? (
                                <p className="text-sm text-muted-foreground">
                                  {gt("No skill packages imported yet.")}
                                </p>
                              ) : (
                                <ul className="space-y-2">
                                  {filteredPackages.length === 0 ? (
                                    <li className="text-sm text-muted-foreground">
                                      {gt("No matches")}
                                    </li>
                                  ) : null}
                                  {filteredPackages.map((installed) => {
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
                                            !canEdit ||
                                            (installed.archived && selected === undefined)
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
                            </ExpertCapabilityManageDrawer>
                          </CapabilityPanel>

                          <CapabilityPanel
                            {...manageCapabilities}
                            compact={v2Mode}
                            count={form.grants.reduce((sum, grant) => sum + grant.tools.length, 0)}
                            summary={
                              <span className="mt-1 block text-xs text-muted-foreground">
                                {mcpConnections.length === 0
                                  ? gt("No MCP connections yet")
                                  : gt("Manage tool grants")}
                              </span>
                            }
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
                            <ExpertCapabilityManageDrawer
                              kind="mcp"
                              environmentId={environmentId}
                              canManage={canEdit}
                              refresh={connections.refresh}
                            >
                              {mcpConnections.length === 0 ? (
                                <p className="text-sm text-muted-foreground">
                                  {gt(
                                    "No MCP connections yet. Add one in MCP connections to grant tools.",
                                  )}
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
                                                  (grant) =>
                                                    grant.connectionId !== connection.connectionId,
                                                )
                                              : [
                                                  ...current.grants.filter(
                                                    (grant) =>
                                                      grant.connectionId !==
                                                      connection.connectionId,
                                                  ),
                                                  next,
                                                ],
                                        }))
                                      }
                                    />
                                  ))}
                                </ul>
                              )}
                            </ExpertCapabilityManageDrawer>
                          </CapabilityPanel>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>

              {canManage && !history && !archived ? (
                <div
                  data-studio-actions=""
                  className="shrink-0 border-t border-border/60 bg-background/95 px-6 py-3 backdrop-blur-sm"
                >
                  <div className="flex w-full flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      {error !== null ? (
                        <p role="alert" className="text-xs text-destructive">
                          {error}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      {pending !== null ? <Spinner /> : null}
                      {creating || edit !== undefined ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={pending !== null}
                          onClick={cancelEdit}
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
                            if (
                              storedRoots !== undefined &&
                              form.skills === loaded.skillSelection
                            ) {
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
                        disabled={!canEdit || !publishable || !v2Mode}
                        onClick={() => void save()}
                      >
                        {v2Mode
                          ? metadataOnly
                            ? gt("Apply")
                            : gt("Publish")
                          : creating
                            ? gt("Create expert")
                            : gt("Save revision")}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}
            </>
          )
        }
      />
      {selectedPublication !== null && v2Enabled ? (
        <ExpertClosurePreviewModal
          title={selectedPublication.input.configuration.title}
          changes={changes}
          revision={loadedV2?.currentRevision}
          preview={selectedPublication.preview}
          requestId={selectedPublication.input.clientRequestId}
          nameFor={(packageId) => skillNames.get(packageId) ?? packageId}
          busy={pending !== null}
          canPublish={
            canEdit &&
            publishable &&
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

function ExpertSettingRow({
  title,
  action,
  onClick,
  children,
}: {
  title: ReactNode;
  action: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="block w-full cursor-pointer p-4 text-start first:rounded-t-xl last:rounded-b-xl hover:bg-muted/40"
    >
      <span className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
          {title}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-xs">
          {action}
          <ChevronRightIcon className="size-3.5 text-muted-foreground" />
        </span>
      </span>
      {children}
    </button>
  );
}

function ExpertText({
  title,
  value,
  disabled,
  onSave,
}: {
  title: string;
  value: string;
  disabled: boolean;
  onSave: (text: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <ExpertSettingRow
        title={title}
        action={disabled ? gt("View") : gt("Edit")}
        onClick={() => setDraft(value)}
      >
        <span className="mt-1.5 line-clamp-4 text-xs leading-relaxed break-words text-muted-foreground">
          {value || gt("Not set")}
        </span>
      </ExpertSettingRow>
      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open) setDraft(null);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Textarea
              aria-label={title}
              rows={14}
              readOnly={disabled}
              value={draft ?? ""}
              onChange={(event) => setDraft(event.target.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDraft(null)}>
              {gt("Cancel")}
            </Button>
            {!disabled ? (
              <Button
                onClick={() => {
                  if (draft !== null) onSave(draft);
                  setDraft(null);
                }}
              >
                {gt("Apply")}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function CapabilityPanel({
  compact,
  count,
  total,
  summary,
  onOpen,
  onClose,
  ...props
}: {
  compact: boolean;
  count: number;
  total?: number;
  summary: ReactNode;
  title: string;
  description: string;
  headerRight: ReactNode;
  children: ReactNode;
  onOpen: () => void;
  onClose: (apply: boolean) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (!compact) return <StudioSectionCard {...props} />;
  return (
    <>
      <ExpertSettingRow
        title={
          <>
            {props.title}
            <Badge size="sm" variant="secondary">
              {total === undefined ? count : `${count} / ${total}`}
            </Badge>
          </>
        }
        action={gt("Manage")}
        onClick={() => {
          onOpen();
          setOpen(true);
        }}
      >
        {summary}
      </ExpertSettingRow>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onClose(false);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{props.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">{props.description}</p>
              {props.children}
            </div>
          </DialogPanel>
          <DialogFooter>
            {props.headerRight}
            <Button
              variant="ghost"
              onClick={() => {
                onClose(false);
                setOpen(false);
              }}
            >
              {gt("Cancel")}
            </Button>
            <Button
              onClick={() => {
                onClose(true);
                setOpen(false);
              }}
            >
              {gt("Apply")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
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
  const unavailable = disabled || !canGrant(connection);
  return (
    <li className="space-y-1.5 text-sm">
      <div className="flex items-center gap-2">
        <Checkbox
          aria-label={connection.name}
          checked={grant !== undefined}
          disabled={disabled || (!grant && unavailable)}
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
        {connection.discoveryStatus && connection.discoveryStatus !== "verified" && (
          <Badge size="sm" variant="secondary">
            {gt("Verification required")}
          </Badge>
        )}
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
                disabled={unavailable || grant.revision !== connection.currentRevision}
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
