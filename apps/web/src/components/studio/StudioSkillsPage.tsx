import { StudioSync } from "./StudioSync";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type LinxSkillCategory,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { DownloadIcon, FileUpIcon, PackageIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import {
  archiveSkill,
  exportSkillBundle,
  importSkill,
  importSkillBundle,
  linxSkillCatalog,
  linxSkillPackages,
} from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Checkbox } from "../ui/checkbox";
import { Spinner } from "../ui/spinner";
import { StudioPermissionNotice, StudioSectionCard, StudioViewHeader } from "./StudioShellChrome";

export function StudioSkillsPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const mf = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const v2Enabled =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .linxStudioV2 === true;
  const [category, setCategory] = useState<LinxSkillCategory | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [skillPath, setSkillPath] = useState("");
  const [bundleBase64, setBundleBase64] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const skills = useEnvironmentQuery(
    v2Enabled ? null : linxSkillPackages({ environmentId, input: {} }),
  );
  const catalog = useEnvironmentQuery(
    v2Enabled
      ? linxSkillCatalog({
          environmentId,
          input: {
            query: searchQuery.trim().slice(0, 256),
            ...(category === null ? {} : { category }),
            includeArchived,
          },
        })
      : null,
  );
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runImport = useAtomCommand(importSkill, { reportFailure: false });
  const runImportBundle = useAtomCommand(importSkillBundle, { reportFailure: false });
  const runExportBundle = useAtomCommand(exportSkillBundle, { reportFailure: false });
  const runArchiveSkill = useAtomCommand(archiveSkill, { reportFailure: false });

  const packages = skills.data ?? [];
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const categories = {
    meta: gt("Meta"),
    foundation: gt("Foundation"),
    professional: gt("Professional"),
    execution: gt("Execution"),
  };
  const visiblePackages = v2Enabled
    ? (catalog.data ?? []).map(({ ref, name, archived, category, description, source }) => ({
        packageId: ref.packageId,
        currentRevision: ref.revision,
        contentHash: ref.contentHash,
        name,
        archived,
        category,
        description,
        source,
      }))
    : packages
        .filter((pkg) => !normalizedQuery || pkg.name.toLocaleLowerCase().includes(normalizedQuery))
        .map((pkg) => ({ ...pkg, category: undefined, description: undefined, source: undefined }));
  const refresh = v2Enabled ? catalog.refresh : skills.refresh;
  const listError = v2Enabled ? catalog.error : skills.error;

  const errorText = (result: AtomCommandResult<unknown, unknown> | null): string | null => {
    if (result?._tag !== "Failure") return null;
    return thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed."));
  };

  const importPackage = async () => {
    if (!canManage || pending !== null) return;
    const path = skillPath.trim();
    if (path.length === 0) {
      setError(mf(m("Enter the skill package directory on the server machine.")));
      return;
    }
    setPending("import");
    setError(null);
    const result = await runImport({ environmentId, input: { path } });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setSkillPath("");
    refresh();
  };

  const archivePackage = async (packageId: string, expectedRevision: number, v2: boolean) => {
    if (!canManage || pending !== null) return;
    setPending(`archive:${packageId}`);
    setError(null);
    const result = await runArchiveSkill({
      environmentId,
      input: { packageId, expectedRevision, ...(v2 ? { schemaVersion: 2 } : {}) },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refresh();
  };

  const exportPackageBundle = async (packageId: string, name: string) => {
    if (!canManage || pending !== null) return;
    setPending(`export:${packageId}`);
    setError(null);
    const result = await runExportBundle({ environmentId, input: { packageId } });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    if (result._tag !== "Success" || result.value === undefined) return;
    const url = URL.createObjectURL(
      new Blob([result.value.bundleJson], { type: "application/json" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${name.replace(/[^a-z0-9._-]+/gi, "-")}.linx-skill.json`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const chooseBundle = async (file: File | undefined) => {
    if (file === undefined) return;
    if (file.size > 12 * 1024 * 1024) {
      setError(mf(m("Choose a Linx skill bundle no larger than 12 MiB.")));
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    setBundleBase64(btoa(binary));
  };

  const importBundleFile = async () => {
    if (!canManage || pending !== null || bundleBase64 === null) return;
    setPending("import-bundle");
    setError(null);
    const result = await runImportBundle({ environmentId, input: { base64: bundleBase64 } });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setBundleBase64(null);
    refresh();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("Skills")}
        description={gt(
          "Import a standard SKILL.md directory or a portable Linx skill bundle. Files are hashed and stored read-only.",
        )}
      />
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto w-full max-w-4xl space-y-5">
          {!canManage ? <StudioPermissionNotice /> : null}
          <StudioSync
            kind="skills"
            environmentId={environmentId}
            canManage={canManage}
            refresh={refresh}
          />

          <StudioSectionCard
            title={gt("Import local skill package")}
            description={gt(
              "Provide an absolute directory path on the target environment. A standard SKILL.md directory without linx-skill.json imports with category unset.",
            )}
          >
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void importPackage();
              }}
            >
              <Input
                className="min-w-0 flex-1"
                aria-label={gt("Skill package directory")}
                placeholder={gt("/path/to/skill-package")}
                value={skillPath}
                disabled={!canManage || pending !== null}
                onChange={(event) => setSkillPath(event.target.value)}
              />
              <Button type="submit" size="sm" disabled={!canManage || pending !== null}>
                {gt("Import")}
              </Button>
              {pending === "import" ? <Spinner /> : null}
            </form>
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </StudioSectionCard>

          <StudioSectionCard
            title={gt("Portable skill bundle")}
            description={gt(
              "Bundles contain only the frozen skill files and symbolic dependency refs. Local ids, paths and credentials are never exported.",
            )}
          >
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="file"
                accept="application/json,.json"
                aria-label={gt("Linx skill bundle")}
                className="min-w-0 flex-1"
                disabled={!canManage || pending !== null}
                onChange={(event) => {
                  void chooseBundle(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
              <Button
                type="button"
                size="sm"
                disabled={!canManage || pending !== null || bundleBase64 === null}
                onClick={() => void importBundleFile()}
              >
                <FileUpIcon className="size-3.5" />
                {gt("Import bundle")}
              </Button>
              {pending === "import-bundle" ? <Spinner /> : null}
            </div>
          </StudioSectionCard>

          <StudioSectionCard
            title={gt("Imported skill packages")}
            description={gt(
              "Archiving hides a skill package from new expert revisions while existing frozen snapshots stay intact.",
            )}
            headerRight={
              v2Enabled || packages.length > 0 ? (
                <div className="flex h-8 w-52 items-center gap-2 rounded-md border border-border/70 bg-background px-2">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <input
                    type="text"
                    aria-label={gt("Search skills")}
                    placeholder={gt("Search skills")}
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
              ) : null
            }
          >
            {v2Enabled ? (
              <div className="mb-3 flex flex-wrap items-center gap-3">
                <Select<LinxSkillCategory | null> value={category} onValueChange={setCategory}>
                  <SelectTrigger size="sm" aria-label={gt("Skill category")}>
                    <SelectValue>
                      {category === null ? gt("All categories") : categories[category]}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={null}>{gt("All categories")}</SelectItem>
                    <SelectItem value="meta">{categories.meta}</SelectItem>
                    <SelectItem value="foundation">{categories.foundation}</SelectItem>
                    <SelectItem value="professional">{categories.professional}</SelectItem>
                    <SelectItem value="execution">{categories.execution}</SelectItem>
                  </SelectContent>
                </Select>
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox checked={includeArchived} onCheckedChange={setIncludeArchived} />
                  {gt("Show archived skills")}
                </label>
              </div>
            ) : null}
            {listError ? (
              <p className="py-4 text-sm text-destructive" role="alert">
                {listError}
              </p>
            ) : (v2Enabled ? catalog.isPending : skills.isPending) ? (
              <div className="flex items-center justify-center py-8">
                <Spinner />
              </div>
            ) : visiblePackages.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                {normalizedQuery || (v2Enabled && category !== null)
                  ? gt("No matching skill packages.")
                  : gt("No skill packages imported yet.")}
              </p>
            ) : (
              <ul className="divide-y divide-border/60">
                {visiblePackages.map((installed) => (
                  <li
                    key={installed.packageId}
                    className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 text-muted-foreground">
                        <PackageIcon className="size-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{installed.name}</div>
                        {installed.description ? (
                          <p className="truncate text-xs text-muted-foreground">
                            {installed.description}
                          </p>
                        ) : null}
                        {installed.source !== undefined ? (
                          <p className="text-xs text-muted-foreground">
                            {installed.source === "directory"
                              ? gt("Local directory")
                              : gt("Unknown source")}
                          </p>
                        ) : null}
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          <T>
                            v<Var>{installed.currentRevision}</Var> ·{" "}
                            <Var>{installed.contentHash.slice(0, 8)}</Var>
                          </T>
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {installed.category !== undefined && installed.category !== null ? (
                        <Badge size="sm" variant="secondary">
                          {categories[installed.category]}
                        </Badge>
                      ) : null}
                      {installed.archived ? (
                        <Badge size="sm" variant="secondary">
                          {gt("Archived")}
                        </Badge>
                      ) : (
                        <>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!canManage || pending !== null}
                            onClick={() =>
                              void exportPackageBundle(installed.packageId, installed.name)
                            }
                          >
                            <DownloadIcon className="size-3.5" />
                            {gt("Export")}
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!canManage || pending !== null}
                            onClick={() =>
                              void archivePackage(
                                installed.packageId,
                                installed.currentRevision,
                                installed.category !== undefined,
                              )
                            }
                          >
                            {gt("Archive")}
                          </Button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </StudioSectionCard>
        </div>
      </div>
    </div>
  );
}
