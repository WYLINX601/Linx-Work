// @effect-diagnostics-next-line nodeBuiltinImport:off - Discovery distinguishes missing roots from other native directory errors.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Use native path semantics alongside the Node filesystem operations.
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import type { LinxSkillImportPreview } from "@t3tools/contracts";
import {
  digestFiles,
  logicalKey,
  resolveSkillRoot,
  slugify,
} from "./UnifiedSkillDirectoryService.ts";

type Source = { agentId: string; path: string; scope: string; importOnly?: boolean };
type Ref = { packageId: string; revision: number; contentHash: string };
type Candidate = {
  name: string;
  version: string;
  logicalNameKey: string;
  description?: string | undefined;
  dirDigest: string;
  path: string;
  sources: Source[];
  existingRef?: Ref;
  conflict?: boolean;
};
export const discoverLocal = Effect.fn("Skills.discoverLocal")(function* <E>(
  input: { skillDirs?: Source[]; includeProjectDirs?: string[] },
  root: string,
  active: ReadonlyArray<{
    logical_name_key: string;
    dir_digest: string;
    active_package_id: string;
    active_revision: number;
    active_content_hash: string;
  }>,
  scan: (dir: string) => Effect.Effect<
    {
      preview: LinxSkillImportPreview;
      files: ReadonlyArray<{ path: string; bytes: Uint8Array; sha256: string }>;
    },
    E
  >,
) {
  const managed = yield* Effect.promise(() =>
    NodeFSP.realpath(root).catch(() => NodePath.resolve(root)),
  );
  const roots: Source[] = [
    ...(input.skillDirs ?? []).map((d) => ({ ...d, scope: "global" })),
    {
      agentId: "common",
      scope: "common",
      path: NodePath.join(NodeOS.homedir(), ".agents", "skills"),
    },
    ...(input.includeProjectDirs ?? []).map((path) => ({
      agentId: "project",
      scope: "project",
      path,
    })),
  ];
  const warnings: { path: string; error: string }[] = [];
  const grouped = new Map<string, Candidate>();
  for (const source of roots) {
    const names = yield* Effect.promise(() =>
      NodeFSP.readdir(source.path).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") warnings.push({ path: source.path, error: "unreadable" });
        return [];
      }),
    );
    yield* Effect.forEach(
      names,
      (name) =>
        Effect.gen(function* () {
          const dir = NodePath.join(source.path, name);
          if (name === ".system") {
            warnings.push({ path: dir, error: "system" });
            return;
          }
          const result = yield* Effect.result(
            Effect.gen(function* () {
              const canonical = yield* Effect.tryPromise({
                try: () => resolveSkillRoot(dir),
                catch: (cause) => ({
                  category: cause instanceof Error ? cause.message : "invalid skill root",
                }),
              });
              if (canonical === managed || canonical.startsWith(managed + NodePath.sep)) return;
              return { ...(yield* scan(canonical)), canonical };
            }),
          );
          if (result._tag === "Failure") {
            const e = result.failure as {
              location?: string;
              category?: string;
              dependencyId?: string;
              message?: string;
            };
            warnings.push({
              path: dir,
              error: [e.location ?? e.dependencyId, e.category ?? e.message ?? "invalid package"]
                .filter(Boolean)
                .join(": "),
            });
            return;
          }
          if (!result.success) return;
          const { preview, files } = result.success;
          const key = logicalKey(preview.name);
          const digest = digestFiles(files.map((f) => ({ ...f, bytes: f.bytes.length })));
          const existing = active.find((a) => a.logical_name_key === key);
          if (existing?.dir_digest === digest) return;
          const id = digest + ":" + key;
          const candidate: Candidate = grouped.get(id) ?? {
            path: dir,
            name: preview.name,
            logicalNameKey: key,
            version: preview.version,
            description: preview.description,
            dirDigest: digest,
            sources: [],
            ...(existing
              ? {
                  existingRef: {
                    packageId: existing.active_package_id,
                    revision: existing.active_revision,
                    contentHash: existing.active_content_hash,
                  },
                  conflict: true,
                }
              : {}),
          };
          // Never replace an existing link (e.g. CC Switch) or another directory
          // merely because its manifest has the same logical name.
          const importOnly =
            source.scope === "project" ||
            result.success.canonical !== dir ||
            name !== slugify(key) ||
            source.importOnly;
          candidate.sources.push({ ...source, path: dir, ...(importOnly && { importOnly: true }) });
          grouped.set(id, candidate);
        }),
      { concurrency: 6, discard: true },
    );
  }
  const groups = [...grouped.values()].sort((a, b) => a.path.localeCompare(b.path));
  return { groups, warnings };
});
