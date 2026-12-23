// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test allocates a temporary Linx resource root.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test allocates a temporary Linx resource root.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  ChatAttachmentId,
  type LinxFailure,
  type LinxLaunchThreadInput,
  type OrchestrationV2AppThread,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Option from "effect/Option";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { resolveStandaloneExpertPolicy } from "./StandaloneExpertPolicy.ts";

import {
  ExpertDefinitionService,
  layer as definitionLayer,
} from "../expert/ExpertDefinitionService.ts";
import { ExpertSnapshotService, layer as expertLayer } from "../expert/ExpertSnapshotService.ts";
import { layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { LinxSqlClient, layer as linxSqliteLayer } from "../persistence/LinxSqlite.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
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
  } as NonNullable<LinxLaunchThreadInput["modelSelection"]>,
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
  expertAdapter?: Pick<ThreadLauncher["Service"], "assertProjectAccess" | "resolveExpertModel">,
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
        ...expertAdapter,
        isolatedSkillEnvironment: () => Effect.sync(isolatedSkillEnvironment),
        launch: (request) => launch(request, bindings),
      });
    }),
  ).pipe(Layer.provideMerge(core));
  return launchLayer.pipe(
    Layer.provideMerge(launcher),
    Layer.provideMerge(linxSqliteLayer(":memory:")),
    Layer.provideMerge(NodeServices.layer),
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
    const withEmptyAttachments = input("request-1");
    const third = yield* launches.launch({
      ...withEmptyAttachments,
      snapshotId: snapshot.snapshotId,
      initialMessage: {
        text: withEmptyAttachments.initialMessage.text,
        attachments: [],
      },
    });
    assert.isTrue(sawBinding);
    assert.equal(calls, 1);
    assert.equal(first.threadId, second.threadId);
    assert.equal(first.threadId, third.threadId);
    assert.isTrue(third.resumed);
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

it.effect("binds Expert v2 identity before dispatch and rechecks access before replay", () => {
  const principal = {
    environmentId: "environment",
    actor: "actor",
    canManageExperts: true,
    canReadProjectFiles: true,
    canWriteProjectFiles: true,
  };
  const explicit = input("explicit").modelSelection!;
  let denied = false;
  let calls = 0;
  let supported = false;
  const layer = stack(
    (request, bindings) =>
      Effect.gen(function* () {
        calls++;
        assert.equal(request.input.modelSelection.model, "chosen-preference");
        assert.deepEqual(request.skillAccess, { mode: "toolkit" });
        const binding = yield* bindings.getBinding(request.threadId).pipe(Effect.orDie);
        assert.equal(binding?.snapshotId, request.input.snapshotId);
        assert.isNull(binding?.suiteSnapshotId);
        assert.isNull(binding?.memberKey);
        assert.isNull(binding?.parentThreadId);
        return { resumed: false, runId: "expert-v2-run" };
      }),
    () =>
      supported
        ? {
            nativeSkillDiscoveryDisabled: true,
            authenticatedTextToolkit: true,
            expertPolicyEnforced: true,
          }
        : null,
    {
      assertProjectAccess: () =>
        denied
          ? Effect.fail({ code: "forbidden", message: "Project access changed." })
          : Effect.void,
      resolveExpertModel: ({ modelSelection }, preferred) => {
        if (modelSelection !== undefined)
          return Effect.fail({ code: "provider_unavailable", message: "Explicit model is stale." });
        return Effect.succeed(preferred ?? explicit);
      },
    },
  );
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    const definitions = yield* ExpertDefinitionService;
    const launches = yield* LinxLaunchService;
    const sql = yield* LinxSqlClient;
    const source = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-script-"));
    const skills = yield* SkillPackageService;
    NodeFS.mkdirSync(NodePath.join(source, "scripts"));
    NodeFS.writeFileSync(
      NodePath.join(source, "linx-skill.json"),
      JSON.stringify({
        name: "scripted",
        version: "1.0.0",
        entry: "SKILL.md",
      }),
    );
    NodeFS.writeFileSync(NodePath.join(source, "SKILL.md"), "Frozen instructions");
    NodeFS.writeFileSync(NodePath.join(source, "scripts", "plan.py"), "print(42)");
    const { importedRef } = yield* skills
      .importDirectory(source)
      .pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(source, { recursive: true, force: true }))),
      );
    assert.isDefined(importedRef);
    const skillRoots = [importedRef];
    const { assembly } = yield* definitions.previewSkills({ skillRoots });
    const expert = yield* definitions.publishV2(
      {
        clientRequestId: "publish",
        approvedAssemblyHash: assembly.assemblyHash,
        configuration: {
          title: "Coordinator",
          description: "",
          roleType: "coordinator",
          persona: "Coordinate.",
          instructions: "Outline first.",
          roleSource: null,
          skillRoots,
          references: [],
          nativeTools: [],
          mcpGrants: [],
        },
        preferredModel: { ...explicit, model: "chosen-preference" },
      },
      principal,
    );
    const { modelSelection: _explicit, ...defaultRequest } = input("standalone");
    const request = {
      ...defaultRequest,
      snapshotId: expert.snapshotId,
      taskPermission: { chat: true, read: true, projectWrite: true },
    };
    assert.equal((yield* Effect.flip(launches.launch(request, principal))).code, "incompatible");
    assert.deepEqual(yield* sql`SELECT idempotency_key FROM linx_outbox`, []);
    supported = true;
    assert.equal(
      (yield* Effect.flip(launches.launch({ ...request, modelSelection: explicit }, principal)))
        .code,
      "provider_unavailable",
    );
    const first = yield* launches.launch(request, principal);
    const replay = yield* launches.launch(request, principal);
    const now = DateTime.makeUnsafe("2026-12-14T00:00:00Z");
    const threadId = ThreadId.make(first.threadId);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: request.projectId,
      providerInstanceId: explicit.instanceId,
      modelSelection: explicit,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      createdBy: "user",
      creationSource: "web",
      title: "Standalone Expert",
      runtimeMode: "full-access",
      interactionMode: "default",
      activeProviderThreadId: null,
      branch: null,
      worktreePath: null,
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: null,
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
    };
    const provider = {
      driverKind: "codex",
      enabled: true,
      managedExpertProfile: true,
      snapshot: {
        getSnapshot: Effect.succeed({
          instanceId: explicit.instanceId,
          driver: "codex",
          version: "0.177.3",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          status: "ready",
        }),
      },
    } as unknown as ProviderInstance;
    const registry = yield* ProviderInstanceRegistry.pipe(
      Effect.provide(
        Layer.mock(ProviderInstanceRegistry)({ getInstance: () => Effect.succeed(provider) }),
      ),
    );
    const resume = (current: OrchestrationV2AppThread) =>
      resolveStandaloneExpertPolicy(registry, current, explicit, {
        cwd: "/project",
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
      );
    const next = yield* resume(thread);
    assert.include(next.standaloneExpertInstructions, "scripted");
    assert.include(next.standaloneExpertInstructions, "full-access runtime policy");
    assert.include(
      next.standaloneExpertInstructions,
      "native file and command tools for project work",
    );
    assert.isTrue(next.expertNativeExecution);
    const deniedThread = {
      ...thread,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: thread.id,
        sideChat: true,
      },
    } as OrchestrationV2AppThread;
    assert.equal((yield* Effect.flip(resume(deniedThread)))._tag, "StandaloneExpertRefused");
    assert.equal(
      (yield* Effect.flip(resume({ ...thread, projectId: "elsewhere" as typeof thread.projectId })))
        ._tag,
      "StandaloneExpertRefused",
    );
    assert.equal(replay.threadId, first.threadId);
    assert.isTrue(replay.resumed);
    assert.equal(calls, 1);
    assert.equal(
      (yield* Effect.flip(launches.launch({ ...request, title: "Changed" }, principal))).code,
      "idempotency_conflict",
    );
    denied = true;
    assert.equal((yield* Effect.flip(launches.launch(request, principal))).code, "forbidden");
    assert.deepEqual(yield* sql`SELECT environment_id, run_id FROM expert_run_identities`, [
      { environment_id: principal.environmentId, run_id: "expert-v2-run" },
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "forwards Expert v2 attachments and Context after ACL checks and rejects changed input reuse",
  () => {
    const principal = {
      environmentId: "environment",
      actor: "actor",
      canManageExperts: true,
      canReadProjectFiles: true,
    };
    const explicit = input("explicit").modelSelection!;
    const projectId = ProjectId.make("project-1");
    const workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-context-"));
    NodeFS.writeFileSync(NodePath.join(workspace, "notes.md"), "notes");
    const foreignThread = ThreadId.make("foreign-thread");
    let calls = 0;
    const launched: Array<unknown> = [];
    const baseLayer = stack(
      (request) => {
        calls++;
        launched.push(request.input.initialMessage);
        return Effect.succeed({ resumed: false, runId: "expert-parity-run" });
      },
      () => ({
        nativeSkillDiscoveryDisabled: true,
        authenticatedTextToolkit: true,
        expertPolicyEnforced: true,
      }),
      {
        assertProjectAccess: () => Effect.void,
        resolveExpertModel: (_input, preferred) => Effect.succeed(preferred ?? explicit),
      },
    );
    const layer = baseLayer.pipe(
      Layer.provideMerge(
        Layer.succeed(ProjectionStoreV2, {
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              projectId: threadId === foreignThread ? ProjectId.make("other-project") : projectId,
              deletedAt: null,
            }),
        } as never),
      ),
      Layer.provideMerge(
        Layer.succeed(ProjectStoreV2, {
          get: (id: ProjectId) =>
            Effect.succeed(
              id === projectId
                ? Option.some({ workspaceRoot: workspace, deletedAt: null })
                : Option.none(),
            ),
        } as never),
      ),
    );
    return Effect.gen(function* () {
      yield* runLinxMigrations;
      const definitions = yield* ExpertDefinitionService;
      const launches = yield* LinxLaunchService;
      const sql = yield* LinxSqlClient;
      const { assembly } = yield* definitions.previewSkills({ skillRoots: [] });
      const expert = yield* definitions.publishV2(
        {
          clientRequestId: "publish-parity",
          approvedAssemblyHash: assembly.assemblyHash,
          configuration: {
            title: "Parity Reviewer",
            description: "",
            roleType: "coordinator",
            persona: "Review.",
            instructions: "Review.",
            roleSource: null,
            skillRoots: [],
            references: [],
            nativeTools: [],
            mcpGrants: [],
          },
          preferredModel: explicit,
        },
        principal,
      );
      const { modelSelection: _model, ...withoutModel } = input("context-parity");
      const request = { ...withoutModel, snapshotId: expert.snapshotId };

      const invalidAttachment = yield* Effect.flip(
        launches.launch(
          {
            ...request,
            initialMessage: {
              text: "Check it",
              attachments: [
                {
                  type: "file",
                  id: ChatAttachmentId.make("not-a-valid-id"),
                  name: "notes.txt",
                  mimeType: "text/plain",
                  sizeBytes: 1,
                },
              ],
            },
          },
          principal,
        ),
      );
      assert.equal(invalidAttachment.code, "invalid_request");

      const foreignContext = yield* Effect.flip(
        launches.launch(
          {
            ...request,
            initialMessage: {
              text: "Read the foreign thread",
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId: "thread-foreign" as never,
                    label: "Foreign",
                    kind: "thread",
                    environmentId: principal.environmentId as never,
                    threadId: foreignThread,
                    title: "Foreign",
                  },
                ],
              },
            },
          },
          principal,
        ),
      );
      assert.equal(foreignContext.code, "forbidden");
      assert.equal(calls, 0);
      assert.deepEqual(yield* sql`SELECT idempotency_key FROM linx_outbox`, []);

      const pendingId = createPendingAttachmentId("png");
      const attachment = {
        type: "image" as const,
        id: ChatAttachmentId.make(pendingId),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const message = {
        text: "Inspect the screenshot and notes.",
        attachments: [attachment],
        context: {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: "mention-1" as never,
              label: "notes.md",
              kind: "mention" as const,
              path: "notes.md",
            },
          ],
        },
      };
      const first = yield* launches.launch({ ...request, initialMessage: message }, principal);
      assert.equal(calls, 1);
      assert.equal(first.resumed, false);
      assert.lengthOf(launched, 1);
      assert.deepEqual(launched[0], message);

      const conflict = yield* Effect.flip(
        launches.launch(
          {
            ...request,
            initialMessage: {
              ...message,
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId: "mention-1" as never,
                    label: "notes.md",
                    kind: "mention",
                    path: "notes.md",
                  },
                  {
                    version: 1,
                    contextId: "thread-same" as never,
                    label: "Same project",
                    kind: "thread",
                    environmentId: principal.environmentId as never,
                    threadId: ThreadId.make("same-project-thread"),
                    title: "Same project",
                  },
                ],
              },
            },
          },
          principal,
        ),
      );
      assert.equal(conflict.code, "idempotency_conflict");
      assert.equal(calls, 1);
    }).pipe(Effect.provide(layer));
  },
);
