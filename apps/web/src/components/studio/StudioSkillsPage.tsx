import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { PackageIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { archiveSkill, importSkill, linxSkillPackages } from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { StudioPermissionNotice, StudioSectionCard, StudioViewHeader } from "./StudioShellChrome";

export function StudioSkillsPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const mf = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const skills = useEnvironmentQuery(linxSkillPackages({ environmentId, input: {} }));

  const [skillPath, setSkillPath] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runImport = useAtomCommand(importSkill, { reportFailure: false });
  const runArchiveSkill = useAtomCommand(archiveSkill, { reportFailure: false });

  const errorText = (result: AtomCommandResult<unknown, unknown> | null): string | null => {
    if (result?._tag !== "Failure") return null;
    return thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed."));
  };

  const packages = skills.data ?? [];
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visiblePackages = packages.filter((pkg) => {
    if (!normalizedQuery) return true;
    return pkg.name.toLocaleLowerCase().includes(normalizedQuery);
  });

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
    skills.refresh();
  };

  const archivePackage = async (packageId: string, expectedRevision: number) => {
    if (!canManage || pending !== null) return;
    setPending(`archive:${packageId}`);
    setError(null);
    const result = await runArchiveSkill({
      environmentId,
      input: { packageId, expectedRevision },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    skills.refresh();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("Skills")}
        description={gt(
          "Import a directory containing linx-skill.json. Files are hashed and stored read-only.",
        )}
      />
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto w-full max-w-4xl space-y-5">
          {!canManage ? <StudioPermissionNotice /> : null}

          <StudioSectionCard
            title={gt("Import local skill package")}
            description={gt(
              "Provide an absolute directory path on the target environment containing linx-skill.json.",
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
            title={gt("Imported skill packages")}
            description={gt(
              "Archiving hides a skill package from new expert revisions while existing frozen snapshots stay intact.",
            )}
            headerRight={
              packages.length > 0 ? (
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
            {skills.isPending ? (
              <div className="flex items-center justify-center py-8">
                <Spinner />
              </div>
            ) : visiblePackages.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">
                {normalizedQuery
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
                        <div className="truncate font-mono text-xs text-muted-foreground">
                          <T>
                            v<Var>{installed.currentRevision}</Var> ·{" "}
                            <Var>{installed.contentHash.slice(0, 8)}</Var>
                          </T>
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {installed.archived ? (
                        <Badge size="sm" variant="secondary">
                          {gt("Archived")}
                        </Badge>
                      ) : (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={!canManage || pending !== null}
                          onClick={() =>
                            void archivePackage(installed.packageId, installed.currentRevision)
                          }
                        >
                          {gt("Archive")}
                        </Button>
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
