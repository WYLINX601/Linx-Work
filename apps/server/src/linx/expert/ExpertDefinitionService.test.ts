// @effect-diagnostics nodeBuiltinImport:off - fixtures write skill packages on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { LinxSkillRef } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ExpertSnapshotService, layer as expertSnapshotLayer } from "./ExpertSnapshotService.ts";
import { ExpertDefinitionService, layer as definitionLayer } from "./ExpertDefinitionService.ts";
import { layer as linxSqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { LinxResourceStore, layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { SkillPackageService, layer as skillPackageLayer } from "../skill/SkillPackageService.ts";

const makeTempDir = (): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-expert-"));

const writeSkillPackage = (root: string): void => {
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "linx-skill.json"),
    JSON.stringify({ name: "Reviewer", version: "1.0.0", entry: "SKILL.md" }),
  );
  NodeFS.writeFileSync(NodePath.join(root, "SKILL.md"), "# Reviewer\n");
};

const withServices = <A, E>(
  directory: string,
  run: () => Effect.Effect<
    A,
    E,
    | ExpertDefinitionService
    | ExpertSnapshotService
    | SkillPackageService
    | LinxResourceStore
    | LinxSqlClient
  >,
) => {
  const resourceDir = NodePath.join(directory, "resources");
  NodeFS.mkdirSync(resourceDir, { recursive: true });
  const resources = resourcesLayer(resourceDir);
  const skills = skillPackageLayer.pipe(Layer.provide(resources));
  const definitions = definitionLayer.pipe(
    Layer.provide(skills),
    Layer.provide(expertSnapshotLayer),
    Layer.provide(resources),
  );
  const layer = Layer.mergeAll(definitions, skills, expertSnapshotLayer, resources).pipe(
    Layer.provideMerge(linxSqliteLayer(":memory:")),
    Layer.provide(NodeServices.layer),
  );
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    return yield* run();
  }).pipe(
    Effect.provide(layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
};

const baseInput = {
  title: "Code Reviewer",
  persona: "Review carefully.",
  references: [],
  skillSelection: [],
  mcpGrants: [],
};

it.effect(
  "creates revisions, rejects stale saves, and hides archived experts from selection",
  () => {
    const directory = makeTempDir();
    return withServices(directory, () =>
      Effect.gen(function* () {
        const definitions = yield* ExpertDefinitionService;
        const snapshots = yield* ExpertSnapshotService;

        const first = yield* definitions.save(baseInput);
        assert.equal(first.currentRevision, 1);
        assert.equal(first.archived, false);
        assert.equal((yield* definitions.list()).length, 1);

        const second = yield* definitions.save({
          ...baseInput,
          expertId: first.expertId,
          expectedRevision: 1,
          persona: "Review even more carefully.",
        });
        assert.equal(second.currentRevision, 2);
        assert.notEqual(second.snapshotId, first.snapshotId);
        assert.equal(second.persona, "Review even more carefully.");

        const stale = yield* Effect.flip(
          definitions.save({
            ...baseInput,
            expertId: first.expertId,
            expectedRevision: 1,
            persona: "Stale.",
          }),
        );
        assert.equal(stale._tag, "LinxRevisionConflictError");

        const archived = yield* definitions.archive(first.expertId, 2);
        assert.isTrue(archived.archived);
        assert.equal((yield* snapshots.listLatest()).length, 0);

        const blocked = yield* Effect.flip(
          definitions.save({
            ...baseInput,
            expertId: first.expertId,
            expectedRevision: 2,
          }),
        );
        assert.equal(blocked._tag, "LinxDefinitionArchivedError");
        yield* definitions.assertSelectable(first.expertId).pipe(
          Effect.flip,
          Effect.map((error) => assert.equal(error._tag, "LinxDefinitionArchivedError")),
        );
      }),
    );
  },
);

it.effect("stores a skill selection only when the frozen hash matches", () => {
  const directory = makeTempDir();
  const packageDir = NodePath.join(directory, "package");
  writeSkillPackage(packageDir);
  return withServices(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const definitions = yield* ExpertDefinitionService;
      const installed = yield* skills.importDirectory(packageDir);
      const revision = installed.revisions[0];
      assert.isDefined(revision);

      const saved = yield* definitions.save({
        ...baseInput,
        skillSelection: [revision],
      });
      assert.equal(saved.skillSelection.length, 1);
      const sibling = yield* definitions.save({
        ...baseInput,
        title: "Second reviewer",
        skillSelection: [revision],
      });

      const original = yield* skills.readFile(revision);
      const resources = NodePath.join(directory, "resources", "skill");
      assert.lengthOf(NodeFS.readdirSync(resources, { recursive: true }), 2);
      NodeFS.appendFileSync(NodePath.join(packageDir, "SKILL.md"), "New content.\n");
      const newer = yield* skills.importDirectory(packageDir);
      assert.isDefined(newer.importedRef);
      yield* definitions.save({
        ...baseInput,
        expertId: saved.expertId,
        expectedRevision: saved.currentRevision,
        skillSelection: [newer.importedRef],
      });
      const persistedSibling = yield* definitions.get(sibling.expertId);
      assert.deepEqual(persistedSibling?.skillSelection, sibling.skillSelection);
      assert.deepEqual(yield* skills.readFile(revision), original);

      const error = yield* Effect.flip(
        definitions.save({
          ...baseInput,
          skillSelection: [{ ...revision, contentHash: "c".repeat(64) }],
        }),
      );
      assert.equal(error._tag, "LinxDependencyMissingError");
    }),
  );
});

it.effect("rejects v2 skills in a legacy expert selection before saving", () => {
  const directory = makeTempDir();
  const packageDir = NodePath.join(directory, "reviewer");
  NodeFS.mkdirSync(packageDir);
  NodeFS.writeFileSync(
    NodePath.join(packageDir, "linx-skill.json"),
    JSON.stringify({
      schemaVersion: 2,
      name: "reviewer",
      version: "1.0.0",
      category: "professional",
      entry: "SKILL.md",
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(packageDir, "SKILL.md"),
    "---\nname: reviewer\ndescription: Review the evidence.\n---\n",
  );

  return withServices(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const definitions = yield* ExpertDefinitionService;
      const registered = yield* skills.importDirectory(packageDir);
      assert.isDefined(registered.importedRef);

      const error = yield* Effect.flip(
        definitions.save({ ...baseInput, skillSelection: [registered.importedRef] }),
      );
      assert.equal(error._tag, "LinxDependencyMissingError");
      assert.deepEqual(yield* definitions.list(), []);
    }),
  );
});

it.effect(
  "previews Skill closure changes and freezes only the approved assembly atomically",
  () => {
    const directory = makeTempDir();
    return withServices(directory, () =>
      Effect.gen(function* () {
        const skills = yield* SkillPackageService;
        const definitions = yield* ExpertDefinitionService;
        const snapshots = yield* ExpertSnapshotService;
        const sql = yield* LinxSqlClient;
        const register = Effect.fnUntraced(function* (
          name: string,
          category: "meta" | "professional",
          version: string,
          dependencies: ReadonlyArray<LinxSkillRef> = [],
        ) {
          const root = NodePath.join(directory, name);
          NodeFS.mkdirSync(root, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(root, "linx-skill.json"),
            JSON.stringify({
              schemaVersion: 2,
              name,
              version,
              category,
              entry: "SKILL.md",
              dependencies,
            }),
          );
          NodeFS.writeFileSync(
            NodePath.join(root, "SKILL.md"),
            `---\nname: ${name}\ndescription: Test skill.\n---\n`,
          );
          const { importedRef } = yield* skills.importDirectory(root);
          assert.isDefined(importedRef);
          return importedRef;
        });
        const meta = yield* register("meta-helper", "meta", "1");
        const directMeta = yield* register("direct-meta", "meta", "1");
        const removed = yield* register("removed", "professional", "1");
        const old = yield* register("reviewer", "professional", "1", [meta, removed]);
        const preview = yield* definitions.previewSkills({ skillRoots: [old, directMeta] });
        assert.sameDeepMembers([...preview.indirect], [meta, removed]);
        assert.deepEqual(preview.transitiveMeta, [meta]);
        const overlapping = yield* definitions.previewSkills({
          skillRoots: [old, directMeta, meta],
        });
        assert.deepEqual(overlapping.indirect, [removed]);
        assert.deepEqual(overlapping.transitiveMeta, [meta]);
        assert.sameDeepMembers(
          [...preview.assembly.edges],
          [
            [old, meta],
            [old, removed],
          ],
        );
        assert.deepEqual(yield* sql`SELECT assembly_hash FROM skill_assembly_locks`, []);
        assert.deepEqual(yield* definitions.list(), []);

        const first = yield* definitions.publishSkills({
          ...baseInput,
          skillRoots: [old, directMeta],
          approvedAssemblyHash: preview.assembly.assemblyHash,
        });
        assert.equal(first.assemblyHash, preview.assembly.assemblyHash);
        const initialLock =
          yield* sql`SELECT assembly_hash, assembly_json FROM skill_assembly_locks`;
        assert.deepEqual(initialLock, [
          {
            assembly_hash: preview.assembly.assemblyHash,
            assembly_json: preview.assembly.assemblyJson,
          },
        ]);
        const added = yield* register("added", "professional", "1");
        const newer = yield* register("reviewer", "professional", "2", [meta, added]);

        const update = {
          ...baseInput,
          expertId: first.expertId,
          expectedRevision: first.currentRevision,
          skillRoots: [newer],
        };
        const stale = yield* Effect.flip(
          definitions.publishSkills({
            ...update,
            approvedAssemblyHash: preview.assembly.assemblyHash,
          }),
        );
        assert.equal(stale._tag, "LinxExpertSkillApprovalError");
        if (stale._tag !== "LinxExpertSkillApprovalError")
          throw new Error("Missing updated preview");
        assert.deepEqual(stale.preview.diff.added, [added]);
        assert.sameDeepMembers([...stale.preview.diff.removed], [directMeta, removed]);
        assert.deepEqual(stale.preview.diff.changed, [{ before: old, after: newer }]);

        yield* sql`
        CREATE TRIGGER reject_expert_test_revision BEFORE INSERT ON expert_revisions
        WHEN NEW.revision = 2 BEGIN SELECT RAISE(ABORT, 'test rollback'); END
      `;
        const approved = { ...update, approvedAssemblyHash: stale.preview.assembly.assemblyHash };
        yield* Effect.flip(definitions.publishSkills(approved));
        assert.deepEqual(yield* definitions.get(first.expertId), first);
        assert.deepEqual(
          yield* sql`SELECT assembly_hash, assembly_json FROM skill_assembly_locks`,
          initialLock,
        );
        assert.isNull(yield* snapshots.getByRevision(first.expertId, 2));
        yield* sql`DROP TRIGGER reject_expert_test_revision`;

        const publications = yield* Effect.all(
          [
            Effect.result(definitions.publishSkills(approved)),
            Effect.result(definitions.publishSkills(approved)),
          ],
          { concurrency: 2 },
        );
        const accepted = publications.filter((result) => result._tag === "Success");
        const [rejected] = publications.filter((result) => result._tag === "Failure");
        assert.lengthOf(accepted, 1);
        assert.equal(rejected?.failure._tag, "LinxExpertSkillApprovalError");
        if (rejected?.failure._tag === "LinxExpertSkillApprovalError") {
          assert.equal(rejected.failure.preview.baseRevision, 2);
          assert.deepEqual(rejected.failure.preview.diff, { added: [], removed: [], changed: [] });
        }
        const next = yield* definitions.get(first.expertId);
        assert.isNotNull(next);
        assert.equal(next.currentRevision, 2);
        assert.equal(next.assemblyHash, approved.approvedAssemblyHash);
        assert.equal(
          (yield* snapshots.getById(first.snapshotId))?.assemblyHash,
          first.assemblyHash,
        );
        const legacyWrite = yield* Effect.flip(
          definitions.save({
            ...baseInput,
            expertId: first.expertId,
            expectedRevision: 2,
          }),
        );
        assert.equal(legacyWrite._tag, "LinxSkillInputError");
        yield* Effect.flip(
          snapshots.create({
            ...baseInput,
            expertId: first.expertId,
            revision: 3,
            connectionRevisions: {},
          }),
        );
        assert.isNull(yield* snapshots.getByRevision(first.expertId, 3));

        yield* skills.archive(meta.packageId, meta.revision, 2);
        const blocked = yield* Effect.flip(
          definitions.publishSkills({
            ...approved,
            expectedRevision: 2,
          }),
        );
        assert.deepInclude(blocked, { reason: "archived", path: [newer, meta] });
        assert.deepEqual(yield* definitions.get(first.expertId), next);
      }),
    );
  },
);

it.effect("stores references only when the resource hash resolves", () => {
  const directory = makeTempDir();
  return withServices(directory, () =>
    Effect.gen(function* () {
      const resources = yield* LinxResourceStore;
      const definitions = yield* ExpertDefinitionService;
      const bytes = new TextEncoder().encode("reference body");
      const stored = yield* resources.put({ kind: "expert", bytes });

      const saved = yield* definitions.save({
        ...baseInput,
        references: [{ name: "body", relativePath: stored.relativePath, sha256: stored.sha256 }],
      });
      assert.equal(saved.references[0]?.relativePath, stored.relativePath);

      const error = yield* Effect.flip(
        definitions.save({
          ...baseInput,
          references: [{ name: "body", relativePath: stored.relativePath, sha256: "d".repeat(64) }],
        }),
      );
      assert.equal(error._tag, "LinxDependencyMissingError");
    }),
  );
});

it.effect("stores icons outside snapshot hashes and applies omitted/null save semantics", () => {
  const directory = makeTempDir();
  return withServices(directory, () =>
    Effect.gen(function* () {
      const resources = yield* LinxResourceStore;
      const definitions = yield* ExpertDefinitionService;
      const stored = yield* resources.put({
        kind: "avatars",
        bytes: new TextEncoder().encode("avatar bytes"),
        extension: "png",
      });
      const icon = { kind: "image" as const, assetPath: stored.relativePath };

      const first = yield* definitions.save({ ...baseInput, icon });
      assert.deepEqual(first.icon, icon);

      // Re-saving without `icon` keeps it and leaves the frozen snapshot content untouched.
      const second = yield* definitions.save({
        ...baseInput,
        expertId: first.expertId,
        expectedRevision: 1,
        persona: first.persona,
      });
      assert.deepEqual(second.icon, icon);
      assert.equal(second.contentHash, first.contentHash);
      assert.notEqual(second.snapshotId, first.snapshotId);

      const cleared = yield* definitions.save({
        ...baseInput,
        expertId: first.expertId,
        expectedRevision: 2,
        icon: null,
      });
      assert.equal(cleared.icon, null);

      const dangling = yield* Effect.flip(
        definitions.save({
          ...baseInput,
          expertId: first.expertId,
          expectedRevision: 3,
          icon: { kind: "image", assetPath: `avatars/aa/${"a".repeat(64)}.png` },
        }),
      );
      assert.equal(dangling._tag, "LinxDependencyMissingError");
      assert.equal(
        dangling._tag === "LinxDependencyMissingError" ? dangling.category : null,
        "avatar-missing",
      );
    }),
  );
});

it.effect("reads a corrupted stored icon as unset instead of failing the definition", () => {
  const directory = makeTempDir();
  return withServices(directory, () =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const definitions = yield* ExpertDefinitionService;
      const saved = yield* definitions.save(baseInput);
      yield* sql`
        UPDATE expert_definitions SET icon_json = '{"kind":"from-the-future"}'
        WHERE expert_id = ${saved.expertId}
      `;
      const read = yield* definitions.get(saved.expertId);
      assert.equal(read?.icon, null);
      assert.equal((yield* definitions.list())[0]?.icon, null);
    }),
  );
});

it.effect("still saves other fields when the stored avatar file is gone", () => {
  const directory = makeTempDir();
  return withServices(directory, () =>
    Effect.gen(function* () {
      const resources = yield* LinxResourceStore;
      const definitions = yield* ExpertDefinitionService;
      const stored = yield* resources.put({
        kind: "avatars",
        bytes: new TextEncoder().encode("avatar bytes"),
        extension: "png",
      });
      const icon = { kind: "image" as const, assetPath: stored.relativePath };
      const first = yield* definitions.save({ ...baseInput, icon });

      NodeFS.rmSync(NodePath.join(directory, "resources", stored.relativePath));
      const renamed = yield* definitions.save({
        ...baseInput,
        expertId: first.expertId,
        expectedRevision: 1,
        title: "Renamed",
        icon,
      });
      assert.equal(renamed.title, "Renamed");

      // Choosing a different missing image is still rejected.
      const rejected = yield* Effect.flip(
        definitions.save({
          ...baseInput,
          expertId: first.expertId,
          expectedRevision: 2,
          icon: { kind: "image", assetPath: `avatars/bb/${"b".repeat(64)}.png` },
        }),
      );
      assert.equal(rejected._tag, "LinxDependencyMissingError");
    }),
  );
});

it.effect("reads identity metadata without the current revision snapshot", () => {
  const directory = makeTempDir();
  return withServices(directory, () =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const definitions = yield* ExpertDefinitionService;
      const saved = yield* definitions.save(baseInput);
      yield* sql`DELETE FROM expert_revisions WHERE expert_id = ${saved.expertId}`;

      const identity = yield* definitions.identity(saved.expertId);
      assert.equal(identity?.title, baseInput.title);
      const broken = yield* Effect.flip(definitions.get(saved.expertId));
      assert.equal(broken._tag, "LinxStorageError");
    }),
  );
});

it.effect("rejects inconsistent MCP grants", () => {
  const directory = makeTempDir();
  return withServices(directory, () =>
    Effect.gen(function* () {
      const definitions = yield* ExpertDefinitionService;
      const error = yield* Effect.flip(
        definitions.save({
          ...baseInput,
          mcpGrants: [
            { connectionId: "mcp-1", revision: 1, tools: ["search"] },
            { connectionId: "mcp-1", revision: 2, tools: ["read"] },
          ],
        }),
      );
      assert.equal(error._tag, "LinxDependencyMissingError");
    }),
  );
});
