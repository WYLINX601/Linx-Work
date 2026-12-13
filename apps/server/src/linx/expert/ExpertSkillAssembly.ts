import {
  type LinxExpertSkillPreview,
  type LinxSkillAssembly,
  type LinxSkillCatalogEntry,
  LinxSkillRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { LinxSkillIntegrityError, LinxStorageError } from "../persistence/Errors.ts";
import type { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import {
  canonicalSkillRefs,
  skillAssemblyHash,
  skillRefTuple,
} from "../skill/SkillDependencyResolver.ts";
import type { SkillPackageService } from "../skill/SkillPackageService.ts";

const FrozenRef = Schema.Tuple([
  LinxSkillRef.fields.packageId,
  LinxSkillRef.fields.revision,
  LinxSkillRef.fields.contentHash,
]);
const decodeLock = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.Literal(2),
      Schema.Array(FrozenRef),
      Schema.Array(FrozenRef),
      Schema.Array(Schema.Tuple([FrozenRef, FrozenRef])),
    ]),
  ),
);

const refKey = (ref: LinxSkillRef) => JSON.stringify(skillRefTuple(ref));
const logicalName = (name: string) => name.normalize("NFC").toLowerCase();

const selectLock = Effect.fn("ExpertSkillAssembly.selectLock")(function* (
  sql: LinxSqlClient["Service"],
  hash: string,
) {
  const [row] = yield* sql<{ readonly assembly_json: string }>`
    SELECT assembly_json FROM skill_assembly_locks WHERE assembly_hash = ${hash}
  `;
  return row?.assembly_json;
});

export const readExpertAssembly = Effect.fn("ExpertSkillAssembly.read")(function* (
  sql: LinxSqlClient["Service"],
  hash: string,
) {
  const json = yield* selectLock(sql, hash);
  if (json === undefined || skillAssemblyHash(json) !== hash) {
    return yield* new LinxStorageError({
      operation: "read",
      entity: "skill_assembly_locks",
      category: "missing-or-invalid-assembly",
    });
  }
  const [, roots, nodes, edges] = yield* decodeLock(json).pipe(
    Effect.mapError(
      () =>
        new LinxStorageError({
          operation: "read",
          entity: "skill_assembly_locks",
          category: "invalid-assembly",
        }),
    ),
  );
  return {
    assemblyHash: hash,
    assemblyJson: json,
    roots: roots.map(([packageId, revision, contentHash]) => ({
      packageId,
      revision,
      contentHash,
    })),
    nodes: nodes.map(([packageId, revision, contentHash]) => ({
      packageId,
      revision,
      contentHash,
    })),
    edges: edges.map(
      ([parent, child]) =>
        [
          { packageId: parent[0], revision: parent[1], contentHash: parent[2] },
          { packageId: child[0], revision: child[1], contentHash: child[2] },
        ] as const,
    ),
  };
});

export const readExpertAssemblyNodes = (sql: LinxSqlClient["Service"], hash: string) =>
  readExpertAssembly(sql, hash).pipe(Effect.map(({ nodes }) => nodes));

export const freezeExpertAssembly = Effect.fn("ExpertSkillAssembly.freeze")(function* (
  sql: LinxSqlClient["Service"],
  assembly: LinxSkillAssembly,
) {
  const { assemblyHash, assemblyJson } = assembly;
  if (skillAssemblyHash(assemblyJson) !== assemblyHash) {
    return yield* new LinxStorageError({
      operation: "write",
      entity: "skill_assembly_locks",
      category: "invalid-assembly",
    });
  }
  yield* sql`
    INSERT INTO skill_assembly_locks (assembly_hash, assembly_json)
    VALUES (${assemblyHash}, ${assemblyJson})
    ON CONFLICT(assembly_hash) DO NOTHING
  `;
  if ((yield* selectLock(sql, assemblyHash)) !== assemblyJson) {
    return yield* new LinxStorageError({
      operation: "write",
      entity: "skill_assembly_locks",
      category: "assembly-content-conflict",
    });
  }
});

export const previewExpertSkills = Effect.fn("ExpertSkillAssembly.preview")(function* (
  skills: SkillPackageService["Service"],
  roots: ReadonlyArray<LinxSkillRef>,
  previous: ReadonlyArray<LinxSkillRef>,
  baseRevision: number | null,
) {
  const assembly = yield* skills.resolveV2Assembly(roots);
  const previousRefs = canonicalSkillRefs(previous);
  const previousKeys = new Set(previousRefs.map(refKey));
  const nodeKeys = new Set(assembly.nodes.map(refKey));
  const rootKeys = new Set(assembly.roots.map(refKey));
  const dependencyKeys = new Set(assembly.edges.map(([, child]) => refKey(child)));
  const removedRefs = previousRefs.filter((ref) => !nodeKeys.has(refKey(ref)));

  const indirect: LinxSkillRef[] = [];
  const transitiveMeta: LinxSkillRef[] = [];
  const newEntries: LinxSkillCatalogEntry[] = [];
  for (const ref of assembly.nodes) {
    const key = refKey(ref);
    const isIndirect = !rootKeys.has(key);
    const isDependency = dependencyKeys.has(key);
    const isNew = !previousKeys.has(key);
    if (isIndirect) indirect.push(ref);
    if (!isDependency && !isNew) continue;

    const entry = yield* skills.getByRef(ref);
    if (entry === null) {
      return yield* new LinxSkillIntegrityError({
        packageId: ref.packageId,
        revision: ref.revision,
      });
    }
    if (isDependency && entry.category === "meta") transitiveMeta.push(ref);
    if (isNew) newEntries.push(entry);
  }

  const historicalByName = new Map<string, LinxSkillRef[]>();
  const missingByPackage = new Map<string, LinxSkillRef[]>();
  if (newEntries.length > 0) {
    for (const ref of removedRefs) {
      const history = yield* skills
        .getByRef(ref)
        .pipe(Effect.catchTags({ LinxSkillIntegrityError: () => Effect.succeed(null) }));
      const matches = history === null ? missingByPackage : historicalByName;
      const key = history === null ? ref.packageId : logicalName(history.name);
      const group = matches.get(key);
      if (group === undefined) matches.set(key, [ref]);
      else group.push(ref);
    }
  }

  const added: LinxSkillRef[] = [];
  const replaced = new Set<string>();
  const changed: Array<{ before: LinxSkillRef; after: LinxSkillRef }> = [];
  for (const { ref, name } of newEntries) {
    const before =
      historicalByName.get(logicalName(name))?.shift() ??
      missingByPackage.get(ref.packageId)?.shift();
    if (before === undefined) added.push(ref);
    else {
      replaced.add(refKey(before));
      changed.push({ before, after: ref });
    }
  }

  return {
    assembly,
    indirect,
    transitiveMeta,
    diff: { added, removed: removedRefs.filter((ref) => !replaced.has(refKey(ref))), changed },
    baseRevision,
  } satisfies LinxExpertSkillPreview;
});
