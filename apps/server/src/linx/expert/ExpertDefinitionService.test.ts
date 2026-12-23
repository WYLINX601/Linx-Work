// @effect-diagnostics nodeBuiltinImport:off - fixtures write skill packages on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { LinxExpertConfiguration, LinxSkillRef } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ExpertSnapshotService, layer as expertSnapshotLayer } from "./ExpertSnapshotService.ts";
import { ExpertDefinitionService, layer as definitionLayer } from "./ExpertDefinitionService.ts";
import { layer as linxSqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { LinxResourceStore, layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { SkillPackageService, layer as skillPackageLayer } from "../skill/SkillPackageService.ts";
import { SuiteService, layer as suiteLayer } from "../suite/SuiteService.ts";
import {
  ThreadBindingRepository,
  layer as bindingLayer,
} from "../thread/ThreadBindingRepository.ts";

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

const serviceLayer = (directory: string, dbPath: string) => {
  const resourceDir = NodePath.join(directory, "resources");
  NodeFS.mkdirSync(resourceDir, { recursive: true });
  const resources = resourcesLayer(resourceDir);
  const skills = skillPackageLayer.pipe(Layer.provide(resources));
  const definitions = definitionLayer.pipe(
    Layer.provide(skills),
    Layer.provide(expertSnapshotLayer),
    Layer.provide(resources),
  );
  const suites = suiteLayer.pipe(Layer.provide(Layer.merge(expertSnapshotLayer, resources)));
  return Layer.mergeAll(
    definitions,
    skills,
    expertSnapshotLayer,
    resources,
    suites,
    bindingLayer,
  ).pipe(Layer.provideMerge(linxSqliteLayer(dbPath)), Layer.provide(NodeServices.layer));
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
    | SuiteService
    | ThreadBindingRepository
    | LinxSqlClient
  >,
) => {
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    return yield* run();
  }).pipe(
    Effect.provide(serviceLayer(directory, ":memory:")),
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

const v2Configuration = {
  title: "Product specialist",
  description: "",
  roleType: "specialist",
  persona: "Review the evidence.",
  instructions: "State assumptions.",
  roleSource: null,
  skillRoots: [],
  references: [],
  nativeTools: ["list_thread_issues", "list_thread_pull_requests"],
  mcpGrants: [],
} satisfies LinxExpertConfiguration;

const writer = { environmentId: "environment-a", actor: "session-a", canManageExperts: true };

it.effect("rejects skill-script publication while preserving named host grants", () =>
  withServices(makeTempDir(), () =>
    Effect.gen(function* () {
      const definitions = yield* ExpertDefinitionService;
      const preview = yield* definitions.previewSkills({ skillRoots: [] });
      const publish = (tool: string) =>
        definitions.publishV2(
          {
            clientRequestId: tool,
            configuration: {
              ...v2Configuration,
              nativeTools: [...v2Configuration.nativeTools, tool],
            },
            approvedAssemblyHash: preview.assembly.assemblyHash,
            icon: null,
          },
          writer,
        );
      for (const tool of ["shell", "skill-script", "skill-script-extra", "bash"]) {
        assert.equal((yield* Effect.flip(publish(tool)))._tag, "LinxSkillInputError");
      }
      const rejected = yield* Effect.flip(publish("skill-script"));
      if (rejected._tag !== "LinxSkillInputError") {
        return assert.fail(`Expected LinxSkillInputError, received ${rejected._tag}`);
      }
      assert.equal(rejected.location, "expert nativeTools");
      assert.include(rejected.reason, "Refresh Studio");
      const expert = yield* definitions.publishV2(
        {
          clientRequestId: "valid-native-tools",
          configuration: v2Configuration,
          approvedAssemblyHash: preview.assembly.assemblyHash,
          icon: null,
        },
        writer,
      );
      assert.deepEqual(expert.configuration.nativeTools, v2Configuration.nativeTools);
    }),
  ),
);

it.effect(
  "publishes v2 exactly once per actor and returns the original archived or superseded publication",
  () =>
    withServices(makeTempDir(), () =>
      Effect.gen(function* () {
        const definitions = yield* ExpertDefinitionService;
        const snapshots = yield* ExpertSnapshotService;
        const sql = yield* LinxSqlClient;
        const preview = yield* definitions.previewSkills({ skillRoots: [] });
        const request = {
          clientRequestId: "create",
          configuration: v2Configuration,
          approvedAssemblyHash: preview.assembly.assemblyHash,
          icon: { kind: "emoji", emoji: "✨" } as const,
          preferredModel: { instanceId: "codex", model: "gpt-5.4" } as const,
        };
        const [first, retry] = yield* Effect.all(
          [
            definitions.publishV2(request, writer),
            definitions.publishV2(
              {
                ...request,
                configuration: {
                  ...v2Configuration,
                  nativeTools: [...v2Configuration.nativeTools].reverse(),
                },
              },
              writer,
            ),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(first, retry);
        assert.deepEqual(yield* sql`SELECT revision FROM expert_revisions`, [{ revision: 1 }]);
        assert.equal(first.configuration.roleType, "specialist");
        assert.equal((yield* definitions.list())[0]?.roleType, "specialist");
        assert.deepEqual(yield* definitions.getV2(first.expertId), first);
        const changed = {
          ...request,
          configuration: { ...v2Configuration, instructions: "Compare sources." },
        };
        const reuse = yield* Effect.flip(definitions.publishV2(changed, writer));
        assert.equal(reuse._tag, "LinxIdempotencyConflictError");
        const denied = yield* Effect.flip(
          definitions.publishV2(request, { ...writer, canManageExperts: false }),
        );
        assert.equal(denied._tag, "LinxExpertWriteForbiddenError");

        const update = {
          ...changed,
          expertId: first.expertId,
          expectedRevision: 1,
          clientRequestId: "update",
          expectedMetadataRevision: first.metadataRevision,
          icon: null,
          configuration: { ...changed.configuration, roleType: "coordinator" as const },
        };
        const contenders = yield* Effect.all(
          [
            definitions.publishV2(update, writer).pipe(Effect.result),
            definitions
              .publishV2({ ...update, clientRequestId: "contender" }, writer)
              .pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        const winner = contenders.find((result) => result._tag === "Success");
        const loser = contenders.find((result) => result._tag === "Failure");
        assert.isDefined(winner);
        assert.isDefined(loser);
        assert.equal(winner.success.currentRevision, 2);
        assert.equal(winner.success.configuration.roleType, "coordinator");
        assert.isNull(winner.success.icon);
        assert.equal(loser.failure._tag, "LinxRevisionConflictError");

        const history = yield* definitions.getRevisionV2(first.expertId, 1);
        assert.isNotNull(history);
        assert.deepEqual(history.configuration, first.configuration);
        const rollbackPreview = yield* definitions.previewSkills({
          expertId: first.expertId,
          skillRoots: history.configuration.skillRoots,
        });
        assert.equal(rollbackPreview.baseRevision, 2);
        const restored = yield* definitions.publishV2(
          {
            clientRequestId: "restore",
            expertId: first.expertId,
            expectedRevision: 2,
            configuration: history.configuration,
            approvedAssemblyHash: rollbackPreview.assembly.assemblyHash,
          },
          writer,
        );
        assert.equal(restored.currentRevision, 3);
        assert.equal(restored.contentHash, first.contentHash);
        assert.notEqual(restored.snapshotId, first.snapshotId);
        assert.isNull(restored.icon);
        assert.deepEqual(yield* definitions.publishV2(request, writer), first);

        const oldArchive = yield* Effect.flip(definitions.archive(first.expertId, 3));
        assert.equal(oldArchive._tag, "LinxSkillInputError");
        const oldWrite = yield* Effect.flip(
          definitions.publishSkills({
            title: "Overwrite",
            persona: "Old write",
            references: [],
            mcpGrants: [],
            expertId: first.expertId,
            expectedRevision: 3,
            skillRoots: [],
            approvedAssemblyHash: request.approvedAssemblyHash,
          }),
        );
        assert.equal(oldWrite._tag, "LinxSkillInputError");
        const archived = yield* definitions.archiveV2(first.expertId, 3, writer);
        assert.isTrue(archived.archived);
        assert.deepEqual(yield* definitions.getV2(first.expertId), archived);
        assert.deepEqual(yield* snapshots.listLatest(), []);
        assert.equal(
          (yield* Effect.flip(definitions.assertSelectable(first.expertId)))._tag,
          "LinxDefinitionArchivedError",
        );
        assert.equal((yield* snapshots.getById(first.snapshotId))?.contentHash, first.contentHash);
        assert.deepEqual(yield* definitions.getRevisionV2(first.expertId, 1), history);
        assert.deepEqual(yield* definitions.publishV2(request, writer), first);
        const afterArchive = yield* Effect.flip(
          definitions.publishV2(
            {
              ...update,
              expectedRevision: 3,
              clientRequestId: "archived-update",
            },
            writer,
          ),
        );
        assert.equal(afterArchive._tag, "LinxDefinitionArchivedError");

        const otherActor = yield* definitions.publishV2(request, { ...writer, actor: "session-b" });
        const otherEnvironment = yield* definitions.publishV2(request, {
          ...writer,
          environmentId: "environment-b",
        });
        assert.notEqual(otherActor.expertId, first.expertId);
        assert.notEqual(otherEnvironment.expertId, first.expertId);
      }),
    ),
);

it.effect("replays the original Expert publication after reopening its database", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (directory) =>
      Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const dbPath = NodePath.join(directory, "linx.sqlite");
    const { first, request } = yield* Effect.gen(function* () {
      yield* runLinxMigrations;
      const definitions = yield* ExpertDefinitionService;
      const { assembly } = yield* definitions.previewSkills({ skillRoots: [] });
      const request = {
        clientRequestId: "persist-across-restart",
        configuration: v2Configuration,
        approvedAssemblyHash: assembly.assemblyHash,
      };
      return { first: yield* definitions.publishV2(request, writer), request };
    }).pipe(Effect.provide(serviceLayer(directory, dbPath)));

    yield* Effect.gen(function* () {
      yield* runLinxMigrations;
      const definitions = yield* ExpertDefinitionService;
      assert.deepEqual(yield* definitions.publishV2(request, writer), first);
      assert.equal((yield* definitions.list()).length, 1);
    }).pipe(Effect.provide(serviceLayer(directory, dbPath)));
  }),
);

it.effect(
  "rolls back v2 publication and the assembly lock when persisting the receipt fails",
  () => {
    const directory = makeTempDir();
    return withServices(directory, () =>
      Effect.gen(function* () {
        const definitions = yield* ExpertDefinitionService;
        const skills = yield* SkillPackageService;
        const sql = yield* LinxSqlClient;
        const approved = yield* definitions.previewSkills({ skillRoots: [] });
        const request = {
          clientRequestId: "failed-publication",
          configuration: v2Configuration,
          approvedAssemblyHash: approved.assembly.assemblyHash,
        };
        const mismatch = yield* Effect.flip(
          definitions.publishV2(
            {
              ...request,
              approvedAssemblyHash: "0".repeat(64),
            },
            writer,
          ),
        );
        assert.equal(mismatch._tag, "LinxExpertSkillApprovalError");
        yield* sql`
      CREATE TRIGGER reject_expert_receipt BEFORE INSERT ON expert_publish_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture publication receipt failure'); END
    `;
        const error = yield* Effect.flip(definitions.publishV2(request, writer));
        assert.equal(error._tag, "LinxStorageError");
        assert.deepEqual(yield* sql`SELECT assembly_hash FROM skill_assembly_locks`, []);
        assert.deepEqual(yield* sql`SELECT expert_id FROM expert_definitions`, []);
        assert.deepEqual(yield* sql`SELECT snapshot_id FROM expert_revisions`, []);
        assert.deepEqual(yield* sql`SELECT snapshot_id FROM expert_snapshots`, []);
        assert.deepEqual(yield* sql`SELECT client_request_id FROM expert_publish_receipts`, []);
        yield* sql`DROP TRIGGER reject_expert_receipt`;
        const published = yield* definitions.publishV2(request, writer);
        assert.equal(published.currentRevision, 1);
        assert.deepEqual(yield* sql`SELECT revision FROM expert_publish_receipts`, [
          { revision: 1 },
        ]);
        const source = NodePath.join(directory, "reviewer");
        writeSkillPackage(source);
        const skill = yield* skills.importDirectory(source);
        assert.isDefined(skill.importedRef);
        const configuration = {
          ...v2Configuration,
          title: "Updated",
          skillRoots: [skill.importedRef],
        };
        const preview = yield* definitions.previewSkills({
          expertId: published.expertId,
          skillRoots: configuration.skillRoots,
        });
        const update = {
          expertId: published.expertId,
          expectedRevision: published.currentRevision,
          clientRequestId: "update-after-abort",
          expectedMetadataRevision: published.metadataRevision,
          approvedAssemblyHash: preview.assembly.assemblyHash,
          configuration,
          icon: { kind: "emoji", emoji: "✨" } as const,
        };
        yield* sql`
        CREATE TRIGGER reject_updated_expert_receipt BEFORE INSERT ON expert_publish_receipts
        BEGIN SELECT RAISE(ABORT, 'fixture update receipt failure'); END
      `;
        assert.equal(
          (yield* Effect.flip(definitions.publishV2(update, writer)))._tag,
          "LinxStorageError",
        );
        assert.deepEqual(yield* definitions.getV2(published.expertId), published);
        assert.isNull(yield* definitions.getRevisionV2(published.expertId, 2));
        assert.deepEqual(yield* sql`SELECT assembly_hash FROM skill_assembly_locks`, [
          { assembly_hash: published.assemblyHash },
        ]);
        yield* sql`DROP TRIGGER reject_updated_expert_receipt`;
        const updated = yield* definitions.publishV2(update, writer);
        assert.equal(updated.currentRevision, 2);
        assert.deepEqual(updated.icon, update.icon);
        assert.equal(updated.assemblyHash, preview.assembly.assemblyHash);
      }),
    );
  },
);

it.effect(
  "upgrades past occupied revisions, excludes v2 from the legacy launch picker, and preserves existing bindings",
  () =>
    withServices(makeTempDir(), () =>
      Effect.gen(function* () {
        const definitions = yield* ExpertDefinitionService;
        const snapshots = yield* ExpertSnapshotService;
        const bindings = yield* ThreadBindingRepository;
        const suites = yield* SuiteService;
        const old = yield* definitions.save(baseInput);
        const member = yield* definitions.save({ ...baseInput, title: "Member" });
        const choice = {
          leadExpertId: old.expertId,
          leadExpertRevision: 1,
          members: [{ memberKey: "member", expertId: member.expertId, revision: 1 }],
          policy: { maxActiveDelegations: 1 },
        };
        const suite = yield* suites.save({ ...choice, name: "Existing Suite" });
        yield* bindings.bindAndEnqueue({
          idempotencyKey: "existing-run",
          requestHash: "existing-run",
          kind: "launch",
          commandId: "existing-run",
          threadId: "existing-thread",
          projectId: "project",
          snapshotId: old.snapshotId,
        });
        for (const revision of [2, Number.MAX_SAFE_INTEGER]) {
          yield* snapshots.create({
            expertId: old.expertId,
            revision,
            persona: "Unpublished legacy draft.",
            references: [],
            skillSelection: [],
            mcpGrants: [],
            connectionRevisions: {},
          });
        }
        const { assembly } = yield* definitions.previewSkills({
          expertId: old.expertId,
          skillRoots: [],
        });
        const v2 = yield* definitions.publishV2(
          {
            expertId: old.expertId,
            expectedRevision: 1,
            clientRequestId: "upgrade",
            configuration: { ...v2Configuration, title: "Name\0Suffix" },
            approvedAssemblyHash: assembly.assemblyHash,
          },
          writer,
        );
        assert.equal(v2.currentRevision, 3);
        assert.deepEqual(
          (yield* snapshots.listLatest()).map((snapshot) => snapshot.expertId),
          [member.expertId],
        );
        assert.equal((yield* definitions.get(old.expertId))?.title, v2.configuration.title);
        assert.equal(
          (yield* definitions.list()).find((entry) => entry.expertId === old.expertId)?.title,
          v2.configuration.title,
        );
        assert.equal((yield* definitions.identity(old.expertId))?.title, v2.configuration.title);

        yield* definitions.archiveV2(old.expertId, v2.currentRevision, writer);
        const denied = yield* Effect.flip(suites.save({ ...choice, name: "New Suite" }));
        assert.equal(denied._tag, "LinxDefinitionArchivedError");
        assert.equal((yield* suites.get(suite.suiteId))?.leadSnapshotId, old.snapshotId);
        const binding = yield* bindings.getBinding("existing-thread");
        assert.isNotNull(binding);
        assert.equal(binding.snapshotId, old.snapshotId);
        assert.equal((yield* snapshots.getById(binding.snapshotId))?.persona, old.persona);
      }),
    ),
);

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

it.effect("serializes a snapshot-only P1 upgrade against the legacy snapshot writer", () =>
  withServices(makeTempDir(), () =>
    Effect.gen(function* () {
      const snapshots = yield* ExpertSnapshotService;
      const definitions = yield* ExpertDefinitionService;
      const expertId = "p1-only";
      const legacy = {
        expertId,
        revision: 0,
        persona: "Old role.",
        references: [],
        skillSelection: [],
        mcpGrants: [],
        connectionRevisions: {},
      };
      const original = yield* snapshots.create(legacy);
      assert.deepEqual(yield* definitions.list(), []);
      const preview = yield* definitions.previewSkills({ expertId, skillRoots: [] });
      assert.equal(preview.baseRevision, 0);
      const request = {
        expertId,
        expectedRevision: 0,
        clientRequestId: "upgrade-p1",
        configuration: v2Configuration,
        approvedAssemblyHash: preview.assembly.assemblyHash,
      };
      const [upgraded, competing] = yield* Effect.all(
        [
          definitions.publishV2(request, writer).pipe(Effect.result),
          snapshots.create({ ...legacy, revision: 1 }).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      if (upgraded._tag === "Success") {
        assert.equal(upgraded.success.currentRevision, 1);
        assert.equal(competing._tag, "Failure");
      } else {
        assert.equal(upgraded.failure._tag, "LinxRevisionConflictError");
        assert.equal(competing._tag, "Success");
        const refreshed = yield* definitions.previewSkills({ expertId, skillRoots: [] });
        assert.equal(refreshed.baseRevision, 1);
        const retried = yield* definitions.publishV2({ ...request, expectedRevision: 1 }, writer);
        assert.equal(retried.currentRevision, 2);
      }
      assert.deepEqual(yield* snapshots.getById(original.snapshotId), original);
      assert.equal((yield* Effect.flip(snapshots.create(legacy)))._tag, "LinxSkillInputError");
      assert.isNotNull(yield* definitions.getV2(expertId));
    }),
  ),
);

it.effect("updates only Definition metadata without adding an Expert revision", () =>
  withServices(makeTempDir(), () =>
    Effect.gen(function* () {
      const definitions = yield* ExpertDefinitionService;
      const snapshots = yield* ExpertSnapshotService;
      const sql = yield* LinxSqlClient;
      const preview = yield* definitions.previewSkills({ skillRoots: [] });
      const published = yield* definitions.publishV2(
        {
          clientRequestId: "metadata-publish",
          configuration: v2Configuration,
          approvedAssemblyHash: preview.assembly.assemblyHash,
          icon: { kind: "emoji", emoji: "✨" },
          preferredModel: null,
        },
        writer,
      );
      const request = {
        expertId: published.expertId,
        expectedMetadataRevision: published.metadataRevision,
        clientRequestId: "metadata-model",
        preferredModel: { instanceId: "codex", model: "gpt-5.4" },
      } as const;
      const updated = yield* definitions.updateMetadata(request, writer);
      assert.equal(updated.metadataRevision, published.metadataRevision + 1);
      const unchanged = yield* definitions.updateMetadata(
        {
          ...request,
          expectedMetadataRevision: updated.metadataRevision,
          clientRequestId: "same-preference",
        },
        writer,
      );
      assert.deepEqual(unchanged, updated);
      assert.equal(updated.currentRevision, published.currentRevision);
      assert.equal(updated.contentHash, published.contentHash);
      assert.equal(updated.snapshotId, published.snapshotId);
      assert.deepEqual(updated.preferredModel, request.preferredModel);
      assert.deepEqual(updated.configuration, published.configuration);
      assert.deepEqual(yield* sql`SELECT revision FROM expert_revisions`, [
        { revision: published.currentRevision },
      ]);
      assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM expert_snapshots`, [{ count: 1 }]);
      assert.deepEqual(yield* definitions.getV2(published.expertId), updated);
      assert.deepEqual(yield* snapshots.getById(published.snapshotId), {
        ...(yield* snapshots.getById(published.snapshotId)),
      });

      assert.deepEqual(yield* definitions.updateMetadata(request, writer), updated);
      const conflict = yield* Effect.flip(
        definitions.updateMetadata(
          {
            ...request,
            clientRequestId: "metadata-model-conflict",
            preferredModel: { instanceId: "codex", model: "gpt-5.2" },
          },
          writer,
        ),
      );
      assert.equal(conflict._tag, "LinxRevisionConflictError");
      const reused = yield* Effect.flip(
        definitions.updateMetadata(
          {
            ...request,
            preferredModel: { instanceId: "codex", model: "gpt-5.2" },
          },
          writer,
        ),
      );
      assert.equal(reused._tag, "LinxIdempotencyConflictError");
    }),
  ),
);

it.effect(
  "checks the client metadata baseline only for mixed writes and restores the exact archive",
  () =>
    withServices(makeTempDir(), () =>
      Effect.gen(function* () {
        const service = yield* ExpertDefinitionService;
        const preview = yield* service.previewSkills({ skillRoots: [] });
        const initial = {
          configuration: v2Configuration,
          approvedAssemblyHash: preview.assembly.assemblyHash,
          clientRequestId: "initial",
        };
        const first = yield* service.publishV2(initial, writer);
        const expertId = first.expertId;
        const changed = yield* service.updateMetadata(
          {
            expertId,
            clientRequestId: "model",
            expectedMetadataRevision: first.metadataRevision,
            preferredModel: { instanceId: "codex", model: "m" },
          },
          writer,
        );
        const edit = {
          ...initial,
          expertId,
          expectedRevision: first.currentRevision,
          clientRequestId: "edit",
          configuration: { ...v2Configuration, title: "new title" },
        };
        assert.equal(
          (yield* Effect.flip(service.publishV2({ ...edit, preferredModel: null }, writer)))._tag,
          "LinxSkillInputError",
        );
        const mixed = {
          ...edit,
          preferredModel: null,
          expectedMetadataRevision: first.metadataRevision,
        };
        assert.equal(
          (yield* Effect.flip(service.publishV2(mixed, writer)))._tag,
          "LinxRevisionConflictError",
        );
        assert.deepEqual(yield* service.getV2(expertId), changed);
        const saved = yield* service.publishV2(edit, writer);
        assert.deepEqual(saved.preferredModel, changed.preferredModel);
        assert.equal(saved.metadataRevision, changed.metadataRevision);
        const fresh = {
          ...mixed,
          expectedRevision: saved.currentRevision,
          expectedMetadataRevision: changed.metadataRevision,
          clientRequestId: "both",
          configuration: { ...v2Configuration, title: "another" },
        };
        const both = yield* service.publishV2(fresh, writer);
        assert.equal(both.metadataRevision, changed.metadataRevision + 1);
        assert.deepEqual(yield* service.publishV2(fresh, writer), both);
        assert.equal(
          (yield* Effect.flip(
            service.publishV2(
              { ...fresh, expectedMetadataRevision: first.metadataRevision },
              writer,
            ),
          ))._tag,
          "LinxIdempotencyConflictError",
        );
        const archived = yield* service.archiveV2(expertId, both.currentRevision, writer);
        assert.isString(archived.archivedAt);
        const restore = { archived: false, expectedArchivedAt: archived.archivedAt! };
        assert.equal(
          (yield* Effect.flip(
            service.archiveV2(expertId, both.currentRevision, writer, {
              ...restore,
              expectedArchivedAt: "stale",
            }),
          ))._tag,
          "LinxRevisionConflictError",
        );
        assert.deepEqual(
          yield* service.archiveV2(expertId, both.currentRevision, writer, restore),
          both,
        );
        assert.deepEqual(
          yield* service.archiveV2(expertId, both.currentRevision, writer, restore),
          both,
        );
        const deleted = yield* service.archiveV2(expertId, both.currentRevision, writer, {
          action: "delete",
        });
        assert.isTrue(deleted.archived);
        const trashed = (yield* service.list()).find((item) => item.expertId === expertId);
        assert.deepEqual(trashed && { archived: trashed.archived, deleted: trashed.deleted }, {
          archived: true,
          deleted: true,
        });
        const restored = yield* service.archiveV2(expertId, both.currentRevision, writer, {
          action: "restore",
        });
        assert.isFalse(restored.archived);
        const active = (yield* service.list()).find((item) => item.expertId === expertId);
        assert.isUndefined(active?.deleted);
      }),
    ),
);
