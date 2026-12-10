// @effect-diagnostics nodeBuiltinImport:off - the test allocates a temporary Linx resource root.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { LinxFailure, LinxLaunchThreadInput } from "@t3tools/contracts";

import {
  ExpertDefinitionService,
  layer as definitionLayer,
} from "../expert/ExpertDefinitionService.ts";
import { ExpertSnapshotService, layer as expertLayer } from "../expert/ExpertSnapshotService.ts";
import { layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient, layer as linxSqliteLayer } from "../persistence/LinxSqlite.ts";
import {
  type IsolatedSkillEnvironment,
  SkillPackageService,
  layer as skillPackageLayer,
} from "../skill/SkillPackageService.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { LinxLaunchService, layer as launchLayer } from "./LinxLaunchService.ts";
import { layer as bindingLayer, ThreadBindingRepository } from "./ThreadBindingRepository.ts";
import {
  ThreadLauncher,
  type LinxThreadLaunchOutcome,
  type LinxThreadLaunchRequest,
} from "./ThreadLauncher.ts";

const input = (clientRequestId: string): LinxLaunchThreadInput => ({
  clientRequestId,
  snapshotId: "snapshot-placeholder",
  projectId: "project-1" as LinxLaunchThreadInput["projectId"],
  title: "First Linx thread",
  modelSelection: {
    instanceId: "codex",
    model: "gpt-5",
  } as LinxLaunchThreadInput["modelSelection"],
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root" },
  initialMessage: { text: "Report the expert context." },
});

const stack = (
  launch: (
    request: LinxThreadLaunchRequest,
    bindings: ThreadBindingRepository["Service"],
  ) => Effect.Effect<LinxThreadLaunchOutcome, LinxFailure>,
  isolatedSkillEnvironment: () => IsolatedSkillEnvironment | null = () => null,
) => {
  const resourceDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-launch-"));
  const resources = resourcesLayer(resourceDir);
  const skills = skillPackageLayer.pipe(Layer.provide(resources));
  const definitions = definitionLayer.pipe(
    Layer.provide(skills),
    Layer.provide(expertLayer),
    Layer.provide(resources),
  );
  const core = Layer.mergeAll(expertLayer, bindingLayer, skills, definitions, resources);
  const launcher = Layer.effect(
    ThreadLauncher,
    Effect.gen(function* () {
      const bindings = yield* ThreadBindingRepository;
      return ThreadLauncher.of({
        isolatedSkillEnvironment: () => Effect.sync(isolatedSkillEnvironment),
        launch: (request) => launch(request, bindings),
      });
    }),
  ).pipe(Layer.provideMerge(core));
  return launchLayer.pipe(
    Layer.provideMerge(launcher),
    Layer.provideMerge(linxSqliteLayer(":memory:")),
    Layer.provide(NodeServices.layer),
  );
};

it.effect("persists the binding before calling the launcher and is idempotent", () => {
  let calls = 0;
  let sawBinding = false;
  const layer = stack((request, bindings) =>
    Effect.gen(function* () {
      calls += 1;
      sawBinding = (yield* bindings.getBinding(request.threadId).pipe(Effect.orDie)) !== null;
      return { resumed: false, runId: "run-1" };
    }),
  );
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const snapshots = yield* ExpertSnapshotService;
    const launches = yield* LinxLaunchService;
    const snapshot = yield* snapshots.create({
      expertId: "expert-1",
      revision: 1,
      persona: "Review carefully.",
      references: [],
      skillSelection: [],
      mcpGrants: [],
      connectionRevisions: {},
    });
    const first = yield* launches.launch({
      ...input("request-1"),
      snapshotId: snapshot.snapshotId,
    });
    const second = yield* launches.launch({
      ...input("request-1"),
      snapshotId: snapshot.snapshotId,
    });
    assert.isTrue(sawBinding);
    assert.equal(calls, 1);
    assert.equal(first.threadId, second.threadId);
    assert.isFalse(first.resumed);
    assert.isTrue(second.resumed);
  }).pipe(Effect.provide(layer));
});

it.effect("launches old snapshots and rejects frozen assemblies before binding", () => {
  let calls = 0;
  const layer = stack(() =>
    Effect.sync(() => {
      calls++;
      return { resumed: false, runId: null };
    }),
  );
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const definitions = yield* ExpertDefinitionService;
    const launches = yield* LinxLaunchService;
    const config = {
      title: "Reviewer",
      persona: "Review carefully.",
      references: [],
      mcpGrants: [],
    };
    const old = yield* definitions.save({ ...config, skillSelection: [] });
    const snapshots = yield* ExpertSnapshotService;
    yield* snapshots.create({
      ...config,
      expertId: old.expertId,
      revision: 2,
      skillSelection: [],
      connectionRevisions: {},
    });
    const draft = { expertId: old.expertId, skillRoots: [] };
    const preview = yield* definitions.previewSkills(draft);
    const current = yield* definitions.publishSkills({
      ...config,
      ...draft,
      expectedRevision: old.currentRevision,
      approvedAssemblyHash: preview.assembly.assemblyHash,
    });

    assert.equal(current.currentRevision, 3);
    assert.equal((yield* snapshots.listLatest())[0]?.snapshotId, current.snapshotId);

    const denied = yield* Effect.flip(
      launches.launch({
        ...input("frozen"),
        snapshotId: current.snapshotId,
      }),
    );
    assert.equal(denied.code, "incompatible");
    assert.equal(calls, 0);
    const sql = yield* LinxSqlClient;
    assert.deepEqual(yield* sql`SELECT t3_thread_id FROM thread_expert_bindings`, []);
    assert.deepEqual(yield* sql`SELECT idempotency_key FROM linx_outbox`, []);
    yield* launches.launch({ ...input("legacy"), snapshotId: old.snapshotId });
    assert.equal(calls, 1);
  }).pipe(Effect.provide(layer));
});

it.effect("passes admitted access only after binding and records the original frozen lock", () => {
  let calls = 0;
  let available = true;
  const layer = stack(
    (request, bindings) =>
      Effect.gen(function* () {
        calls++;
        assert.deepEqual(request.skillAccess, { mode: "toolkit" });
        const binding = yield* bindings.getBinding(request.threadId).pipe(Effect.orDie);
        assert.equal(binding?.snapshotId, request.input.snapshotId);
        return { resumed: false, runId: "frozen-run" };
      }),
    () =>
      available ? { nativeSkillDiscoveryDisabled: true, authenticatedTextToolkit: true } : null,
  );
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const definitions = yield* ExpertDefinitionService;
    const launches = yield* LinxLaunchService;
    const bindings = yield* ThreadBindingRepository;
    const draft = { skillRoots: [] };
    const preview = yield* definitions.previewSkills(draft);
    const published = yield* definitions.publishSkills({
      ...draft,
      title: "Reviewer",
      persona: "Review carefully.",
      references: [],
      mcpGrants: [],
      approvedAssemblyHash: preview.assembly.assemblyHash,
    });
    const request = { ...input("admitted"), snapshotId: published.snapshotId };
    const first = yield* launches.launch(request);
    available = false;
    const replay = yield* launches.launch(request);
    assert.equal(first.threadId, replay.threadId);
    assert.isTrue(replay.resumed);
    assert.equal(calls, 1);
    const sql = yield* LinxSqlClient;
    assert.deepEqual(
      yield* sql`
        SELECT assembly_hash, assembly_json FROM run_skill_assemblies WHERE t3_run_id = 'frozen-run'
      `,
      [
        {
          assembly_hash: preview.assembly.assemblyHash,
          assembly_json: preview.assembly.assemblyJson,
        },
      ],
    );

    available = true;
    const conflict = yield* Effect.flip(
      launches.launch({ ...request, clientRequestId: "another-binding" }),
    );
    assert.equal(conflict.code, "launch_failed");
    assert.equal((yield* bindings.getOutbox("another-binding"))?.state, "pending");
    assert.deepEqual(
      yield* sql`SELECT t3_thread_id FROM run_skill_assemblies WHERE t3_run_id = 'frozen-run'`,
      [{ t3_thread_id: first.threadId }],
    );
  }).pipe(Effect.provide(layer));
});

it.effect.skipIf(process.geteuid === undefined || NodeFS.constants.O_NOFOLLOW === undefined)(
  "hands a verified nonempty directory to a file-only adapter",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-launch-files-")),
          ),
        ),
        (directory) =>
          Effect.sync(() => {
            const unseal = (path: string) => {
              NodeFS.chmodSync(path, 0o700);
              for (const entry of NodeFS.readdirSync(path, { withFileTypes: true })) {
                if (entry.isDirectory()) unseal(NodePath.join(path, entry.name));
              }
            };
            unseal(directory);
            NodeFS.rmSync(directory, { recursive: true, force: true });
          }),
      );
      const worktree = NodePath.join(dir, "worktree");
      const source = NodePath.join(dir, "source");
      const root = NodePath.join(dir, "projection");
      NodeFS.mkdirSync(worktree);
      NodeFS.mkdirSync(source);
      NodeFS.writeFileSync(
        NodePath.join(source, "linx-skill.json"),
        JSON.stringify({
          name: "reviewer",
          version: "1.0.0",
          entry: "SKILL.md",
        }),
      );
      NodeFS.writeFileSync(NodePath.join(source, "SKILL.md"), "Frozen reviewer.");
      let launched = false;
      const layer = stack(
        (request) =>
          Effect.sync(() => {
            const access = request.skillAccess;
            assert.equal(access?.mode, "files");
            if (access?.mode === "files") {
              assert.equal(
                NodeFS.readFileSync(
                  NodePath.join(access.directory, "reviewer", "SKILL.md"),
                  "utf8",
                ),
                "Frozen reviewer.",
              );
            }
            launched = true;
            return { resumed: false, runId: "projected-run" };
          }),
        () => ({ nativeSkillDiscoveryDisabled: true, fileDiscovery: { root, worktree } }),
      );

      yield* Effect.gen(function* () {
        yield* runLinxMigrations;
        const skills = yield* SkillPackageService;
        const definitions = yield* ExpertDefinitionService;
        const launches = yield* LinxLaunchService;
        const { importedRef } = yield* skills.importDirectory(source);
        assert.isDefined(importedRef);
        const draft = { skillRoots: [importedRef] };
        const preview = yield* definitions.previewSkills(draft);
        const published = yield* definitions.publishSkills({
          ...draft,
          title: "Reviewer",
          persona: "Review carefully.",
          references: [],
          mcpGrants: [],
          approvedAssemblyHash: preview.assembly.assemblyHash,
        });
        yield* launches.launch({ ...input("projected"), snapshotId: published.snapshotId });
        assert.isTrue(launched);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("returns a conflict for the same request id with a different payload", () => {
  const layer = stack(() => Effect.succeed({ resumed: false, runId: null }));
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const snapshots = yield* ExpertSnapshotService;
    const launches = yield* LinxLaunchService;
    const snapshot = yield* snapshots.create({
      expertId: "expert-1",
      revision: 1,
      persona: "Review carefully.",
      references: [],
      skillSelection: [],
      mcpGrants: [],
      connectionRevisions: {},
    });
    yield* launches.launch({ ...input("request-1"), snapshotId: snapshot.snapshotId });
    const failure = yield* Effect.flip(
      launches.launch({
        ...input("request-1"),
        snapshotId: snapshot.snapshotId,
        title: "Changed",
      }),
    );
    assert.equal(failure.code, "idempotency_conflict");
  }).pipe(Effect.provide(layer));
});

it.effect("retries a retryable launch with the original thread id", () => {
  let calls = 0;
  const layer = stack(() =>
    Effect.gen(function* () {
      calls += 1;
      if (calls === 1) {
        return yield* Effect.fail({
          code: "provider_unavailable",
          message: "offline",
        } satisfies LinxFailure);
      }
      return { resumed: true, runId: null };
    }),
  );
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const snapshots = yield* ExpertSnapshotService;
    const launches = yield* LinxLaunchService;
    const snapshot = yield* snapshots.create({
      expertId: "expert-1",
      revision: 1,
      persona: "Review carefully.",
      references: [],
      skillSelection: [],
      mcpGrants: [],
      connectionRevisions: {},
    });
    const first = yield* Effect.flip(
      launches.launch({ ...input("request-retry"), snapshotId: snapshot.snapshotId }),
    );
    assert.equal(first.code, "provider_unavailable");
    const retried = yield* launches.launch({
      ...input("request-retry"),
      snapshotId: snapshot.snapshotId,
    });
    assert.equal(calls, 2);
    assert.isTrue(retried.resumed);
  }).pipe(Effect.provide(layer));
});
