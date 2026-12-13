// @effect-diagnostics nodeBuiltinImport:off - test hashes and temp dirs use node builtins.
import * as NodeCrypto from "node:crypto";

import type { LinxExpertConfiguration } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ExpertSnapshotService, layer as expertSnapshotLayer } from "./ExpertSnapshotService.ts";
import { canonicalExpertV2Json } from "./ExpertV2Fingerprint.ts";
import { LinxSqlClient, layer as linxSqliteLayer } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";

const input = {
  expertId: "expert-1",
  revision: 1,
  persona: "You are a careful reviewer.",
  references: [
    { name: "z", relativePath: "expert/z.txt", sha256: "b".repeat(64) },
    { name: "a", relativePath: "expert/a.txt", sha256: "a".repeat(64) },
  ],
  skillSelection: [{ packageId: "skill-b", revision: 1, contentHash: "c".repeat(64) }],
  mcpGrants: [{ connectionId: "mcp-1", revision: 2, tools: ["z", "a"] }],
  connectionRevisions: { "mcp-1": 2 },
} as const;

const withService = <A, E>(run: () => Effect.Effect<A, E, ExpertSnapshotService | LinxSqlClient>) =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    return yield* run();
  }).pipe(
    Effect.provide(
      expertSnapshotLayer.pipe(
        Layer.provideMerge(linxSqliteLayer(":memory:")),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

it.effect("creates a stable, sorted snapshot and returns it on retry", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const first = yield* service.create(input);
      const second = yield* service.create(input);
      assert.equal(first.snapshotId, second.snapshotId);
      assert.deepEqual(
        first.references.map((reference) => reference.name),
        ["a", "z"],
      );
      assert.deepEqual(first.mcpGrants[0]?.tools, ["a", "z"]);
      const expectedHash = NodeCrypto.createHash("sha256")
        .update(
          JSON.stringify({
            persona: input.persona,
            references: [
              { name: "a", relativePath: "expert/a.txt", sha256: "a".repeat(64) },
              { name: "z", relativePath: "expert/z.txt", sha256: "b".repeat(64) },
            ],
            skillSelection: input.skillSelection,
            mcpGrants: [{ connectionId: "mcp-1", revision: 2, tools: ["a", "z"] }],
            connectionRevisions: input.connectionRevisions,
          }),
        )
        .digest("hex");
      assert.equal(first.contentHash, expectedHash);
      assert.equal((yield* service.getById(first.snapshotId))?.contentHash, first.contentHash);
    }),
  ),
);

it.effect("rejects a different payload for the same revision", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      yield* service.create(input);
      const error = yield* Effect.flip(service.create({ ...input, persona: "Different persona." }));
      assert.equal(error._tag, "LinxSnapshotConflictError");
    }),
  ),
);

it.effect("fails closed when stored content no longer matches its hash", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const sql = yield* LinxSqlClient;
      const snapshot = yield* service.create(input);
      yield* sql`
        UPDATE expert_snapshots
        SET content_json = ${JSON.stringify({ ...input, persona: "tampered" })}
        WHERE snapshot_id = ${snapshot.snapshotId}
      `;
      const error = yield* Effect.flip(service.getById(snapshot.snapshotId));
      assert.equal(error._tag, "LinxSnapshotIntegrityError");
    }),
  ),
);

it.effect("lists the highest revision per expert, ordered by expert id", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      yield* service.create({ ...input, expertId: "z", revision: 1 });
      const latest = yield* service.create({
        ...input,
        expertId: "a",
        revision: 3,
        persona: "Latest",
      });
      yield* service.create({ ...input, expertId: "a", revision: 2, persona: "Older" });
      const list = yield* service.listLatest();
      assert.deepEqual(
        list.map(({ expertId, revision }) => [expertId, revision]),
        [
          ["a", 3],
          ["z", 1],
        ],
      );
      assert.deepEqual(list[0], {
        expertId: "a",
        title: "a",
        revision: 3,
        snapshotId: latest.snapshotId,
        contentHash: latest.contentHash,
        personaPreview: "Latest",
        icon: null,
      });
    }),
  ),
);

const emptyAssemblyHash = "2a8cda2d583841aae2bb54a580932a5610f2413ddbbff4e6c2605d3e46ffe2b4";
const analyst: LinxExpertConfiguration = {
  title: "需求分析师",
  description: "整理用户需求和验收条件",
  roleType: "specialist",
  persona: "从产品经理的角度识别需求、约束和待确认事项。",
  instructions: "把用户原话和推断分开记录。每项需求给出一个可观察的验收条件。",
  roleSource: null,
  skillRoots: [],
  references: [],
  nativeTools: [],
  mcpGrants: [],
};

it.effect("matches the architecture's Expert v2 fingerprint and reads it by either identity", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const snapshot = yield* service.createV2({
        expertId: "analyst",
        revision: 1,
        configuration: analyst,
        assemblyHash: emptyAssemblyHash,
      });
      assert.equal(snapshot.schemaVersion, 2);
      assert.equal(
        snapshot.contentHash,
        "024ab8b34731680cb0b189ef41377f5e5bf2f5e286014ae60fec359166e98be1",
      );
      assert.equal(Buffer.byteLength(JSON.stringify([analyst, emptyAssemblyHash])), 439);
      assert.deepEqual(snapshot.configuration, analyst);
      assert.deepEqual(yield* service.getById(snapshot.snapshotId), snapshot);
      assert.deepEqual(yield* service.getByRevision(snapshot.expertId, 1), snapshot);
      assert.equal((yield* service.listLatest())[0]?.title, analyst.title);

      const sql = yield* LinxSqlClient;
      const [stored] = yield* sql<{ schema_version: number; content_json: string }>`
        SELECT schema_version, content_json FROM expert_snapshots WHERE snapshot_id = ${snapshot.snapshotId}
      `;
      assert.equal(stored?.schema_version, 2);
      assert.deepEqual(JSON.parse(stored!.content_json), [analyst, emptyAssemblyHash]);
    }),
  ),
);

it.effect("keeps the historical 11-field v2 snapshot readable without rewriting its payload", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const sql = yield* LinxSqlClient;
      const legacy = { ...analyst, preferredModel: null };
      const contentJson = canonicalExpertV2Json([legacy, emptyAssemblyHash]);
      const contentHash = "e2f8f823b29a5d45e110762519d1c84bce82329a3634880654e15d3d7270a596";
      assert.equal(Buffer.byteLength(contentJson), 461);
      assert.equal(
        NodeCrypto.createHash("sha256").update(`linx-expert/2\0${contentJson}`).digest("hex"),
        contentHash,
      );
      const snapshotId = `snap_${NodeCrypto.createHash("sha256")
        .update(`analyst\0${1}\0${contentHash}`)
        .digest("hex")
        .slice(0, 32)}`;
      yield* sql`
        INSERT INTO expert_snapshots
          (snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at)
        VALUES (${snapshotId}, 'analyst', 1, 2, ${contentJson}, ${contentHash}, '2026-12-01')
      `;
      const snapshot = yield* service.getById(snapshotId);
      assert.equal(snapshot?.schemaVersion, 2);
      if (snapshot?.schemaVersion !== 2) return;
      assert.equal(snapshot.contentHash, contentHash);
      assert.isNull(snapshot.legacyPreferredModel);
      assert.notProperty(snapshot.configuration, "preferredModel");
      assert.deepEqual(
        yield* sql`SELECT content_json FROM expert_snapshots WHERE snapshot_id = ${snapshotId}`,
        [{ content_json: contentJson }],
      );
    }),
  ),
);

it.effect("keeps a non-null historical preferredModel readable without changing its hash", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const sql = yield* LinxSqlClient;
      const preferredModel = { model: "legacy", instanceId: "provider" };
      const legacy = { ...analyst, preferredModel };
      const contentJson = canonicalExpertV2Json([legacy, emptyAssemblyHash]);
      const contentHash = NodeCrypto.createHash("sha256")
        .update(`linx-expert/2\0${contentJson}`)
        .digest("hex");
      const snapshotId = `snap_${NodeCrypto.createHash("sha256")
        .update(`analyst\0${1}\0${contentHash}`)
        .digest("hex")
        .slice(0, 32)}`;
      yield* sql`
        INSERT INTO expert_snapshots
          (snapshot_id, expert_id, revision, schema_version, content_json, content_hash, created_at)
        VALUES (${snapshotId}, 'analyst', 1, 2, ${contentJson}, ${contentHash}, '2026-12-01')
      `;
      const snapshot = yield* service.getById(snapshotId);
      assert.equal(snapshot?.schemaVersion, 2);
      if (snapshot?.schemaVersion !== 2) return;
      assert.equal(snapshot.contentHash, contentHash);
      assert.deepEqual(snapshot.legacyPreferredModel, preferredModel);
      assert.notProperty(snapshot.configuration, "preferredModel");
      assert.deepEqual(
        yield* sql`SELECT content_json FROM expert_snapshots WHERE snapshot_id = ${snapshotId}`,
        [{ content_json: contentJson }],
      );
    }),
  ),
);

it.effect("canonicalizes Expert v2 sets in UTF-8 order and preserves source bytes", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const lower = "\uE000";
      const higher = "😀";
      const hash = "f".repeat(64);
      const configuration = {
        ...analyst,
        roleType: "coordinator",
        roleSource: { label: "e\u0301", sha256: hash },
        nativeTools: [higher, lower],
        skillRoots: [
          { packageId: `skill_${"b".repeat(24)}`, contentHash: hash, revision: 1 },
          { packageId: `skill_${"a".repeat(24)}`, contentHash: hash, revision: 1 },
        ],
        references: [higher, lower].map((name) => ({
          name,
          sourceLabel: "e\u0301",
          sha256: hash,
          relativePath: `references/ff/${hash}.txt`,
        })),
        mcpGrants: [
          { connectionId: higher, revision: 1, tools: [higher, lower] },
          { connectionId: lower, revision: 2, tools: [higher, lower] },
        ],
      } as const satisfies LinxExpertConfiguration;
      const draft = { expertId: "coordinator", revision: 1, assemblyHash: emptyAssemblyHash };
      const first = yield* service.createV2({ ...draft, configuration });
      const retry = yield* service.createV2({
        ...draft,
        configuration: {
          ...configuration,
          nativeTools: [...configuration.nativeTools].reverse(),
          skillRoots: [...configuration.skillRoots].reverse(),
          references: [...configuration.references].reverse(),
          mcpGrants: [...configuration.mcpGrants].reverse().map((grant) => ({
            ...grant,
            tools: [...grant.tools].reverse(),
          })),
        },
      });
      assert.deepEqual(retry, first);
      assert.deepEqual(first.configuration.nativeTools, [lower, higher]);
      assert.deepEqual(
        first.references.map(({ name }) => name),
        [lower, higher],
      );
      assert.equal(first.configuration.references[0]?.sourceLabel, "e\u0301");
      assert.equal(first.configuration.roleSource?.label, "e\u0301");
      assert.deepEqual(first.mcpGrants[0]?.tools, [lower, higher]);
      assert.deepEqual(first.connectionRevisions, { [lower]: 2, [higher]: 1 });

      const conflict = yield* Effect.flip(
        service.createV2({
          ...draft,
          configuration: { ...configuration, roleSource: { label: "é", sha256: hash } },
        }),
      );
      assert.equal(conflict._tag, "LinxSnapshotConflictError");
    }),
  ),
);

it.effect("rejects invalid v2 inputs and verifies stored snapshot identity", () =>
  withService(() =>
    Effect.gen(function* () {
      const service = yield* ExpertSnapshotService;
      const sql = yield* LinxSqlClient;
      const draft = {
        expertId: "expert",
        revision: 1,
        configuration: analyst,
        assemblyHash: emptyAssemblyHash,
      };
      assert.equal(
        (yield* Effect.flip(
          service.createV2({
            ...draft,
            configuration: { ...analyst, instructions: "\uD800" },
          }),
        ))._tag,
        "LinxSkillInputError",
      );
      assert.equal(
        (yield* Effect.flip(
          service.createV2({
            ...draft,
            configuration: { ...analyst, nativeTools: ["tool", "tool"] },
          }),
        ))._tag,
        "LinxSkillInputError",
      );
      assert.isNull(yield* service.getByRevision(draft.expertId, 1));

      const snapshot = yield* service.createV2(draft);
      yield* sql`
        UPDATE expert_snapshots SET revision = 3 WHERE snapshot_id = ${snapshot.snapshotId}
      `;
      const error = yield* Effect.flip(service.getById(snapshot.snapshotId));
      assert.equal(error._tag, "LinxSnapshotIntegrityError");
    }),
  ),
);

it.effect(
  "keeps interim assembly snapshots readable while blocking a legacy write on the v2 identity",
  () =>
    withService(() =>
      Effect.gen(function* () {
        const service = yield* ExpertSnapshotService;
        const old = yield* service.create({
          ...input,
          assemblyHash: emptyAssemblyHash,
          skillRoots: [],
        });
        yield* service.createV2({
          expertId: old.expertId,
          revision: 2,
          configuration: analyst,
          assemblyHash: emptyAssemblyHash,
        });
        assert.equal(old.schemaVersion, 1);
        assert.deepEqual(yield* service.getById(old.snapshotId), old);
        assert.equal((yield* service.listLatest())[0]?.revision, 2);
        yield* Effect.flip(
          service.create({ ...input, revision: 3, assemblyHash: emptyAssemblyHash }),
        );
        assert.isNull(yield* service.getByRevision(old.expertId, 3));
      }),
    ),
);
