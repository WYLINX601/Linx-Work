import { HistoryIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";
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
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import type { Row } from "./studioSyncModel";

function useCommandValue() {
  const mf = useMessages();
  return <A,>(result: AtomCommandResult<A, unknown>) => {
    if (result._tag === "Success") return result.value;
    throw new Error(
      (result._tag === "Failure" && thrownErrorMessage(result.cause, mf)) ||
        mf(m("The request failed.")),
    );
  };
}

export function useSkillExport(environmentId: EnvironmentId) {
  const runExport = useAtomCommand(exportSkillBundle, { reportFailure: false });
  const value = useCommandValue();
  return async (packageId: string, name: string) => {
    const bundle = value(await runExport({ environmentId, input: { packageId } }));
    if (!bundle) return;
    const url = URL.createObjectURL(new Blob([bundle.bundleJson], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name.replace(/[^a-z0-9._-]+/gi, "-") + ".linx-skill.json";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
}

type PackageProps = {
  environmentId: EnvironmentId;
  run: (work: () => Promise<void>) => Promise<void>;
};

export type NewSkillMode = "create" | "directory" | "bundle";
export function NewSkillPanel({
  initialMode,
  environmentId,
  run,
  onImported,
  children,
}: PackageProps & {
  initialMode: NewSkillMode;
  onImported: () => Promise<void>;
  children: ReactNode;
}) {
  const gt = useGT();
  const mf = useMessages();
  const [mode, setMode] = useState<string>(initialMode);
  const [path, setPath] = useState("");
  const [file, setFile] = useState<File>();
  const fromDirectory = useAtomCommand(importSkill, { reportFailure: false });
  const fromBundle = useAtomCommand(importSkillBundle, { reportFailure: false });
  const value = useCommandValue();
  return (
    <>
      <div className="flex flex-wrap gap-1 border-b pb-3">
        {Object.entries({
          create: gt("Create"),
          directory: gt("Local directory"),
          bundle: gt("Portable skill bundle"),
        }).map(([id, label]) => (
          <Button
            type="button"
            key={id}
            size="sm"
            variant={mode === id ? "secondary" : "ghost"}
            aria-pressed={mode === id}
            onClick={() => setMode(id)}
          >
            {label}
          </Button>
        ))}
      </div>
      <div hidden={mode !== "create"} className="space-y-3">
        {children}
      </div>
      <form
        hidden={mode !== "directory"}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!path.trim()) return;
          void run(async () => {
            value(await fromDirectory({ environmentId, input: { path: path.trim() } }));
            await onImported();
          });
        }}
      >
        <label className="block space-y-2">
          {gt("Skill package directory")}
          <Input
            placeholder={gt("/path/to/skill-package")}
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
        </label>
        <p className="text-xs text-muted-foreground">
          {gt(
            "Provide an absolute directory path on the target environment. A standard SKILL.md directory without linx-skill.json imports with category unset.",
          )}
        </p>
        <Button type="submit" size="sm" disabled={!path.trim()}>
          {gt("Import")}
        </Button>
      </form>
      <form
        hidden={mode !== "bundle"}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!file) return;
          void run(async () => {
            if (file.size > 12 * 1024 * 1024)
              throw new Error(mf(m("Choose a Linx skill bundle no larger than 12 MiB.")));
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = "";
            for (const byte of bytes) binary += String.fromCharCode(byte);
            value(await fromBundle({ environmentId, input: { base64: btoa(binary) } }));
            await onImported();
          });
        }}
      >
        <Input
          type="file"
          accept="application/json,.json"
          aria-label={gt("Linx skill bundle")}
          onChange={(e) => setFile(e.target.files?.[0])}
        />
        <Button type="submit" size="sm" disabled={!file}>
          {gt("Import bundle")}
        </Button>
      </form>
    </>
  );
}

export function SkillPackageHistory({
  environmentId,
  rows,
  run,
  canManage,
  exportPackage,
}: PackageProps & {
  rows: Row[];
  canManage: boolean;
  exportPackage: ReturnType<typeof useSkillExport>;
}) {
  const gt = useGT();
  const value = useCommandValue();
  const [query, setQuery] = useState("");
  const v2 =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .linxStudioV2 === true;
  const legacy = useEnvironmentQuery(v2 ? null : linxSkillPackages({ environmentId, input: {} }));
  const catalog = useEnvironmentQuery(
    v2
      ? linxSkillCatalog({
          environmentId,
          input: { query: query.trim().slice(0, 256), includeArchived: true },
        })
      : null,
  );
  const list = v2 ? catalog : legacy;
  const archive = useAtomCommand(archiveSkill, { reportFailure: false });
  const active = new Set(rows.map((row) => row.activePackageId));
  const packages = (
    v2
      ? (catalog.data ?? []).map(({ ref, name, archived }) => ({
          packageId: ref.packageId,
          name,
          archived,
          currentRevision: ref.revision,
          contentHash: ref.contentHash,
        }))
      : (legacy.data ?? []).filter((pkg) =>
          pkg.name.toLowerCase().includes(query.trim().toLowerCase()),
        )
  ).filter((pkg) => !active.has(pkg.packageId));
  return (
    <>
      <Input
        aria-label={gt("Search skills")}
        placeholder={gt("Search skills")}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {list.error ? (
        <p role="alert">{list.error}</p>
      ) : list.isPending ? (
        <Spinner />
      ) : !packages.length ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">
          <HistoryIcon className="size-6 opacity-60" />
          {gt("No matching skill packages.")}
        </div>
      ) : (
        <ul className="divide-y rounded-xl border px-3">
          {packages.map((pkg) => (
            <li key={pkg.packageId} className="flex items-center gap-2 py-3">
              <div className="min-w-0 flex-1">
                <div className="truncate">{pkg.name}</div>
                <div className="text-xs text-muted-foreground">{`v${pkg.currentRevision} · ${pkg.contentHash.slice(0, 8)}`}</div>
              </div>
              {pkg.archived ? (
                <Badge size="sm" variant="secondary">
                  {gt("Archived")}
                </Badge>
              ) : (
                <>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canManage}
                    onClick={() => void run(() => exportPackage(pkg.packageId, pkg.name))}
                  >
                    {gt("Export")}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canManage}
                    onClick={() =>
                      void run(async () => {
                        value(
                          await archive({
                            environmentId,
                            input: {
                              packageId: pkg.packageId,
                              expectedRevision: pkg.currentRevision,
                              ...(v2 ? { schemaVersion: 2 } : {}),
                            },
                          }),
                        );
                        list.refresh();
                      })
                    }
                  >
                    {gt("Archive")}
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
