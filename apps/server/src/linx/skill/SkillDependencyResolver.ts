// @effect-diagnostics nodeBuiltinImport:off - canonical assembly hashing uses SHA-256 synchronously.
import * as NodeCrypto from "node:crypto";

import { type LinxSkillAssembly, LinxSkillRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class LinxSkillResolutionError extends Schema.TaggedError<
  LinxSkillResolutionError,
  { readonly brand: unique symbol }
>()("LinxSkillResolutionError", {
  reason: Schema.Literals([
    "missing",
    "archived",
    "integrity",
    "cycle",
    "conflict",
    "limit",
    "invalid-ref",
  ]),
  path: Schema.Array(LinxSkillRef),
  rootIndex: Schema.optionalKey(Schema.Int),
  conflictingPath: Schema.optionalKey(Schema.Array(LinxSkillRef)),
  limit: Schema.optionalKey(Schema.Literals(["depth", "nodes", "edges"])),
}) {
  override get message(): string {
    return `Skill assembly resolution failed (${this.limit ?? this.reason}).`;
  }
}

const MAX_DEPTH = 8;
const MAX_NODES = 512;
const MAX_EDGES = 4096;

type LoadedSkill = {
  readonly name: string;
  readonly dependencies: ReadonlyArray<LinxSkillRef>;
};

type SkillLookup = LoadedSkill | "missing" | "archived" | "integrity";
type SkillPath = ReadonlyArray<LinxSkillRef>;
type SkillEdge = readonly [LinxSkillRef, LinxSkillRef];

export const skillRefTuple = ({ packageId, revision, contentHash }: LinxSkillRef) =>
  [packageId, revision, contentHash] as const;
const refKey = (ref: LinxSkillRef) => JSON.stringify(skillRefTuple(ref));
const compareUtf8 = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));
const compareRefs = (left: LinxSkillRef, right: LinxSkillRef) =>
  compareUtf8(left.packageId, right.packageId) ||
  left.revision - right.revision ||
  compareUtf8(left.contentHash, right.contentHash);
const isSkillRef = Schema.is(LinxSkillRef);

export const canonicalSkillRefs = (refs: ReadonlyArray<LinxSkillRef>) =>
  [
    ...new Map(
      refs.map(({ packageId, revision, contentHash }) => {
        const ref = { packageId, revision, contentHash };
        return [refKey(ref), ref] as const;
      }),
    ).values(),
  ].sort(compareRefs);

const assemble = (
  roots: ReadonlyArray<LinxSkillRef>,
  nodes: ReadonlyArray<LinxSkillRef>,
  edges: ReadonlyArray<SkillEdge>,
): LinxSkillAssembly => {
  const assemblyJson = JSON.stringify([
    2,
    roots.map(skillRefTuple),
    nodes.map(skillRefTuple),
    edges.map(([parent, child]) => [skillRefTuple(parent), skillRefTuple(child)]),
  ]);
  return {
    schemaVersion: 2,
    roots,
    nodes,
    edges,
    assemblyJson,
    assemblyHash: NodeCrypto.createHash("sha256")
      .update("linx-assembly/2\0")
      .update(assemblyJson)
      .digest("hex"),
  };
};

export const resolveSkillDependencies = Effect.fn("SkillDependencyResolver.resolve")(function* <
  E,
  R,
>(
  inputRoots: ReadonlyArray<LinxSkillRef>,
  load: (ref: LinxSkillRef) => Effect.Effect<SkillLookup, E, R>,
): Effect.fn.Return<LinxSkillAssembly, LinxSkillResolutionError | E, R> {
  const invalidRoot = inputRoots.findIndex((ref) => !isSkillRef(ref));
  if (invalidRoot !== -1) {
    return yield* new LinxSkillResolutionError({
      reason: "invalid-ref",
      path: [],
      rootIndex: invalidRoot,
    });
  }
  const roots = canonicalSkillRefs(inputRoots);
  const edges: SkillEdge[] = [];
  const active = new Set<string>();
  const resolved = new Map<
    string,
    { readonly ref: LinxSkillRef; readonly longestPath: SkillPath }
  >();
  const namePaths = new Map<string, SkillPath>();

  // Share the resolver span across the traversal, which can visit hundreds of nodes.
  const visit = Effect.fnUntraced(function* (
    ref: LinxSkillRef,
    path: SkillPath,
  ): Effect.fn.Return<SkillPath, LinxSkillResolutionError | E, R> {
    const key = refKey(ref);
    if (active.has(key)) {
      return yield* new LinxSkillResolutionError({ reason: "cycle", path });
    }
    if (path.length > MAX_DEPTH + 1) {
      return yield* new LinxSkillResolutionError({ reason: "limit", limit: "depth", path });
    }

    const prior = resolved.get(key);
    if (prior !== undefined) {
      // A shared subtree may be reached through a deeper prefix than the first visit.
      if (path.length + prior.longestPath.length - 1 > MAX_DEPTH + 1) {
        const tooDeep = [...path.slice(0, -1), ...prior.longestPath].slice(0, MAX_DEPTH + 2);
        return yield* new LinxSkillResolutionError({
          reason: "limit",
          limit: "depth",
          path: tooDeep,
        });
      }
      return prior.longestPath;
    }
    if (resolved.size + active.size >= MAX_NODES) {
      return yield* new LinxSkillResolutionError({ reason: "limit", limit: "nodes", path });
    }

    const skill = yield* load(ref);
    if (typeof skill === "string") {
      return yield* new LinxSkillResolutionError({ reason: skill, path });
    }
    const name = skill.name.normalize("NFC").toLowerCase();
    const conflictingPath = namePaths.get(name);
    if (conflictingPath !== undefined) {
      return yield* new LinxSkillResolutionError({ reason: "conflict", path, conflictingPath });
    }
    namePaths.set(name, path);
    active.add(key);

    let longestPath: SkillPath = [ref];
    for (const child of canonicalSkillRefs(skill.dependencies)) {
      const childPath = [...path, child];
      if (edges.length >= MAX_EDGES) {
        return yield* new LinxSkillResolutionError({
          reason: "limit",
          limit: "edges",
          path: childPath,
        });
      }
      edges.push([ref, child]);
      const suffix = yield* visit(child, childPath);
      if (suffix.length + 1 > longestPath.length) {
        longestPath = [ref, ...suffix];
      }
    }

    active.delete(key);
    resolved.set(key, { ref, longestPath });
    return longestPath;
  });

  for (const root of roots) {
    yield* visit(root, [root]);
  }
  const nodes = [...resolved.values()].map(({ ref }) => ref).sort(compareRefs);
  edges.sort(
    ([leftParent, leftChild], [rightParent, rightChild]) =>
      compareRefs(leftParent, rightParent) || compareRefs(leftChild, rightChild),
  );
  return assemble(roots, nodes, edges);
});
