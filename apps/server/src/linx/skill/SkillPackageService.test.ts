// @effect-diagnostics nodeBuiltinImport:off - fixtures write skill packages on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { LinxSkillCatalogEntry, type LinxSkillRef } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { vi } from "vite-plus/test";
import { ServerConfig } from "../../config.ts";
import { freezeExpertAssembly } from "../expert/ExpertSkillAssembly.ts";
import { LinxSqlClient, layer as linxSqliteLayer } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { SkillPackageService, layer as skillPackageLayer } from "./SkillPackageService.ts";

const encodeCatalogEntry = Schema.encodeSync(LinxSkillCatalogEntry);

const makeTempDir = (prefix: string): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));

const writePackage = (
  root: string,
  options: {
    readonly manifest?: Record<string, unknown>;
    readonly files: Record<string, string | Uint8Array>;
  },
): void => {
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "linx-skill.json"),
    JSON.stringify({
      name: "Reviewer",
      version: "1.0.0",
      entry: "SKILL.md",
      ...options.manifest,
    }),
  );
  for (const [path, contents] of Object.entries(options.files)) {
    const absolute = NodePath.join(root, path);
    NodeFS.mkdirSync(NodePath.dirname(absolute), { recursive: true });
    NodeFS.writeFileSync(absolute, contents);
  }
};

const withService = <A, E>(
  directory: string,
  run: () => Effect.Effect<A, E, SkillPackageService | LinxSqlClient>,
  configured = false,
) => {
  const resourceDir = NodePath.join(directory, "resources");
  NodeFS.mkdirSync(resourceDir, { recursive: true });
  const resources = resourcesLayer(resourceDir);
  const layer = Layer.merge(skillPackageLayer.pipe(Layer.provide(resources)), resources).pipe(
    Layer.provide(configured ? ServerConfig.layerTest(directory, directory) : Layer.empty),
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

it.effect(
  "imports a skill package, records one immutable revision, and re-imports idempotently",
  () => {
    const directory = makeTempDir("linx-skill-");
    const packageDir = NodePath.join(directory, "package");
    writePackage(packageDir, {
      files: { "SKILL.md": "# Reviewer\n", "notes/tone.md": "Be direct.\n" },
    });
    return withService(directory, () =>
      Effect.gen(function* () {
        const skills = yield* SkillPackageService;
        const first = yield* skills.importDirectory(packageDir);
        assert.equal(first.currentRevision, 1);
        assert.equal(first.name, "Reviewer");
        assert.equal(first.revisions[0]?.fileCount, 2);
        assert.equal(first.revisions[0]?.entryPath, "SKILL.md");

        const second = yield* skills.importDirectory(packageDir);
        assert.equal(second.packageId, first.packageId);
        assert.equal(second.revisions.length, 1);
        assert.equal(second.revisions[0]?.contentHash, first.revisions[0]?.contentHash);
        assert.equal((yield* skills.list()).length, 1);
      }),
    );
  },
);

const writeV2Package = (
  root: string,
  manifest: Record<string, unknown> = {},
  contents: Record<string, string | Uint8Array> = {},
) => {
  const name = NodePath.basename(root);
  writePackage(root, {
    manifest: { schemaVersion: 2, name, category: "foundation", ...manifest },
    files: {
      "SKILL.md": `---\nname: ${name}\ndescription: Test skill\n---\n# Entry\n`,
      ...contents,
    },
  });
};

it.effect("previews a canonical v2 hash and publishes the verified bytes by exact ref", () => {
  const directory = makeTempDir("linx-skill-");
  const root = NodePath.join(directory, "vector");
  const entry =
    "---\nname: vector\ndescription: Hash vector\nlicense: MIT\ncompatibility: Local files only\n---\n# Vector\n";
  writeV2Package(
    root,
    { version: "release β" },
    {
      "SKILL.md": entry,
      "references/Z.txt": "Z\n",
      "references/a.txt": "a\n",
      "references/e\u0301.txt": new Uint8Array([0, 255, 13, 10]),
    },
  );
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const preview = yield* skills.previewDirectory(root);
      // Independent SHA-256 vector over the domain prefix and UTF-8 tuple encoding.
      assert.equal(
        preview.contentHash,
        "5347fcf05eaf1c22b10a27043c9385ea08cfc319c7ec0724f3a5d5eef388ed0e",
      );
      assert.equal(preview.schemaVersion, 2);
      assert.equal(preview.description, "Hash vector");
      assert.equal(preview.license, "MIT");
      assert.equal(preview.compatibility, "Local files only");
      assert.deepEqual(yield* skills.list(), []);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(directory, "resources")), []);
      const sql = yield* LinxSqlClient;
      assert.deepEqual(yield* sql`SELECT source_id FROM skill_package_sources`, []);
      const imported = yield* skills.importDirectory(root, preview.contentHash);
      const ref = imported.importedRef;
      assert.isDefined(ref);
      assert.deepEqual(ref, {
        packageId: preview.packageId,
        revision: 1,
        contentHash: preview.contentHash,
      });
      assert.equal((yield* skills.readFile(ref)).content, entry);
      const assembly = yield* Effect.flip(skills.resolveAssembly([ref]));
      assert.propertyVal(assembly, "category", "skill-v2-assembly-required");
      assert.equal(
        (yield* skills.get(ref.packageId, ref.revision))?.revisions[0]?.category,
        "foundation",
      );
      assert.deepEqual(
        (yield* skills.filesFor(ref.packageId, ref.revision, ref.contentHash)).map(
          ({ path }) => path,
        ),
        ["SKILL.md", "references/Z.txt", "references/a.txt", "references/é.txt"],
      );
    }),
  );
});

it.effect(
  "reports unreadable frozen entries only after verifying even oversized attachments",
  () => {
    const dir = makeTempDir("linx-skill-entry-");
    const root = NodePath.join(dir, "skill");
    writePackage(root, {
      manifest: { entry: "GUIDE.md" },
      files: { "GUIDE.md": "a\0b", "z.bin": "x".repeat(262145) },
    });
    return withService(dir, () =>
      Effect.gen(function* () {
        const skills = yield* SkillPackageService;
        const sql = yield* LinxSqlClient;
        const { importedRef } = yield* skills.importDirectory(root);
        assert.isDefined(importedRef);
        const assembly = yield* skills.resolveV2Assembly([importedRef]);
        yield* freezeExpertAssembly(sql, assembly);
        const prepare = skills.prepareFrozenRuntime(assembly.assemblyHash, {
          nativeSkillDiscoveryDisabled: true,
          authenticatedTextToolkit: true,
        });
        assert.propertyVal(yield* Effect.flip(prepare), "category", "not-text");
        const [row] = yield* sql<{
          manifest_json: string;
        }>`SELECT manifest_json FROM skill_package_revisions`;
        const files = JSON.parse(row!.manifest_json).files as Array<{
          path: string;
          resourcePath: string;
        }>;
        const resource = files.find((file) => file.path === "z.bin")!.resourcePath;
        NodeFS.writeFileSync(NodePath.join(dir, "resources", resource), "y".repeat(262145));
        assert.equal((yield* Effect.flip(prepare))._tag, "LinxSkillIntegrityError");
      }),
    );
  },
);

it.effect("admits only a verified projection or an equivalent authenticated text Toolkit", () => {
  const dir = NodeFS.realpathSync(makeTempDir("linx-skill-runtime-"));
  const worktree = NodePath.join(dir, "worktree");
  NodeFS.mkdirSync(worktree);
  const projection = { root: NodePath.join(dir, "projection"), worktree };
  const fixtures = [
    { name: "standard", entry: "SKILL.md", files: {} },
    { name: "legacy", entry: "GUIDE.md", files: {} },
    {
      name: "with-binary",
      entry: "GUIDE.md",
      files: {
        "assets/image.bin": new Uint8Array([0, 255]),
        "assets/invalid": new Uint8Array([255]),
        "assets/nul": "A\0B",
        "assets/large": "x".repeat(262145),
      },
    },
    { name: "with-script", entry: "SKILL.md", files: { "scripts/task.sh": "echo hi" } },
  ] as const;
  for (const { name, entry, files } of fixtures) {
    writePackage(NodePath.join(dir, name), {
      manifest: { name, entry },
      files: { [entry]: `# ${name}\n`, ...files },
    });
  }

  return withService(dir, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const sql = yield* LinxSqlClient;
      for (const { name } of fixtures) {
        const imported = yield* skills.importDirectory(NodePath.join(dir, name));
        assert.isDefined(imported.importedRef);
        const assembly = yield* skills.resolveV2Assembly([imported.importedRef]);
        yield* freezeExpertAssembly(sql, assembly);
        const hash = assembly.assemblyHash;
        assert.isNull(yield* skills.prepareFrozenRuntime(hash, null));
        const textToolkit = yield* skills.prepareFrozenRuntime(hash, {
          nativeSkillDiscoveryDisabled: true,
          authenticatedTextToolkit: true,
        });
        const v2Host = {
          nativeSkillDiscoveryDisabled: true,
          expertPolicyEnforced: true,
          fileDiscovery: { ...projection, authorizedScriptExecution: true },
        } as const;
        assert.isNull(yield* skills.prepareFrozenRuntime(hash, v2Host));
        assert.deepEqual(
          (yield* skills.prepareFrozenRuntime(hash, {
            ...v2Host,
            authenticatedTextToolkit: true,
          }))?.access,
          { mode: "toolkit" },
        );
        const both = yield* skills.prepareFrozenRuntime(hash, {
          fileDiscovery: projection,
          nativeSkillDiscoveryDisabled: true,
          authenticatedTextToolkit: true,
        });
        assert.deepEqual(textToolkit?.access, { mode: "toolkit" });
        assert.equal(textToolkit?.assemblyHash, hash);
        if (
          name === "standard" &&
          process.geteuid !== undefined &&
          NodeFS.constants.O_NOFOLLOW !== undefined
        ) {
          assert.equal(both?.access.mode, "files");
          if (both?.access.mode === "files") {
            const link = NodePath.join(both.access.directory, name);
            assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
            assert.equal(
              NodeFS.readFileSync(NodePath.join(link, "SKILL.md"), "utf8"),
              "# standard\n",
            );
          }
        } else {
          assert.deepEqual(both?.access, { mode: "toolkit" });
          assert.isNull(
            yield* skills.prepareFrozenRuntime(hash, {
              nativeSkillDiscoveryDisabled: true,
              fileDiscovery: projection,
            }),
          );
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const unseal = (path: string) => {
            if (!NodeFS.existsSync(path)) return;
            NodeFS.chmodSync(path, 0o700);
            for (const entry of NodeFS.readdirSync(path, { withFileTypes: true })) {
              if (entry.isDirectory()) unseal(NodePath.join(path, entry.name));
            }
          };
          unseal(projection.root);
        }),
      ),
    ),
  );
});

it.effect(
  "serializes concurrent registration and reports historical imports without moving the head",
  () => {
    const directory = makeTempDir("linx-skill-");
    const firstRoot = NodePath.join(directory, "left", "reviewer");
    const secondRoot = NodePath.join(directory, "right", "reviewer");
    writeV2Package(firstRoot, { category: "professional" });
    writeV2Package(secondRoot, { category: "professional" });
    return withService(directory, () =>
      Effect.gen(function* () {
        const skills = yield* SkillPackageService;
        const [first, second] = yield* Effect.all(
          [skills.importDirectory(firstRoot), skills.importDirectory(secondRoot)],
          { concurrency: 2 },
        );
        assert.isDefined(first.importedRef);
        assert.deepEqual(first.importedRef, second.importedRef);
        assert.equal(second.revisions.length, 1);
        const approved = yield* skills.previewDirectory(secondRoot);
        writeV2Package(secondRoot, { category: "professional", dependencies: [first.importedRef] });
        NodeFS.appendFileSync(NodePath.join(secondRoot, "SKILL.md"), "New revision\n");
        const stale = yield* Effect.flip(skills.importDirectory(secondRoot, approved.contentHash));
        assert.equal(stale._tag, "LinxSkillPreviewChangedError");
        assert.equal((yield* skills.get(first.packageId))?.currentRevision, 1);
        const updated = yield* skills.importDirectory(secondRoot);
        assert.equal(updated.importedRef?.revision, 2);
        const historical = yield* skills.importDirectory(firstRoot);
        assert.deepEqual(historical.importedRef, first.importedRef);
        assert.equal(historical.currentRevision, 2);
        assert.equal(historical.contentHash, updated.contentHash);
        const sql = yield* LinxSqlClient;
        const sources = yield* sql<{
          readonly kind: string;
          readonly locator_hash: string;
          readonly revision: number;
        }>`
      SELECT kind, locator_hash, revision FROM skill_package_sources WHERE package_id = ${first.packageId}
    `;
        const priorSources = sources.filter((source) => source.revision === 1);
        assert.equal(new Set(priorSources.map((source) => source.locator_hash)).size, 2);
        assert.isTrue(
          sources.every(
            (source) => source.kind === "directory" && /^[0-9a-f]{64}$/.test(source.locator_hash),
          ),
        );
        assert.notInclude(JSON.stringify(historical), directory);
        yield* sql`
          CREATE TRIGGER reject_skill_source BEFORE INSERT ON skill_package_sources
          BEGIN SELECT RAISE(ABORT, 'fixture source write failure'); END
        `;
        NodeFS.appendFileSync(NodePath.join(secondRoot, "SKILL.md"), "Uncommitted revision\n");
        const failed = yield* Effect.flip(skills.importDirectory(secondRoot));
        assert.equal(failed._tag, "SqlError");
        const after = yield* skills.get(first.packageId);
        assert.equal(after?.currentRevision, 2);
        assert.deepEqual(
          after?.revisions.map(({ revision }) => revision),
          [1, 2],
        );
        assert.deepEqual(
          yield* sql`
          SELECT COUNT(*) AS count FROM skill_package_sources WHERE package_id = ${first.packageId}
        `,
          [{ count: sources.length }],
        );
      }),
    );
  },
);

it.effect("resolves the frozen diamond and locates integrity and archive failures", () => {
  const directory = makeTempDir("linx-skill-");
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const sql = yield* LinxSqlClient;
      const install = (name: string, dependencies: ReadonlyArray<LinxSkillRef> = []) => {
        const root = NodePath.join(directory, name);
        writeV2Package(root, { dependencies }, { "notes.md": `Notes for ${name}\n` });
        return skills.importDirectory(root).pipe(
          Effect.map((installed) => {
            assert.isDefined(installed.importedRef);
            return installed.importedRef;
          }),
        );
      };

      const d = yield* install("delta");
      const b = yield* install("bravo", [d]);
      const c = yield* install("charlie", [d]);
      const a = yield* install("alpha", [c, b, b]);
      const e = yield* install("echo");
      const bNew = yield* install("bravo", [e]);
      assert.equal(bNew.revision, b.revision + 1);

      const missingRef = { ...d, revision: d.revision + 1 };
      const missing = yield* Effect.flip(skills.resolveV2Assembly([missingRef]));
      assert.deepInclude(missing, { reason: "missing", path: [missingRef] });
      const wrongRef = { ...d, contentHash: "0".repeat(64) };
      const wrong = yield* Effect.flip(skills.resolveV2Assembly([wrongRef]));
      assert.deepInclude(wrong, { reason: "integrity", path: [wrongRef] });

      const closure = yield* skills.resolveV2Assembly([a]);
      assert.deepEqual(closure.roots, [a]);
      assert.sameDeepMembers([...closure.nodes], [a, b, c, d]);
      assert.sameDeepMembers(
        [...closure.edges],
        [
          [a, b],
          [a, c],
          [b, d],
          [c, d],
        ],
      );
      const first = yield* skills.resolveV2Assembly([a, c]);
      const second = yield* sql.withTransaction(skills.resolveV2Assembly([c, a, a]));
      assert.deepEqual(first, second);

      const legacyRoot = NodePath.join(directory, "legacy");
      writePackage(legacyRoot, { files: { "SKILL.md": "# Legacy reviewer\n" } });
      const legacy = yield* skills.importDirectory(legacyRoot);
      assert.isDefined(legacy.importedRef);
      const withLegacy = yield* skills.resolveV2Assembly([a, legacy.importedRef]);
      assert.sameDeepMembers([...withLegacy.nodes], [a, b, c, d, legacy.importedRef]);

      const [resource] = yield* sql<{ readonly path: string }>`
        SELECT json_extract(file.value, '$.resourcePath') AS path
        FROM skill_package_revisions AS revision, json_each(revision.manifest_json, '$.files') AS file
        WHERE revision.package_id = ${d.packageId}
          AND json_extract(file.value, '$.path') = 'notes.md'
      `;
      assert.isDefined(resource);
      const notes = NodePath.join(directory, "resources", resource.path);
      const bytes = NodeFS.readFileSync(notes);
      NodeFS.writeFileSync(notes, Buffer.alloc(bytes.length));
      const integrity = yield* Effect.flip(skills.resolveV2Assembly([a]));
      assert.include(integrity, { _tag: "LinxSkillResolutionError", reason: "integrity" });
      if (integrity._tag === "LinxSkillResolutionError") {
        assert.deepEqual(integrity.path, [a, b.packageId < c.packageId ? b : c, d]);
      }
      NodeFS.writeFileSync(notes, bytes);

      const [revision] = yield* sql<{ readonly manifest_json: string }>`
        SELECT manifest_json FROM skill_package_revisions
        WHERE package_id = ${d.packageId} AND revision = ${d.revision}
      `;
      assert.isDefined(revision);
      yield* sql`
        UPDATE skill_package_revisions
        SET manifest_json = json_set(manifest_json, '$.files[0].resourcePath',
          json_array(json_extract(manifest_json, '$.files[0].resourcePath')))
        WHERE package_id = ${d.packageId} AND revision = ${d.revision}
      `;
      const malformed = yield* Effect.flip(skills.resolveV2Assembly([d]));
      assert.deepInclude(malformed, { reason: "integrity", path: [d] });
      yield* sql`
        UPDATE skill_package_revisions SET manifest_json = ${revision.manifest_json}
        WHERE package_id = ${d.packageId} AND revision = ${d.revision}
      `;

      yield* skills.archive(d.packageId, d.revision, 2);
      const archived = yield* Effect.flip(skills.resolveV2Assembly([a]));
      assert.deepInclude(archived, {
        _tag: "LinxSkillResolutionError",
        reason: "archived",
        path: [a, b.packageId < c.packageId ? b : c, d],
      });
      assert.deepEqual((yield* skills.getByRef(d))?.ref, d);
    }),
  );
});

it.effect(
  "keeps default skill search active-only and opens archived revisions by exact ref",
  () => {
    const directory = makeTempDir("linx-skill-");
    const review = NodePath.join(directory, "reviewer");
    const guide = NodePath.join(directory, "guide");
    const legacy = NodePath.join(directory, "legacy");
    writeV2Package(
      review,
      { category: "professional" },
      {
        "SKILL.md": "---\nname: reviewer\ndescription: Review a résumé.\n---\n",
      },
    );
    writeV2Package(guide, { category: "foundation" });
    writePackage(legacy, {
      manifest: { name: " ", version: " " },
      files: { "SKILL.md": "# Reviewer\n" },
    });
    return withService(directory, () =>
      Effect.gen(function* () {
        const skills = yield* SkillPackageService;
        const sql = yield* LinxSqlClient;
        const professional = yield* skills.importDirectory(review);
        const foundation = yield* skills.importDirectory(guide);
        const old = yield* skills.importDirectory(legacy);
        const ref = professional.importedRef;
        assert.isDefined(ref);
        assert.isDefined(old.importedRef);
        const rawSource = "https://user:secret@source.invalid/private/file";
        yield* sql`UPDATE skill_package_revisions SET source = ${rawSource} WHERE package_id = ${old.packageId}`;

        const matches = yield* skills.search({
          query: "RE\u0301SUME\u0301",
          category: "professional",
          source: "directory",
        });
        assert.deepEqual(
          matches.map((entry) => entry.ref),
          [ref],
        );
        assert.deepEqual(
          (yield* skills.search({ query: "GUIDE" })).map((entry) => entry.ref),
          [foundation.importedRef],
        );
        assert.deepEqual(yield* skills.search({ query: "guide", category: "professional" }), []);
        const unknown = yield* skills.search({ source: "unknown" });
        assert.deepEqual(
          unknown.map((entry) => entry.ref),
          [old.importedRef],
        );
        assert.notInclude(JSON.stringify(unknown), rawSource);
        const historicalLegacy = yield* skills.getByRef(old.importedRef);
        assert.equal(historicalLegacy?.source, "unknown");
        assert.isNotNull(historicalLegacy);
        const wire = encodeCatalogEntry(historicalLegacy);
        assert.equal(wire.name, " ");
        assert.equal(wire.version, " ");
        assert.notInclude(JSON.stringify(historicalLegacy), "secret");

        NodeFS.appendFileSync(NodePath.join(review, "SKILL.md"), "Second Revision.\n");
        const newer = yield* skills.importDirectory(review);
        assert.isDefined(newer.importedRef);
        assert.deepEqual(
          (yield* skills.search({ category: "professional" })).map((entry) => entry.ref),
          [newer.importedRef],
        );

        const [guideEntry] = yield* sql<{ readonly resourcePath: string }>`
        SELECT json_extract(manifest_json, '$.files[0].resourcePath') AS resourcePath
        FROM skill_package_revisions WHERE package_id = ${foundation.packageId}
      `;
        assert.isDefined(guideEntry);
        NodeFS.unlinkSync(NodePath.join(directory, "resources", guideEntry.resourcePath));
        assert.deepEqual(
          (yield* skills.search({ category: "professional" })).map((entry) => entry.ref),
          [newer.importedRef],
        );
        assert.isDefined(foundation.importedRef);
        assert.equal(
          (yield* Effect.flip(skills.getByRef(foundation.importedRef)))._tag,
          "LinxSkillIntegrityError",
        );

        yield* skills.archive(professional.packageId, newer.currentRevision, 2);
        assert.deepEqual(yield* skills.search({ category: "professional" }), []);
        const withArchived = yield* skills.search({
          category: "professional",
          includeArchived: true,
        });
        assert.deepEqual(
          withArchived.map(({ ref, archived }) => ({ ref, archived })),
          [{ ref: newer.importedRef, archived: true }],
        );
        assert.deepEqual((yield* skills.getByRef(ref))?.ref, ref);
        assert.isTrue((yield* skills.getByRef(ref))?.archived);
        assert.isNull(yield* skills.getByRef({ ...ref, contentHash: "0".repeat(64) }));
        assert.isNull(yield* skills.getByRef({ ...ref, revision: 99 }));
      }),
    );
  },
);

it.effect("retains the v1 digest and validates v2 dependencies by historical exact ref", () => {
  const directory = makeTempDir("linx-skill-");
  const legacy = NodePath.join(directory, "legacy");
  const v2 = NodePath.join(directory, "reviewer");
  writePackage(legacy, { files: { "SKILL.md": "# Reviewer\n" } });
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const first = yield* skills.importDirectory(legacy);
      const legacyRef = {
        packageId: "skill_eb627727b553dcc18017d4e1",
        revision: 1,
        contentHash: "0c63a3fb0e05339190be3fd23f7e19c30fb5804da5a177a720c27807f4d22975",
      };
      assert.deepEqual(first.importedRef, legacyRef);
      NodeFS.appendFileSync(NodePath.join(legacy, "SKILL.md"), "Updated\n");
      const second = yield* skills.importDirectory(legacy);
      assert.isDefined(second.importedRef);
      assert.equal((yield* skills.readFile(legacyRef)).content, "# Reviewer\n");
      writeV2Package(v2, { dependencies: [second.importedRef, legacyRef, legacyRef] });
      const sql = yield* LinxSqlClient;
      yield* sql`
        UPDATE skill_package_revisions SET manifest_json = json_set(manifest_json, '$.license', 'tampered')
        WHERE package_id = ${legacyRef.packageId} AND revision = 1
      `;
      assert.equal((yield* skills.readFile(legacyRef)).content, "# Reviewer\n");
      assert.equal(
        (yield* Effect.flip(skills.previewDirectory(v2)))._tag,
        "LinxSkillIntegrityError",
      );
      yield* sql`
        UPDATE skill_package_revisions SET manifest_json = json_set(manifest_json, '$.license', '')
        WHERE package_id = ${legacyRef.packageId} AND revision = 1
      `;
      const preview = yield* skills.previewDirectory(v2);
      assert.deepEqual(preview.dependencies, [legacyRef, second.importedRef]);
      assert.equal(
        preview.contentHash,
        "8b27b6e71086adc053547466a6a0e132d79da184cf29e4d7daf192b66d003e05",
      );
      writeV2Package(v2, { dependencies: [legacyRef, second.importedRef] });
      const imported = yield* skills.importDirectory(v2, preview.contentHash);
      assert.equal(imported.importedRef?.contentHash, preview.contentHash);
      yield* skills.archive(first.packageId, 2);
      const replayed = yield* skills.importDirectory(v2, preview.contentHash);
      assert.deepEqual(replayed.importedRef, imported.importedRef);
      NodeFS.appendFileSync(
        NodePath.join(v2, "SKILL.md"),
        "New revision with archived dependencies\n",
      );
      const updated = yield* skills.importDirectory(v2);
      assert.equal(updated.currentRevision, 2);
      writePackage(v2, { manifest: { name: "reviewer" }, files: {} });
      const downgrade = yield* Effect.flip(skills.importDirectory(v2));
      assert.equal(downgrade._tag, "LinxSkillInputError");
      assert.equal((yield* skills.get(imported.packageId))?.currentRevision, 2);
    }),
  );
});

it.effect("keeps legacy dependencies and replays usable after a v2 promotion", () => {
  const directory = makeTempDir("linx-skill-");
  const legacy = NodePath.join(directory, "legacy");
  const promoted = NodePath.join(directory, "reviewer");
  const consumer = NodePath.join(directory, "consumer");
  writePackage(legacy, { manifest: { name: "reviewer" }, files: { "SKILL.md": "# Legacy\n" } });
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const legacyRef = (yield* skills.importDirectory(legacy)).importedRef;
      assert.isDefined(legacyRef);
      writeV2Package(promoted, { dependencies: [legacyRef] });
      const promotedRef = (yield* skills.importDirectory(promoted)).importedRef;
      assert.isDefined(promotedRef);
      assert.equal(promotedRef.packageId, legacyRef.packageId);
      writePackage(consumer, {
        manifest: { name: "consumer", dependencies: [legacyRef] },
        files: { "SKILL.md": "# Consumer\n" },
      });
      assert.equal((yield* skills.importDirectory(consumer)).currentRevision, 1);
      writePackage(consumer, {
        manifest: { name: "consumer", dependencies: [promotedRef] },
        files: {},
      });
      const incompatible = yield* Effect.flip(skills.importDirectory(consumer));
      assert.propertyVal(incompatible, "category", "dependency-v2-requires-v2");
      const replayed = yield* skills.importDirectory(legacy);
      assert.deepEqual(replayed.importedRef, legacyRef);
      assert.equal(replayed.currentRevision, promotedRef.revision);
      NodeFS.appendFileSync(NodePath.join(legacy, "SKILL.md"), "New legacy bytes\n");
      const downgrade = yield* Effect.flip(skills.importDirectory(legacy));
      assert.equal(downgrade._tag, "LinxSkillInputError");
      assert.equal(
        (yield* skills.get(promotedRef.packageId))?.contentHash,
        promotedRef.contentHash,
      );
    }),
  );
});

it.effect("rejects v2 content or identity mismatches without creating revisions or sources", () => {
  const directory = makeTempDir("linx-skill-");
  const root = NodePath.join(directory, "reviewer");
  writeV2Package(root);
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const sql = yield* LinxSqlClient;
      const first = yield* skills.importDirectory(root);
      const original = first.importedRef;
      assert.isDefined(original);
      const approved = yield* skills.previewDirectory(root);
      assert.equal(
        (yield* Effect.flip(skills.archive(original.packageId, 1)))._tag,
        "LinxSkillInputError",
      );
      const [record] = yield* sql<{ readonly manifest_json: string }>`
      SELECT manifest_json FROM skill_package_revisions WHERE package_id = ${original.packageId}
    `;
      assert.isDefined(record);
      yield* sql`
      UPDATE skill_package_revisions
      SET manifest_json = json_set(manifest_json, '$.description', 'Changed metadata')
      WHERE package_id = ${original.packageId}
    `;
      const reused = yield* Effect.flip(skills.importDirectory(root, approved.contentHash));
      assert.equal(reused._tag, "LinxSkillIntegrityError");
      assert.equal(
        (yield* Effect.flip(skills.get(original.packageId, 1)))._tag,
        "LinxSkillIntegrityError",
      );
      assert.equal(
        (yield* Effect.flip(skills.archive(original.packageId, 1, 2)))._tag,
        "LinxSkillIntegrityError",
      );
      assert.deepEqual(yield* sql`SELECT archived_at FROM skill_packages`, [{ archived_at: null }]);
      yield* sql`
      UPDATE skill_package_revisions
      SET manifest_json = json_set(${record.manifest_json}, '$.category', 'meta')
      WHERE package_id = ${original.packageId}
    `;
      assert.equal((yield* Effect.flip(skills.readFile(original)))._tag, "LinxSkillIntegrityError");
      yield* sql`
      UPDATE skill_package_revisions SET manifest_json = ${record.manifest_json}
      WHERE package_id = ${original.packageId}
    `;
      assert.isTrue((yield* skills.archive(original.packageId, 1, 2)).archived);
      yield* sql`UPDATE skill_packages SET name = 'another-skill' WHERE package_id = ${original.packageId}`;
      const stored = NodeFS.readdirSync(NodePath.join(directory, "resources"), { recursive: true });
      NodeFS.appendFileSync(NodePath.join(root, "SKILL.md"), "New revision\n");
      assert.equal(
        (yield* Effect.flip(skills.importDirectory(root)))._tag,
        "LinxSkillIntegrityError",
      );
      assert.deepEqual(yield* sql`SELECT revision FROM skill_package_revisions`, [{ revision: 1 }]);
      assert.deepEqual(yield* sql`SELECT revision FROM skill_package_sources`, [{ revision: 1 }]);
      assert.deepEqual(
        NodeFS.readdirSync(NodePath.join(directory, "resources"), { recursive: true }),
        stored,
      );
    }),
  );
});

it.effect("rejects invalid v2 manifests, frontmatter, and paths before publishing", () => {
  const directory = makeTempDir("linx-skill-");
  const root = NodePath.join(directory, "reviewer");
  writeV2Package(root);
  const manifestPath = NodePath.join(root, "linx-skill.json");
  const valid = NodeFS.readFileSync(manifestPath, "utf8");
  const validObject = JSON.parse(valid) as Record<string, unknown>;
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const dependency = {
        packageId: `skill_${"a".repeat(24)}`,
        revision: 1,
        contentHash: "a".repeat(64),
      };
      const invalid = [
        valid.replace('"name":', '"na\\u006de":"reviewer","name":'),
        valid.replace('"version":"1.0.0"', '"version":"\\ud800"'),
        valid.replace(
          /}$/,
          `,"dependencies":[${JSON.stringify(dependency).replace('"revision":1', '"revision":2,"revision":1')}]}`,
        ),
        ...[
          { schemaVersion: 3 },
          { name: "another-skill" },
          { name: "Reviewer" },
          { version: "" },
          { category: "unknown" },
          { entry: "../SKILL.md" },
          { entry: "/SKILL.md" },
          { entry: "C:/SKILL.md" },
          { license: "MIT" },
          { dependencies: [{ ...dependency, revision: "latest" }] },
          { dependencies: [{ ...dependency, revision: 0 }] },
          { dependencies: [{ ...dependency, revision: Number.MAX_SAFE_INTEGER + 1 }] },
          { dependencies: [{ ...dependency, contentHash: "A".repeat(64) }] },
          { dependencies: [{ ...dependency, range: "*" }] },
        ].map((change) => JSON.stringify({ ...validObject, ...change })),
      ];
      for (const malformed of invalid) {
        NodeFS.writeFileSync(manifestPath, malformed);
        const error = yield* Effect.flip(skills.importDirectory(root));
        assert.equal(error._tag, "LinxSkillInputError", malformed);
      }
      NodeFS.writeFileSync(manifestPath, valid);
      const entryPath = NodePath.join(root, "SKILL.md");
      NodeFS.writeFileSync(entryPath, "---\nname: another-skill\ndescription: Test\n---\n");
      assert.equal((yield* Effect.flip(skills.importDirectory(root)))._tag, "LinxSkillInputError");
      NodeFS.writeFileSync(entryPath, "---\nname: reviewer\n---\n");
      assert.equal((yield* Effect.flip(skills.importDirectory(root)))._tag, "LinxSkillInputError");
      writeV2Package(root);
      if (NodePath.sep === "/") {
        const driveName = "C:notes.md";
        NodeFS.writeFileSync(NodePath.join(root, driveName), "Notes\n");
        const invalidPath = yield* Effect.flip(skills.importDirectory(root));
        assert.propertyVal(invalidPath, "id", `./${driveName}`);
        NodeFS.rmSync(NodePath.join(root, driveName));
      }
      const longDirectory = "d".repeat(105);
      const longFile = `${"e".repeat(105)}${"0\u0344".repeat(10)}`;
      const overlong = `${longDirectory}/${longFile}`;
      NodeFS.mkdirSync(NodePath.join(root, longDirectory));
      NodeFS.writeFileSync(NodePath.join(root, overlong), "Notes\n");
      const overlongPath = yield* Effect.flip(skills.importDirectory(root));
      assert.propertyVal(overlongPath, "category", "path-invalid");
      NodeFS.rmSync(NodePath.join(root, longDirectory), { recursive: true });
      NodeFS.symlinkSync(entryPath, NodePath.join(root, "linked.md"));
      assert.equal(
        (yield* Effect.flip(skills.importDirectory(root)))._tag,
        "LinxDependencyMissingError",
      );
      assert.deepEqual(yield* skills.list(), []);
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(directory, "resources")), []);
    }),
  );
});

it.effect("publishes a new revision only when package content changes", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "package");
  writePackage(packageDir, { files: { "SKILL.md": "# Reviewer\n" } });
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const first = yield* skills.importDirectory(packageDir);
      NodeFS.writeFileSync(NodePath.join(packageDir, "SKILL.md"), "# Reviewer v2\n");
      const second = yield* skills.importDirectory(packageDir);
      assert.equal(second.packageId, first.packageId);
      assert.equal(second.currentRevision, 2);
      assert.equal(second.revisions.length, 2);
      assert.notEqual(second.revisions[1]?.contentHash, first.revisions[0]?.contentHash);
    }),
  );
});

it.effect("rejects symlinks and missing entry files", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "package");
  const outside = NodePath.join(directory, "outside.md");
  NodeFS.writeFileSync(outside, "outside");
  writePackage(packageDir, {
    manifest: { entry: "missing.md" },
    files: { "SKILL.md": "# Reviewer\n" },
  });
  NodeFS.symlinkSync(outside, NodePath.join(packageDir, "linked.md"));
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const error = yield* Effect.flip(skills.importDirectory(packageDir));
      assert.equal(error._tag, "LinxDependencyMissingError");
    }),
  );
});

it.effect("rejects a dependency whose recorded hash does not match", () => {
  const directory = makeTempDir("linx-skill-");
  const dependencyRoot = NodePath.join(directory, "installed");
  const packageDir = NodePath.join(directory, "reviewer");
  writeV2Package(dependencyRoot);
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const ref = (yield* skills.importDirectory(dependencyRoot)).importedRef;
      assert.isDefined(ref);
      writeV2Package(packageDir, { dependencies: [{ ...ref, contentHash: "a".repeat(64) }] });
      const resources = NodePath.join(directory, "resources");
      const stored = NodeFS.readdirSync(resources, { recursive: true });
      const error = yield* Effect.flip(skills.importDirectory(packageDir));
      assert.equal(error._tag, "LinxDependencyMissingError");
      assert.propertyVal(error, "id", ref.packageId);
      assert.propertyVal(error, "category", "dependency-revision-1-unresolved");
      assert.deepEqual(NodeFS.readdirSync(resources, { recursive: true }), stored);
      assert.equal((yield* skills.list()).length, 1);
    }),
  );
});

it.effect("resolves a frozen assembly and rejects a hash mismatch", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "package");
  writePackage(packageDir, { files: { "SKILL.md": "# Reviewer\n" } });
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const imported = yield* skills.importDirectory(packageDir);
      const revision = imported.revisions[0];
      assert.isDefined(revision);
      const assembly = yield* skills.resolveAssembly([revision]);
      assert.equal(assembly.assemblyJson.includes("SKILL.md"), true);
      const error = yield* Effect.flip(
        skills.resolveAssembly([{ ...revision, contentHash: "b".repeat(64) }]),
      );
      assert.equal(error._tag, "LinxDependencyMissingError");
    }),
  );
});

it.effect("archives with a revision check and keeps the content readable", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "package");
  writePackage(packageDir, { files: { "SKILL.md": "# Reviewer\n" } });
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const imported = yield* skills.importDirectory(packageDir);
      const archived = yield* skills.archive(imported.packageId, imported.currentRevision);
      assert.isTrue(archived.archived);
      const conflict = yield* Effect.flip(skills.archive(imported.packageId, 99));
      assert.equal(conflict._tag, "LinxRevisionConflictError");
      const stored = yield* skills.get(imported.packageId);
      assert.equal(stored?.revisions.length, 1);
    }),
  );
});

it.effect("reads the entry or a named file and rejects paths outside the frozen package", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "package");
  writePackage(packageDir, {
    manifest: { version: " 1.0.0 " },
    files: {
      "SKILL.md": "# Reviewer\n",
      "notes/tone.md": "Be direct.\n",
      "notes/large.md": "x".repeat(256 * 1024 + 1),
    },
  });
  if (NodePath.sep === "/")
    NodeFS.writeFileSync(NodePath.join(packageDir, "C:note.md"), "Legacy\n");
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const imported = yield* skills.importDirectory(packageDir);
      const revision = imported.revisions[0];
      assert.isDefined(revision);
      assert.equal(revision.version, "1.0.0");
      if (NodePath.sep === "/") {
        assert.equal(
          (yield* skills.readFile({ ...revision, relativePath: "C:note.md" })).content,
          "Legacy\n",
        );
      }
      const entry = yield* skills.readFile(revision);
      assert.equal(entry.path, "SKILL.md");
      assert.equal(entry.content, "# Reviewer\n");
      const named = yield* skills.readFile({ ...revision, relativePath: "notes/tone.md" });
      assert.equal(named.content, "Be direct.\n");
      const sql = yield* LinxSqlClient;
      yield* sql`
        UPDATE skill_package_revisions
        SET manifest_json = json_set(manifest_json, '$.files[0].bytes', 1, '$.files[1].bytes', 1,
          '$.files[2].bytes', 1, '$.files[3].bytes', 1)
        WHERE package_id = ${revision.packageId}
      `;
      const actual = yield* skills.readFile({ ...revision, relativePath: "notes/tone.md" });
      assert.equal(actual.bytes, Buffer.byteLength(named.content));
      const oversized = yield* Effect.flip(
        skills.readFile({ ...revision, relativePath: "notes/large.md" }),
      );
      assert.propertyVal(oversized, "category", "file-too-large-to-read");
      const missing = yield* Effect.flip(
        skills.readFile({ ...revision, relativePath: "../outside.md" }),
      );
      assert.equal(missing._tag, "LinxDependencyMissingError");
      const wrongHash = yield* Effect.flip(
        skills.readFile({ ...revision, contentHash: "e".repeat(64) }),
      );
      assert.equal(wrongHash._tag, "LinxDependencyMissingError");
    }),
  );
});

it.effect("imports a standard SKILL.md directory without a Linx manifest", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "bmad-review");
  NodeFS.mkdirSync(NodePath.join(packageDir, "references"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(packageDir, "SKILL.md"),
    "---\nname: bmad-review\ndescription: Review implementation evidence\nversion: 2.1.0\nlicense: MIT\n---\n# Review\n",
  );
  NodeFS.writeFileSync(NodePath.join(packageDir, "references", "checklist.md"), "Check.\n");
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const preview = yield* skills.previewDirectory(packageDir);
      assert.equal(preview.name, "bmad-review");
      assert.equal(preview.version, "2.1.0");
      assert.isNull(preview.category);
      assert.equal(preview.importedStandardManifest, true);
      assert.equal(preview.fileCount, 2);
      const imported = yield* skills.importDirectory(packageDir, preview.contentHash);
      assert.equal(imported.name, "bmad-review");
      assert.equal(imported.revisions[0]?.version, "2.1.0");
      const catalog = yield* skills.search({});
      assert.equal(catalog[0]?.category, undefined);
      assert.deepEqual(yield* skills.importDirectory(packageDir, preview.contentHash), imported);
    }),
  );
});

it.effect("uses the deterministic import version when a standard SKILL.md omits it", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "plain-skill");
  NodeFS.mkdirSync(packageDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(packageDir, "SKILL.md"),
    "---\nname: plain-skill\ndescription: Plain metadata\nmetadata:\n  version: 0.9.0\n---\n# Plain\n",
  );
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const preview = yield* skills.previewDirectory(packageDir);
      assert.equal(preview.version, "0.9.0");
      NodeFS.writeFileSync(
        NodePath.join(packageDir, "SKILL.md"),
        "---\nname: plain-skill\ndescription: Plain metadata\n---\n# Plain\n",
      );
      const fallback = yield* skills.previewDirectory(packageDir);
      assert.equal(fallback.version, "0.0.0-import");
      assert.equal(fallback.packageId, (yield* skills.importDirectory(packageDir)).packageId);
    }),
  );
});

it.effect("round-trips a sanitized skill bundle without local ids or paths", () => {
  const directory = makeTempDir("linx-skill-");
  const packageDir = NodePath.join(directory, "reviewer");
  writeV2Package(packageDir, { category: null }, { "references/tone.md": "Be direct.\n" });
  return withService(directory, () =>
    Effect.gen(function* () {
      const skills = yield* SkillPackageService;
      const imported = yield* skills.importDirectory(packageDir);
      const exported = yield* skills.exportBundle(imported.packageId);
      assert.equal(exported.bundleJson.includes(directory), false);
      assert.equal(exported.bundleJson.includes("packageId"), false);
      assert.equal(exported.bundleJson.includes("resourcePath"), false);
      const parsed = JSON.parse(exported.bundleJson) as {
        readonly files: ReadonlyArray<{ readonly path: string }>;
      };
      assert.deepEqual(
        parsed.files.map((file) => file.path),
        ["SKILL.md", "references/tone.md"],
      );
      const base64 = Buffer.from(exported.bundleJson, "utf8").toString("base64");
      const preview = yield* skills.previewBundle(base64);
      assert.equal(preview.name, "reviewer");
      assert.equal(preview.fileCount, 2);
      const reimported = yield* skills.importBundle(base64);
      assert.equal(reimported.packageId, imported.packageId);
      assert.equal(reimported.revisions[0]?.contentHash, imported.revisions[0]?.contentHash);
      assert.equal(
        (yield* skills.readFile({
          ...reimported.revisions[0]!,
          relativePath: "references/tone.md",
        })).content,
        "Be direct.\n",
      );
    }),
  );
});

it.effect(
  "discovers duplicate sources, skips managed copies and requires explicit revision upgrades",
  () => {
    const directory = makeTempDir("linx-discovery-");
    const roots = ["one", "two"].map((agentId) => ({
      agentId,
      path: NodePath.join(directory, agentId),
    }));
    for (const root of roots) writeV2Package(NodePath.join(root.path, "example"));
    const path = NodePath.join(directory, "one", "example");
    return withService(
      directory,
      () =>
        Effect.gen(function* () {
          const { command } = yield* SkillPackageService;
          vi.stubEnv("HOME", directory);
          const discover = () => command("discoverLocal", { skillDirs: roots });
          const found = yield* discover();
          assert.lengthOf(found.groups, 1);
          assert.lengthOf(found.groups[0].sources, 2);
          const adopt = (conflictResolution?: string) =>
            command("importBatch", { items: [{ path, conflictResolution }] });
          const first = (yield* adopt()).results[0];
          assert.equal(first.ref.revision, 1);
          const [row] = (yield* command("syncMatrix", {})).rows;
          NodeFS.symlinkSync(row.materializedPath, NodePath.join(directory, "one", "managed"));
          assert.deepEqual(yield* discover(), { groups: [], warnings: [] });
          NodeFS.appendFileSync(NodePath.join(path, "SKILL.md"), "Changed");
          assert.equal((yield* discover()).groups[0].conflict, true);
          assert.equal((yield* adopt()).results[0].error, "SkillLogicalNameConflict");
          const upgraded = (yield* adopt("upgrade_revision")).results[0];
          assert.equal(upgraded.ref.packageId, first.ref.packageId);
          assert.equal(upgraded.ref.revision, 2);
        }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
      true,
    );
  },
);

it.effect("previews and edits the entry while retaining companion files and dependencies", () => {
  const directory = makeTempDir("linx-edit-");
  const root = NodePath.join(directory, "example");
  const dep = NodePath.join(directory, "base");
  writeV2Package(dep);
  return withService(
    directory,
    () =>
      Effect.gen(function* () {
        const skills = yield* SkillPackageService;
        const base = (yield* skills.importDirectory(dep)).importedRef;
        assert.isDefined(base);
        writeV2Package(root, { dependencies: [base] }, { "notes/example.md": "keep" });
        const original = yield* skills.importDirectory(root);
        const skillMdBody = "---\nname: example\ndescription: Updated\n---\nEdited";
        const input = { logicalNameKey: "example", skillMdBody };
        const preview = yield* skills.command("update", { ...input, dryRunPreview: true });
        assert.equal(preview.diff.after, skillMdBody);
        assert.equal((yield* skills.get(original.packageId))?.currentRevision, 1);
        const { ref } = yield* skills.command("update", input);
        assert.equal(ref.revision, 2);
        assert.equal(ref.contentHash, preview.preview.contentHash);
        const [row] = (yield* skills.command("syncMatrix", {})).rows.filter(
          (r: { logicalNameKey: string }) => r.logicalNameKey === "example",
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(row.materializedPath, "notes/example.md"), "utf8"),
          "keep",
        );
        assert.equal(
          NodeFS.readFileSync(NodePath.join(row.materializedPath, "SKILL.md"), "utf8"),
          skillMdBody,
        );
        assert.deepEqual((yield* skills.resolveV2Assembly([ref])).edges, [[ref, base]]);
      }),
    true,
  );
});

it.effect(
  "backfills missing active skills twice and changes group membership without changing content",
  () => {
    const directory = makeTempDir("linx-backfill-");
    const root = NodePath.join(directory, "example");
    writeV2Package(root);
    return withService(
      directory,
      () =>
        Effect.gen(function* () {
          const skills = yield* SkillPackageService;
          const sql = yield* LinxSqlClient;
          const { importedRef } = yield* skills.importDirectory(root);
          assert.isDefined(importedRef);
          const matrix = () => skills.command("syncMatrix", {});
          const [before] = (yield* matrix()).rows;
          yield* sql`DELETE FROM skill_active_projections`;
          NodeFS.rmSync(before.materializedPath, { recursive: true });
          for (let i = 0; i < 2; i++)
            assert.deepEqual(yield* skills.command("backfill", {}), { errors: [] });
          assert.isTrue(NodeFS.existsSync(NodePath.join(before.materializedPath, "SKILL.md")));
          const rebuilt = (yield* matrix()).rows;
          assert.lengthOf(rebuilt, 1);
          assert.equal(rebuilt[0].activeRevision, importedRef.revision);
          const { groupId } = yield* skills.command("groups.create", { displayName: "Tools" });
          const failed = yield* Effect.result(
            skills.command("assignGroup", { groupId, logicalNameKeys: ["example", "missing"] }),
          );
          assert.equal(failed._tag, "Failure");
          assert.deepEqual((yield* matrix()).rows, rebuilt);
          yield* skills.command("assignGroup", { groupId, logicalNameKeys: ["example"] });
          const grouped = yield* matrix();
          assert.equal(grouped.groups[0].memberCount, 1);
          assert.equal(grouped.rows[0].groupId, groupId);
          assert.equal(grouped.rows[0].activeContentHash, importedRef.contentHash);
          yield* skills.command("groups.delete", { groupId });
          assert.deepEqual((yield* matrix()).rows, rebuilt);
        }),
      true,
    );
  },
);
