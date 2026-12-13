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
import { StudioIndexItem, StudioMasterDetailLayout, StudioViewHeader } from "./StudioShellChrome";

export function StudioSuiteV2Page({
  canWrite,
  environmentId,
}: {
  readonly canWrite: boolean;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const suites = useEnvironmentQuery(studioSuitesV2({ environmentId, input: {} }));
  const experts = useEnvironmentQuery(linxExpertDefinitions({ environmentId, input: {} }));
  const skills = useEnvironmentQuery(linxSkillCatalog({ environmentId, input: {} }));
  const [search, setSearch] = useState("");
  const [editingNew, setEditingNew] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const rows = suites.data ?? [];
  const searchText = search.trim().toLocaleLowerCase();
  const visibleRows = rows.filter(({ name }) => name.toLocaleLowerCase().includes(searchText));
  const selected = rows.find(({ suiteId }) => suiteId === (selectedId ?? visibleRows[0]?.suiteId));
  const detail = useEnvironmentQuery(
    selected && !editingNew
      ? studioSuiteRevisionV2({
          environmentId,
          input: { suiteId: selected.suiteId, revision: selected.currentRevision },
        })
      : null,
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("Team suites")}
        description={gt("Choose Expert revisions, reference requirements, and Skill Workflows.")}
        actions={
          canWrite ? (
            <Button size="sm" onClick={() => setEditingNew(true)}>
              <PlusIcon className="size-3.5" /> {gt("New suite")}
            </Button>
          ) : null
        }
      />
      {canWrite ? null : (
        <p role="status" className="border-b border-border bg-muted/40 px-5 py-2 text-sm">
          {gt(
            "Suite v2 execution is disabled on this environment. Published configurations are read-only.",
          )}
        </p>
      )}
      <StudioMasterDetailLayout
        index={
          <>
            <div className="border-b border-border/60 p-3">
              <label className="flex h-8 items-center gap-2 rounded-md border border-border/70 bg-background px-2">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  aria-label={gt("Search suites")}
                  placeholder={gt("Search suites")}
                  value={search}
                  onChange={(event) => setSearch(event.currentTarget.value)}
                  className="min-w-0 flex-1 bg-transparent text-xs outline-none"
                />
              </label>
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
                {editingNew ? (
                  <li>
                    <StudioIndexItem selected draft onClick={() => setEditingNew(true)}>
                      <span>{gt("New suite")}</span>
                      <Badge size="sm" variant="secondary">
                        {gt("Draft")}
                      </Badge>
                    </StudioIndexItem>
                  </li>
                ) : null}
                {visibleRows.map((suite) => (
                  <li key={suite.suiteId}>
                    <StudioIndexItem
                      selected={!editingNew && suite.suiteId === selected?.suiteId}
                      onClick={() => {
                        setEditingNew(false);
                        setSelectedId(suite.suiteId);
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
            <StudioSuiteV2Editor
              key={
                editingNew
                  ? "new"
                  : `${selected?.suiteId}:${selected?.currentRevision}:${selected?.archived}`
              }
              environmentId={environmentId}
              canWrite={canWrite && (editingNew || selected?.archived !== true)}
              initial={editingNew ? null : detail.data}
              experts={experts.data ?? []}
              expertsError={experts.error}
              skills={skills.data ?? []}
              skillsError={skills.error}
              onCancel={editingNew ? () => setEditingNew(false) : undefined}
              onChanged={(suiteId) => {
                setEditingNew(false);
                setSelectedId(suiteId);
                suites.refresh();
              }}
            />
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
          ) : null
        }
      />
    </div>
  );
}
