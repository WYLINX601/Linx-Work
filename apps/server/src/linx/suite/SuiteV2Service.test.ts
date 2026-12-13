// @effect-diagnostics nodeBuiltinImport:off - the test allocates a temporary Linx resource root.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type LinxSuiteV2Configuration,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ExpertSnapshotService, layer as expertLayer } from "../expert/ExpertSnapshotService.ts";
import { freezeExpertAssembly } from "../expert/ExpertSkillAssembly.ts";
import { layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { layer as linxSqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { SkillPackageService, layer as skillPackageLayer } from "../skill/SkillPackageService.ts";
import { SuiteV2Service, layer as suiteLayer } from "./SuiteV2Service.ts";

const coordinator = {
  memberKey: "lead",
  roleType: "coordinator",
  expertId: "coordinator",
  expertRevision: 1,
  enabled: true,
  title: "Coordinator",
  responsibilities: "Review evidence.",
} as const;

const specialist = {
  memberKey: "product",
  roleType: "specialist",
  expertId: "product-manager",
  expertRevision: 1,
  enabled: true,
  title: "Product Manager",
  responsibilities: "Define requirements.",
} as const;

const configuration = {
  name: "Product team",
  coordinator,
  specialists: [specialist],
  instructions: "Review material changes.",
  workflows: [],
  policy: {
    maxActiveDelegations: 4,
    sandbox: "read-only",
    workspaceIsolation: "shared",
    approval: "never",
  },
  referenceSelectors: [
    {
      key: "standard",
      relativePath: "resources/references/requirements.md",
      base: "project",
      versionPolicy: "pinAtOpen",
      requiredFor: ["product"],
    },
  ],
} satisfies LinxSuiteV2Configuration;

const authority = { environmentId: "environment", actor: "maintainer", canManageExperts: true };

const withServices = <A, E>(
  run: () => Effect.Effect<
    A,
    E,
    SuiteV2Service | ExpertSnapshotService | SkillPackageService | LinxSqlClient
  >,
) =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    const sql = yield* LinxSqlClient;
    const experts = yield* ExpertSnapshotService;
    const skills = yield* SkillPackageService;
    const emptyAssembly = yield* skills.resolveV2Assembly([]);
    yield* freezeExpertAssembly(sql, emptyAssembly);
    const now = "2026-12-10T12:00:00Z";
    for (const seat of [coordinator, specialist, { ...specialist, expertId: "replacement" }]) {
      const snapshot = yield* experts.createV2({
        expertId: seat.expertId,
        revision: 1,
        assemblyHash: emptyAssembly.assemblyHash,
        configuration: {
          title: seat.title,
          description: "",
          roleType: seat.roleType,
          persona: "Follow the task.",
          instructions: "",
          roleSource: null,
          skillRoots: [],
          references: [],
          nativeTools: [],
          mcpGrants: [],
        },
      });
      yield* sql`
        INSERT INTO expert_definitions
          (expert_id, current_revision, title, archived_at, created_at, updated_at)
        VALUES (${seat.expertId}, 1, ${seat.title}, NULL, ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO expert_revisions (expert_id, revision, snapshot_id, created_at)
        VALUES (${seat.expertId}, 1, ${snapshot.snapshotId}, ${now})
      `;
    }
    return yield* run();
  }).pipe(
    Effect.provide(
      Layer.unwrap(
        Effect.sync(() => {
          const resourceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-suite-v2-"));
          const resources = resourcesLayer(resourceDir);
          const skills = skillPackageLayer.pipe(Layer.provide(resources));
          return suiteLayer.pipe(
            Layer.provideMerge(expertLayer),
            Layer.provideMerge(skills),
            Layer.provideMerge(resources),
            Layer.provideMerge(linxSqliteLayer(":memory:")),
            Layer.provide(NodeServices.layer),
          );
        }),
      ),
    ),
  );

it.effect("validates explicit seats by registered driver without requiring the engine online", () =>
  withServices(() =>
    Effect.gen(function* () {
      const service = yield* SuiteV2Service;
      const drivers = new Map([
        ["slot-a", "pi"],
        ["slot-b", "codex"],
        ["slot-c", "claudeAgent"],
        ["slot-d", "other"],
      ]);
      const getInstance = (instanceId: ProviderInstanceId) => {
        const driver = drivers.get(instanceId);
        return Effect.succeed(
          driver === undefined ? undefined : { driverKind: ProviderDriverKind.make(driver) },
        );
      };
      const selection = (id: string) => ({ instanceId: ProviderInstanceId.make(id), model: "pi" });
      const input = (lead: string, member: string) => ({
        clientRequestId: `publish-${lead}-${member}`,
        configuration: {
          ...configuration,
          coordinator: { ...coordinator, modelSelection: selection(lead) },
          specialists: [{ ...specialist, modelSelection: selection(member) }],
        },
      });
      for (const lead of ["slot-b", "slot-c", "slot-d", "missing"]) {
        const error = yield* Effect.flip(
          service.publish(input(lead, "slot-b"), authority, getInstance),
        );
        assert.equal(error._tag, "LinxSuitePolicyError");
        assert.match(error.message, /lead/);
      }
      for (const member of ["missing", "slot-d"]) {
        const error = yield* Effect.flip(
          service.publish(input("slot-a", member), authority, getInstance),
        );
        assert.equal(error._tag, "LinxSuitePolicyError");
        assert.match(error.message, /product/);
      }
      const valid = input("slot-a", "slot-b");
      assert.equal(
        (yield* Effect.flip(service.publish(valid, authority)))._tag,
        "LinxSuitePolicyError",
      );
      assert.deepEqual(yield* service.list(), []);
      for (const member of ["slot-a", "slot-b", "slot-c"]) {
        yield* service.publish(input("slot-a", member), authority, getInstance);
      }
      drivers.set("slot-a", "codex");
      assert.equal((yield* service.publish(valid, authority, getInstance)).revision, 1);
      const changed = { ...valid, clientRequestId: "new-request" };
      assert.equal(
        (yield* Effect.flip(service.publish(changed, authority, getInstance)))._tag,
        "LinxSuitePolicyError",
      );
    }),
  ),
);

it.effect(
  "deduplicates publications within authority, preserves revision history, and rejects stale updates",
  () =>
    withServices(() =>
      Effect.gen(function* () {
        const service = yield* SuiteV2Service;
        const input = { clientRequestId: "publish-1", configuration };
        const [first, replayed] = yield* Effect.all(
          [service.publish(input, authority), service.publish(input, authority)],
          { concurrency: 2 },
        );
        assert.deepEqual(first, replayed);
        assert.equal(first.revision, 1);
        assert.equal(
          (yield* Effect.flip(service.publish(input, { ...authority, canManageExperts: false })))
            ._tag,
          "LinxExpertWriteForbiddenError",
        );
        const altered = { ...configuration, name: "Renamed team" };
        assert.equal(
          (yield* Effect.flip(service.publish({ ...input, configuration: altered }, authority)))
            ._tag,
          "LinxIdempotencyConflictError",
        );
        const other = yield* service.publish(input, { ...authority, actor: "another-maintainer" });
        assert.notEqual(other.suiteId, first.suiteId);
        const update = {
          suiteId: first.suiteId,
          expectedRevision: 1,
          clientRequestId: "publish-2",
          configuration: { ...altered, specialists: [{ ...specialist, title: "Product Owner" }] },
        };
        const second = yield* service.publish(update, authority);
        assert.equal(second.revision, 2);
        assert.deepEqual(yield* service.getRevision(first.suiteId, 1), first);
        assert.deepEqual(yield* service.publish(update, authority), second);
        assert.equal(
          (yield* Effect.flip(service.publish({ ...update, clientRequestId: "stale" }, authority)))
            ._tag,
          "LinxRevisionConflictError",
        );
      }),
    ),
);

it.effect(
  "checks Suite seat identities across removed revisions and refuses corrupt revision content",
  () =>
    withServices(() =>
      Effect.gen(function* () {
        const service = yield* SuiteV2Service;
        const sql = yield* LinxSqlClient;
        const suite = yield* service.publish(
          { clientRequestId: "first", configuration },
          authority,
        );
        yield* service.publish(
          {
            suiteId: suite.suiteId,
            expectedRevision: 1,
            clientRequestId: "second",
            configuration: {
              ...configuration,
              specialists: [{ ...specialist, memberKey: "new-seat" }],
              referenceSelectors: [],
            },
          },
          authority,
        );
        const rejected = yield* Effect.flip(
          service.publish(
            {
              suiteId: suite.suiteId,
              expectedRevision: 2,
              clientRequestId: "third",
              configuration: {
                ...configuration,
                specialists: [{ ...specialist, expertId: "replacement" }],
              },
            },
            authority,
          ),
        );
        assert.equal(rejected._tag, "LinxSuitePolicyError");
        assert.match(rejected.message, /cannot change its Expert identity/);
        yield* sql`
        UPDATE suite_v2_revisions SET configuration_hash = 'altered'
        WHERE suite_id = ${suite.suiteId} AND revision = 1
      `;
        assert.equal(
          (yield* Effect.flip(service.getRevision(suite.suiteId, 1)))._tag,
          "LinxSnapshotIntegrityError",
        );
      }),
    ),
);

it.effect(
  "continues revision numbering on an explicit upgrade and preserves legacy revisions",
  () =>
    withServices(() =>
      Effect.gen(function* () {
        const service = yield* SuiteV2Service;
        const sql = yield* LinxSqlClient;
        yield* sql`
        INSERT INTO suite_definitions
          (suite_id, name, current_revision, created_at, updated_at)
        VALUES ('legacy-suite', 'Legacy', 2, 'created', 'updated')
      `;
        assert.deepEqual(yield* service.list(), []);

        yield* sql`
        INSERT INTO suite_revisions
          (suite_id, revision, lead_expert_id, lead_expert_revision, members_json, policy_json, created_at)
        VALUES ('legacy-suite', 2, 'legacy-lead', 1, '[]', '{}', 'updated')
      `;
        const revision = yield* service.publish(
          {
            suiteId: "legacy-suite",
            expectedRevision: 2,
            clientRequestId: "upgrade",
            configuration,
          },
          authority,
        );
        assert.equal(revision.suiteId, "legacy-suite");
        assert.equal(revision.revision, 3);
        const currentSummary = {
          suiteId: revision.suiteId,
          name: configuration.name,
          currentRevision: 3,
          archived: false,
        };
        assert.deepEqual(yield* service.list(), [currentSummary]);
        yield* service.assertActive("legacy-suite");
        yield* service.archive(revision.suiteId, 3, authority);
        assert.deepEqual(yield* service.list(), [{ ...currentSummary, archived: true }]);
        assert.deepEqual(yield* service.listActive(), []);
        assert.deepEqual(
          yield* sql`
        SELECT lead_expert_id FROM suite_revisions WHERE suite_id = 'legacy-suite' AND revision = 2
      `,
          [{ lead_expert_id: "legacy-lead" }],
        );
        assert.isNull(yield* service.getRevision("legacy-suite", 2));
        assert.equal(
          (yield* Effect.flip(service.assertActive("legacy-suite")))._tag,
          "LinxDefinitionArchivedError",
        );
      }),
    ),
);

it.effect("rejects invalid seat, workflow and selector configurations before persisting", () =>
  withServices(() =>
    Effect.gen(function* () {
      const service = yield* SuiteV2Service;
      const workflow = {
        workflowId: "requirements-review",
        title: "Requirements review",
        description: "Review requirements before delivery.",
        skillRef: {
          packageId: "skill_dddddddddddddddddddddddd",
          revision: 1,
          contentHash: "d".repeat(64),
        },
      } as const;
      const bad = [
        {
          value: { ...configuration, specialists: [{ ...specialist, memberKey: "lead" }] },
          error: "LinxSuitePolicyError",
        },
        {
          value: { ...configuration, specialists: [{ ...specialist, enabled: false }] },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            specialists: [{ ...specialist, expertId: "coordinator" }],
          },
          error: "LinxDependencyMissingError",
        },
        {
          value: { ...configuration, specialists: [{ ...specialist, persona: "Shadow role." }] },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            workflows: [{ ...workflow, workflowId: "Not A Slug" }],
          },
          error: "LinxSuitePolicyError",
        },
        {
          value: { ...configuration, workflows: [workflow, workflow] },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            coordinator: { ...coordinator, sandbox: "workspace-write" },
          },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            coordinator: { ...coordinator, runtimeMode: "auto-accept-edits" },
          },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            policy: { ...configuration.policy, sandbox: "workspace-write" },
            specialists: [{ ...specialist, runtimeMode: "auto" }],
          },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            referenceSelectors: [
              { ...configuration.referenceSelectors[0]!, relativePath: "resources/../private.md" },
            ],
          },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            referenceSelectors: [
              { ...configuration.referenceSelectors[0]!, requiredFor: ["unknown"] },
            ],
          },
          error: "LinxSuitePolicyError",
        },
        {
          value: {
            ...configuration,
            policy: { ...configuration.policy, sandbox: "workspace-write" },
          },
          error: "LinxSuitePolicyError",
        },
      ] as const;
      for (const [index, row] of bad.entries()) {
        const error = yield* Effect.flip(
          service.publish(
            {
              clientRequestId: `invalid-${index}`,
              configuration: row.value,
            },
            authority,
          ),
        );
        assert.equal(error._tag, row.error);
      }
      const sql = yield* LinxSqlClient;
      assert.deepEqual(yield* sql`SELECT suite_id FROM suite_definitions`, []);
      assert.deepEqual(yield* sql`SELECT suite_id FROM suite_publish_receipts`, []);
    }),
  ),
);

it.effect("resolves enabled seat snapshots and rechecks current archives", () =>
  withServices(() =>
    Effect.gen(function* () {
      const service = yield* SuiteV2Service;
      const sql = yield* LinxSqlClient;
      const withDisabled = {
        ...configuration,
        specialists: [
          specialist,
          { ...specialist, memberKey: "disabled", expertId: "replacement", enabled: false },
        ],
      };
      const published = yield* service.publish(
        { clientRequestId: "seats", configuration: withDisabled },
        authority,
      );
      yield* service.assertActive(published.suiteId);
      assert.deepEqual(
        (yield* service.resolveSeats(withDisabled, true)).map(({ memberKey }) => memberKey),
        ["lead", "product"],
      );
      yield* sql`UPDATE expert_definitions SET archived_at = 'archived' WHERE expert_id = ${specialist.expertId}`;
      assert.equal(
        (yield* Effect.flip(service.resolveSeats(withDisabled, true)))._tag,
        "LinxDependencyMissingError",
      );
      yield* sql`UPDATE suite_definitions SET archived_at = 'archived' WHERE suite_id = ${published.suiteId}`;
      assert.equal(
        (yield* Effect.flip(service.assertActive(published.suiteId)))._tag,
        "LinxDefinitionArchivedError",
      );
    }),
  ),
);

const writeWorkflowSkill = (root: string): void => {
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "linx-skill.json"),
    JSON.stringify({ name: "Review runbook", version: "1.0.0", entry: "SKILL.md" }),
  );
  NodeFS.writeFileSync(NodePath.join(root, "SKILL.md"), "# Review runbook\n\nRead only.\n");
};

it.effect("freezes Workflow Skill assemblies and rejects widening seat sandboxes", () =>
  withServices(() =>
    Effect.gen(function* () {
      const service = yield* SuiteV2Service;
      const skills = yield* SkillPackageService;
      const sql = yield* LinxSqlClient;
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-workflow-"));
      try {
        writeWorkflowSkill(directory);
        const imported = yield* skills.importDirectory(directory);
        assert.isDefined(imported.importedRef);
        const workflow = {
          workflowId: "requirements-review",
          title: "Requirements review",
          description: "Review requirements before delivery.",
          skillRef: imported.importedRef!,
        };
        const published = yield* service.publish(
          {
            clientRequestId: "workflow-suite",
            configuration: { ...configuration, workflows: [workflow] },
          },
          authority,
        );
        const resolved = yield* service.resolveWorkflows(published.configuration, true);
        assert.deepEqual(
          resolved.map(({ workflowId, packageId, revision, contentHash }) => ({
            workflowId,
            packageId,
            revision,
            contentHash,
          })),
          [
            {
              workflowId: "requirements-review",
              packageId: imported.importedRef!.packageId,
              revision: imported.importedRef!.revision,
              contentHash: imported.importedRef!.contentHash,
            },
          ],
        );
        assert.deepEqual(
          yield* sql<{ workflow_id: string }>`
            SELECT workflow_id FROM suite_v2_workflow_assemblies
            WHERE suite_id = ${published.suiteId}
          `,
          [{ workflow_id: "requirements-review" }],
        );
        const widened = yield* Effect.flip(
          service.publish(
            {
              clientRequestId: "widen",
              configuration: {
                ...configuration,
                policy: { ...configuration.policy, sandbox: "read-only" },
                coordinator: { ...coordinator, sandbox: "workspace-write" },
              },
            },
            authority,
          ),
        );
        assert.equal(widened._tag, "LinxSuitePolicyError");
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    }),
  ),
);

it.effect("rejects Workflows whose closures collide with the Coordinator or each other", () =>
  withServices(() =>
    Effect.gen(function* () {
      const service = yield* SuiteV2Service;
      const skills = yield* SkillPackageService;
      const sql = yield* LinxSqlClient;
      const experts = yield* ExpertSnapshotService;
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-workflow-collision-"));
      const write = (directoryName: string, version: string) => {
        const directory = NodePath.join(root, directoryName);
        NodeFS.mkdirSync(directory, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(directory, "linx-skill.json"),
          JSON.stringify({ name: "delivery-review", version, entry: "SKILL.md" }),
        );
        NodeFS.writeFileSync(NodePath.join(directory, "SKILL.md"), "# delivery-review\n");
        return directory;
      };
      try {
        const first = yield* skills.importDirectory(write("review-v1", "1.0.0"));
        const second = yield* skills.importDirectory(write("review-v2", "2.0.0"));
        assert.isDefined(first.importedRef);
        assert.isDefined(second.importedRef);
        assert.notEqual(first.packageId, second.packageId);
        const coordinatorAssembly = yield* skills.resolveV2Assembly([first.importedRef!]);
        yield* freezeExpertAssembly(sql, coordinatorAssembly);
        const coordinatorSnapshot = yield* experts.createV2({
          expertId: "coordinator",
          revision: 2,
          assemblyHash: coordinatorAssembly.assemblyHash,
          configuration: {
            title: coordinator.title,
            description: "",
            roleType: "coordinator",
            persona: "Follow the task.",
            instructions: "",
            roleSource: null,
            skillRoots: [first.importedRef!],
            references: [],
            nativeTools: [],
            mcpGrants: [],
          },
        });
        yield* sql`
          INSERT INTO expert_revisions (expert_id, revision, snapshot_id, created_at)
          VALUES ('coordinator', 2, ${coordinatorSnapshot.snapshotId}, '2026-12-10T12:00:00Z')
        `;
        yield* sql`
          UPDATE expert_definitions SET current_revision = 2 WHERE expert_id = 'coordinator'
        `;
        const collision = {
          ...configuration,
          coordinator: { ...coordinator, expertRevision: 2 },
          workflows: [
            {
              workflowId: "first",
              title: "first",
              description: "first runbook",
              skillRef: second.importedRef!,
            },
          ],
        };
        const firstError = yield* Effect.flip(
          service.publish(
            { clientRequestId: "workflow-collision", configuration: collision },
            authority,
          ),
        );
        assert.equal(firstError._tag, "LinxSuitePolicyError");
        assert.match(firstError.message, /conflicting Skill names/);
        const safe = yield* service.publish(
          {
            clientRequestId: "workflow-safe",
            configuration: {
              ...collision,
              workflows: [{ ...collision.workflows[0]!, skillRef: first.importedRef! }],
            },
          },
          authority,
        );
        const secondError = yield* Effect.flip(
          service.publish(
            {
              clientRequestId: "workflow-collision-update",
              suiteId: safe.suiteId,
              expectedRevision: safe.revision,
              configuration: collision,
            },
            authority,
          ),
        );
        assert.equal(secondError._tag, "LinxSuitePolicyError");
        assert.match(secondError.message, /conflicting Skill names/);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  ),
);
