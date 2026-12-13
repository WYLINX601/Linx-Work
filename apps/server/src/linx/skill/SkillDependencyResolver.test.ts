import type { LinxSkillRef } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolveSkillDependencies } from "./SkillDependencyResolver.ts";

const vectorRef = (digit: string): LinxSkillRef => ({
  packageId: `skill_${digit.repeat(24)}`,
  revision: 1,
  contentHash: digit.repeat(64),
});

const numberedRef = (id: number): LinxSkillRef => {
  const hex = id.toString(16);
  return {
    packageId: `skill_${hex.padStart(24, "0")}`,
    revision: 1,
    contentHash: hex.padStart(64, "0"),
  };
};

type Fixture = readonly [ref: LinxSkillRef, dependencies: ReadonlyArray<LinxSkillRef>];

const fixtureLoader = (rows: ReadonlyArray<Fixture>) => {
  const dependenciesById = new Map(
    rows.map(([ref, dependencies]) => [ref.packageId, dependencies]),
  );
  return (ref: LinxSkillRef) => {
    const dependencies = dependenciesById.get(ref.packageId);
    return Effect.succeed(
      dependencies === undefined ? ("missing" as const) : { name: ref.packageId, dependencies },
    );
  };
};

it.effect("matches the empty and diamond assembly vectors and reuses pinned nodes", () =>
  Effect.gen(function* () {
    const a = vectorRef("a");
    const b = vectorRef("b");
    const c = vectorRef("c");
    const d = vectorRef("d");
    const fixtures = fixtureLoader([
      [a, [c, b, b]],
      [b, [d]],
      [c, [d]],
      [d, []],
    ]);
    const loads: LinxSkillRef[] = [];
    const load = (ref: LinxSkillRef) => {
      loads.push(ref);
      return fixtures(ref);
    };

    const empty = yield* resolveSkillDependencies([], load);
    assert.equal(empty.assemblyJson, "[2,[],[],[]]");
    assert.equal(
      empty.assemblyHash,
      "2a8cda2d583841aae2bb54a580932a5610f2413ddbbff4e6c2605d3e46ffe2b4",
    );

    const rootWithMetadata = { ...a, name: "display label" };
    const diamond = yield* resolveSkillDependencies([a, rootWithMetadata], load);
    assert.equal(
      diamond.assemblyHash,
      "8af17411e236bcdb7b901db81e4549489cbae875bb330130ac7a59a85ab575e0",
    );
    assert.deepEqual(diamond.roots, [a]);
    assert.deepEqual(diamond.nodes, [a, b, c, d]);
    assert.deepEqual(diamond.edges, [
      [a, b],
      [a, c],
      [b, d],
      [c, d],
    ]);
    assert.deepEqual(loads, [a, b, d, c]);

    const multipleRoots = yield* resolveSkillDependencies([d, a, a], fixtures);
    assert.deepEqual(multipleRoots, yield* resolveSkillDependencies([a, d], fixtures));
    assert.deepEqual(multipleRoots.roots, [a, d]);
    assert.deepEqual(multipleRoots.edges, diamond.edges);
  }),
);

it.effect("locates lookup and cycle failures from the root", () =>
  Effect.gen(function* () {
    const a = vectorRef("a");
    const b = vectorRef("b");
    const c = vectorRef("c");
    const invalid = yield* Effect.flip(
      resolveSkillDependencies([a, { ...b, revision: 0 }], () =>
        Effect.die("Invalid roots must fail before reading the registry."),
      ),
    );
    assert.equal(invalid.reason, "invalid-ref");
    assert.equal(invalid.rootIndex, 1);
    assert.deepEqual(invalid.path, []);

    const fixtures = fixtureLoader([
      [a, [b]],
      [b, [c]],
    ]);
    for (const reason of ["missing", "archived", "integrity"] as const) {
      const error = yield* Effect.flip(
        resolveSkillDependencies([a], (ref) =>
          ref.packageId === c.packageId ? Effect.succeed(reason) : fixtures(ref),
        ),
      );
      assert.equal(error.reason, reason);
      assert.deepEqual(error.path, [a, b, c]);
    }

    const cycle = yield* Effect.flip(
      resolveSkillDependencies(
        [a],
        fixtureLoader([
          [a, [b]],
          [b, [c]],
          [c, [b]],
        ]),
      ),
    );
    assert.equal(cycle.reason, "cycle");
    assert.deepEqual(cycle.path, [a, b, c, b]);
  }),
);

it.effect("reports both root paths for different refs with the same logical name", () =>
  Effect.gen(function* () {
    const a = vectorRef("a");
    const b = vectorRef("b");
    const c = vectorRef("c");
    const d = vectorRef("d");
    const d2 = { ...d, revision: 2, contentHash: "e".repeat(64) };
    const fixtures = fixtureLoader([
      [a, [c, b]],
      [b, [d]],
      [c, [d2]],
    ]);
    const error = yield* Effect.flip(
      resolveSkillDependencies([a], (ref) =>
        ref.packageId === d.packageId
          ? Effect.succeed({ name: ref.revision === 1 ? "CAFE\u0301" : "café", dependencies: [] })
          : fixtures(ref),
      ),
    );
    assert.equal(error.reason, "conflict");
    assert.deepEqual(error.path, [a, c, d2]);
    assert.deepEqual(error.conflictingPath, [a, b, d]);
  }),
);

it.effect("enforces the longest depth when a shared suffix was resolved by a shorter route", () =>
  Effect.gen(function* () {
    const start = numberedRef(0);
    const chain = Array.from({ length: 8 }, (_, index) => numberedRef(index + 2));
    const [shared] = chain;
    assert.isDefined(shared);
    const chainRows: Fixture[] = chain.map((ref, index) => [
      ref,
      chain.slice(index + 1, index + 2),
    ]);
    const shallow = fixtureLoader([[start, [shared]], ...chainRows]);
    assert.lengthOf((yield* resolveSkillDependencies([start], shallow)).nodes, 9);

    // The root visits the shorter prefix first because its shared child sorts earlier.
    const laterPrefix = numberedRef(10);
    const deep = fixtureLoader([
      [start, [laterPrefix, shared]],
      [laterPrefix, [shared]],
      ...chainRows,
    ]);
    const error = yield* Effect.flip(resolveSkillDependencies([start], deep));
    assert.equal(error.reason, "limit");
    assert.equal(error.limit, "depth");
    assert.deepEqual(error.path, [start, laterPrefix, ...chain]);
  }),
);

it.effect("accepts 512 unique nodes and rejects the 513th without loading it", () =>
  Effect.gen(function* () {
    const roots = Array.from({ length: 513 }, (_, index) => numberedRef(index));
    const load = (ref: LinxSkillRef) => Effect.succeed({ name: ref.packageId, dependencies: [] });
    const [first] = roots;
    assert.isDefined(first);
    const accepted = yield* resolveSkillDependencies([...roots.slice(0, 512), first], load);
    assert.lengthOf(accepted.nodes, 512);
    const error = yield* Effect.flip(
      resolveSkillDependencies(roots, (ref) => {
        assert.notDeepEqual(ref, roots.at(-1));
        return load(ref);
      }),
    );
    assert.equal(error.limit, "nodes");
    assert.deepEqual(error.path, roots.slice(-1));
  }),
);

it.effect("counts distinct edges toward the 4096 limit", () =>
  Effect.gen(function* () {
    const roots = Array.from({ length: 65 }, (_, index) => numberedRef(index));
    const children = Array.from({ length: 64 }, (_, index) => numberedRef(index + 65));
    const [firstChild] = children;
    assert.isDefined(firstChild);
    const load = fixtureLoader([
      ...roots.map(
        (ref, index) => [ref, index < 64 ? [...children, ...children] : [firstChild]] as const,
      ),
      ...children.map((ref) => [ref, []] as const),
    ]);

    const accepted = yield* resolveSkillDependencies(roots.slice(0, 64), load);
    assert.lengthOf(accepted.edges, 4096);
    const error = yield* Effect.flip(resolveSkillDependencies(roots, load));
    assert.equal(error.limit, "edges");
    assert.deepEqual(error.path, [...roots.slice(-1), firstChild]);
  }),
);
