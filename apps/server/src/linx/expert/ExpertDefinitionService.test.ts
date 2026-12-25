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
  return Layer.mergeAll(
    definitions,
    skills,
    expertSnapshotLayer,
    resources,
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
