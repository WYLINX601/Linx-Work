import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { linxExpertDefinitions, linxSkillCatalog } from "../../state/linx";
import { studioSuiteRevisionV2, studioSuitesV2 } from "../../state/linxSuiteStudio";
import { useEnvironmentQuery } from "../../state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { StudioSuiteV2Editor } from "./StudioSuiteV2Editor";
import { DirectoryRow, SuiteArchiveTime } from "./StudioDirectory";
import { useStudioSelection } from "./StudioWorkspace";
import { StudioIndexItem, StudioMasterDetailLayout, StudioViewHeader } from "./StudioShellChrome";

export function StudioSuiteV2Page({
  canWrite,
  summaryOnly = false,
  environmentId,
}: {
  readonly canWrite: boolean;
  readonly summaryOnly?: boolean;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const suites = useEnvironmentQuery(
    studioSuitesV2({ environmentId, input: summaryOnly ? { summaryOnly } : {} }),
  );
  const experts = useEnvironmentQuery(linxExpertDefinitions({ environmentId, input: {} }));
  const skills = useEnvironmentQuery(linxSkillCatalog({ environmentId, input: {} }));
  const [search, setSearch] = useState("");
  const selection = useStudioSelection(environmentId, "suite");
  const editingNew = selection.draftId !== null;

  const rows = suites.data ?? [];
  const searchText = search.trim().toLocaleLowerCase();
  const visibleRows = rows.filter(({ name }) => name.toLocaleLowerCase().includes(searchText));
  const selected = selection.id
    ? rows.find(({ suiteId }) => suiteId === selection.id)
    : rows.find((item) => !item.archived);
  const detail = useEnvironmentQuery(
    selected && !editingNew
      ? studioSuiteRevisionV2({
          environmentId,
          input: {
            suiteId: selected.suiteId,
            revision: selected.currentRevision,
            ...(summaryOnly ? { summaryOnly } : {}),
          },
        })
      : null,
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader title={gt("Team suites")} titlebarOnly />
      {canWrite ? null : (
        <p role="status" className="border-b border-border bg-muted/40 px-5 py-2 text-sm">
          {gt("Published configurations are read-only.")}
        </p>
      )}
      <StudioMasterDetailLayout
        unified
        index={
          <>
            <div className="flex items-center gap-2 border-b border-border/60 p-2">
              <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-border/70 bg-background px-2">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  aria-label={gt("Search suites")}
                  placeholder={gt("Search suites")}
                  value={search}
                  onChange={(event) => setSearch(event.currentTarget.value)}
                  className="min-w-0 flex-1 bg-transparent text-xs outline-none"
                />
              </label>
              {canWrite ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("New suite")}
                  onClick={selection.create}
                >
                  <PlusIcon />
                </Button>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {suites.isPending ? (
                <div className="flex items-center justify-center py-8">
                  <Spinner />
                </div>
              ) : null}
              {suites.error ? (
                <p className="px-2 py-4 text-sm text-destructive" role="alert">
                  {suites.error}
                </p>
              ) : null}
              <ul className="space-y-1">
                {selection.drafts.map((draftId) => (
                  <li key={draftId}>
                    <DirectoryRow
                      environmentId={environmentId}
                      draftId={draftId}
                      target={{ kind: "suite", id: draftId, name: gt("New suite"), revision: 0 }}
                      selected={selection.draftId === draftId}
                      open={() => selection.resume(draftId)}
                      onChanged={() => {}}
                      canManage={canWrite}
                    />
                  </li>
                ))}
                {visibleRows.map((suite) => (
                  <li key={suite.suiteId}>
                    <StudioIndexItem
                      selected={!editingNew && suite.suiteId === selected?.suiteId}
                      onClick={() => {
                        selection.select(suite.suiteId);
                      }}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{suite.name}</span>
                        <span className="block font-mono text-xs text-muted-foreground">
                          v{suite.currentRevision}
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
              {!suites.isPending && visibleRows.length === 0 && !editingNew ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  {searchText ? gt("No matching suites.") : gt("No suites yet.")}
                </p>
              ) : null}
            </div>
          </>
        }
        editor={
          editingNew || (selected && detail.data) ? (
            <SuiteArchiveTime.Provider value={editingNew ? undefined : selected?.archivedAt}>
              <StudioSuiteV2Editor
                key={editingNew ? selection.draftId : selected?.suiteId}
                environmentId={environmentId}
                canWrite={canWrite && (editingNew || selected?.archived !== true)}
                summaryOnly={summaryOnly}
                archived={!editingNew && selected?.archived === true}
                initial={
                  editingNew || !detail.data
                    ? null
                    : { ...detail.data, icon: selected?.icon ?? null }
                }
                experts={experts.data ?? []}
                expertsError={experts.error}
                skills={skills.data ?? []}
                skillsError={skills.error}
                draftId={selection.draftId}
                focusName={selection.focus}
                onCreate={selection.create}
                onCancel={editingNew ? selection.discard : undefined}
                onLifecycle={() => {
                  selection.select(null);
                  suites.refresh();
                }}
                onChanged={(suiteId) => {
                  selection.finish(suiteId);
                  suites.refresh();
                }}
              />
            </SuiteArchiveTime.Provider>
          ) : selected ? (
            detail.isPending ? (
              <div className="flex flex-1 items-center justify-center">
                <Spinner />
              </div>
            ) : (
              <p className="p-5 text-sm text-destructive" role="alert">
                {detail.error ?? gt("This Suite revision is unavailable.")}
              </p>
            )
          ) : (
            <div className="m-auto space-y-3 text-center">
              <p>{suites.error ?? gt("No suites yet.")}</p>
              {canWrite ? <Button onClick={selection.create}>{gt("New suite")}</Button> : null}
            </div>
          )
        }
      />
    </div>
  );
}
