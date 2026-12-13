// @effect-diagnostics nodeBuiltinImport:off - the fixtures verify real SHA-256 digests.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  IsoDateTime,
  LinxSuiteProjectRelativePath,
  ProjectId,
  RunId,
  ThreadId,
  type LinxSuiteProjectRegistry,
  type LinxSuiteV2Configuration,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { layer as resourcesLayer } from "../persistence/LinxResourceStore.ts";
import { layer as sqlLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { layer as contextLayer, SuiteContextService } from "./SuiteContextService.ts";
import {
  canReadSuiteReference,
  incomingSuiteReferenceGrant,
  outgoingSuiteReference,
  resolveSuiteScope,
  suiteReferenceGrant,
  validSuiteProjectRegistry,
} from "./SuiteProjectRegistry.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";

const folder = (root: string, readers: ReadonlyArray<string> | null = null) => ({
  root,
  readers,
  definition: "definition.md",
  index: "index.md",
});
const seat = { suiteId: "suite-a", memberKey: "product" };
const registry = {
  readers: null,
  projectEntry: "welcome.md",
  projectIndex: "index.md",
  initiatives: [{ initiativeId: "initiative-a", ...folder("work/a", ["member-a"]) }],
  tasks: [
    { taskId: "task-a", initiativeId: "initiative-a", ...folder("work/a/task-a") },
    { taskId: "task-b", initiativeId: "initiative-a", ...folder("work/a/task-b") },
    { taskId: "standalone", ...folder("standalone") },
  ],
  references: [
    { relativePath: "work/a/index.md", readers: null, seats: null },
    { relativePath: "work/a/task-a/notes.md", readers: ["member-a"], seats: [seat] },
    { relativePath: "work/a/task-b/notes.md", readers: null, seats: null },
    { relativePath: "welcome.md", readers: null, seats: null },
  ],
} satisfies LinxSuiteProjectRegistry;
const task = { kind: "task", taskId: "task-a", initiativeId: "initiative-a" } as const;

it("requires a registered task's exact parent and inherits the parent's current grant", () => {
  expect(validSuiteProjectRegistry(registry)).toBe(true);
  expect(resolveSuiteScope(registry, task, "member-a")?.folder?.root).toBe("work/a/task-a");
  expect(resolveSuiteScope(registry, task, "member-b")).toBeNull();
  expect(resolveSuiteScope(registry, { kind: "task", taskId: "task-a" }, "member-a")).toBeNull();
  expect(resolveSuiteScope(registry, { ...task, initiativeId: "other" }, "member-a")).toBeNull();
  expect(resolveSuiteScope(null, task, "member-a")).toBeNull();
  expect(
    resolveSuiteScope(registry, { kind: "task", taskId: "standalone" }, "member-b")?.folder?.root,
  ).toBe("standalone");
  expect(
    validSuiteProjectRegistry({
      ...registry,
      tasks: [{ taskId: "unowned", ...folder("work/a/task-a") }],
    }),
  ).toBe(false);
});

it("permits only registered project, parent and current scope references with matching actor and seat", () => {
  const current = resolveSuiteScope(registry, task, "member-a")!;
  expect(suiteReferenceGrant(registry, current, "welcome.md")).toBeDefined();
  expect(suiteReferenceGrant(registry, current, "work/a/index.md")).toBeDefined();
  expect(suiteReferenceGrant(registry, current, "work/a/task-b/notes.md")).toBeUndefined();
  expect(suiteReferenceGrant(registry, {}, "work/a/task-a/notes.md")).toBeUndefined();
  expect(suiteReferenceGrant(null, {}, "unregistered.md")).toBeUndefined();

  const grant = suiteReferenceGrant(registry, current, "work/a/task-a/notes.md")!;
  expect(canReadSuiteReference(grant, "member-a", seat)).toBe(true);
  expect(canReadSuiteReference(grant, "member-a")).toBe(false);
  expect(canReadSuiteReference(grant, "member-a", { ...seat, suiteId: "suite-b" })).toBe(false);
  expect(canReadSuiteReference(grant, "member-b", seat)).toBe(false);

  expect(
    suiteReferenceGrant({ ...registry, references: [] }, current, "work/a/task-a/notes.md"),
  ).toBeUndefined();
});

it("rejects path aliases before filesystem normalization", () => {
  const valid = Schema.is(LinxSuiteProjectRelativePath);
  for (const invalid of [
    "~/secret.md",
    "docs/../secret.md",
    "docs//secret.md",
    "docs/名称\u2028/../secret.md",
  ]) {
    expect(valid(invalid)).toBe(false);
  }
  expect(valid("docs/名称.md")).toBe(true);
});

const sourceProjectId = ProjectId.make("source-project");
const targetProjectId = ProjectId.make("target-project");
const alias = "linked/requirements.md";
const targetPath = "work/a/task-a/notes.md";
const outgoing = { alias, targetProjectId, targetPath };
const inbound = { sourceProjectId, alias, targetPath, targetScope: task };

it("requires an exact reciprocal link, target scope and current target ACL", () => {
  const target = { ...registry, referenceLinks: { outbound: [], inbound: [inbound] } };
  const permission = incomingSuiteReferenceGrant(target, sourceProjectId, outgoing, "member-a");
  expect(permission?.scope).toEqual(task);
  expect(canReadSuiteReference(permission!.grant, "member-a", seat)).toBe(true);
  expect(canReadSuiteReference(permission!.grant, "member-a", { ...seat, memberKey: "lead" })).toBe(
    false,
  );
  expect(incomingSuiteReferenceGrant(target, sourceProjectId, outgoing, "member-b")).toBeNull();
  expect(incomingSuiteReferenceGrant(target, targetProjectId, outgoing, "member-a")).toBeNull();
  expect(
    incomingSuiteReferenceGrant(
      target,
      sourceProjectId,
      { ...outgoing, alias: "Linked/requirements.md" },
      "member-a",
    ),
  ).toBeNull();

  const wrongScope = {
    ...target,
    referenceLinks: {
      outbound: [],
      inbound: [{ ...inbound, targetScope: { ...task, taskId: "task-b" } }],
    },
  };
  expect(incomingSuiteReferenceGrant(wrongScope, sourceProjectId, outgoing, "member-a")).toBeNull();
  const transitive = {
    ...target,
    referenceLinks: { outbound: [{ ...outgoing, alias: targetPath }], inbound: [inbound] },
  };
  expect(incomingSuiteReferenceGrant(transitive, sourceProjectId, outgoing, "member-a")).toBeNull();
  expect(
    outgoingSuiteReference(
      { ...registry, referenceLinks: { outbound: [outgoing], inbound: [] } },
      "Linked/requirements.md",
    ),
  ).toEqual(outgoing);
});

const stamp = IsoDateTime.make("2026-12-11T00:00:00.000Z");
const makeProject = (projectId: ProjectId, workspaceRoot: string): ProjectRow => ({
  projectId,
  workspaceRoot,
  title: projectId,
  hasCustomTitle: false,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: stamp,
  updatedAt: stamp,
  deletedAt: null,
});
const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

it.effect(
  "pins a bilateral link and hides it after a remap, symlink replacement, or ACL revoke",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "linx-suite-links-" });
      const sourceRoot = path.join(root, "source");
      const targetRoot = path.join(root, "target");
      const targetFile = path.join(targetRoot, targetPath);
      const replacementPath = "work/a/task-a/replacement.md";
      const replacementFile = path.join(targetRoot, replacementPath);
      yield* fs.makeDirectory(sourceRoot);
      yield* fs.makeDirectory(path.dirname(targetFile), { recursive: true });
      yield* fs.writeFileString(targetFile, "Remote version one");
      yield* fs.writeFileString(replacementFile, "Remote unrelated version");
      const workspace = Layer.mock(WorkspaceFileSystem)({
        readFile: ({ cwd, relativePath, canonicalOnly }) =>
          Effect.gen(function* () {
            const target = path.join(cwd, relativePath);
            expect(canonicalOnly).toBe(true);
            const canonical = yield* fs.realPath(target).pipe(Effect.option);
            if (Option.isNone(canonical) || canonical.value !== target) {
              return { relativePath, contents: "", byteLength: 0, truncated: false, exists: false };
            }
            const content = yield* fs
              .readFileString(canonical.value)
              .pipe(Effect.orElseSucceed(() => ""));
            return {
              relativePath,
              contents: content,
              sha256: hash(content),
              byteLength: content.length,
              truncated: false,
            };
          }),
      });
      const configuration = {
        name: "Linked draft Suite",
        coordinator: {
          memberKey: "lead",
          roleType: "coordinator",
          expertId: "coord",
          expertRevision: 1,
          title: "Lead",
          enabled: true,
          responsibilities: "Coordinate",
        },
        specialists: [
          {
            memberKey: "product",
            roleType: "specialist",
            expertId: "expert",
            expertRevision: 1,
            title: "Product",
            enabled: true,
            responsibilities: "Read requirements",
          },
        ],
        instructions: "",
        policy: {
          maxActiveDelegations: 1,
          sandbox: "read-only",
          workspaceIsolation: "shared",
          approval: "never",
        },
        workflows: [],
        referenceSelectors: [
          {
            key: "remote",
            base: "project",
            relativePath: alias,
            versionPolicy: "pinAtOpen",
            requiredFor: ["product"],
          },
          {
            key: "remote-follow",
            base: "project",
            relativePath: alias,
            versionPolicy: "follow",
            requiredFor: [],
          },
        ],
      } satisfies LinxSuiteV2Configuration;
      const services = contextLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            workspace,
            resourcesLayer(root),
            Layer.mock(ProjectStoreV2)({
              get: (id) =>
                Effect.succeed(
                  id === sourceProjectId
                    ? Option.some(makeProject(id, sourceRoot))
                    : id === targetProjectId
                      ? Option.some(makeProject(id, targetRoot))
                      : Option.none(),
                ),
            }),
            Layer.mock(SuiteV2Service)({
              getRevision: () =>
                Effect.succeed({
                  schemaVersion: 2,
                  suiteId: seat.suiteId,
                  revision: 1,
                  configuration,
                  createdAt: stamp,
                }),
              assertActive: () => Effect.void,
              resolveSeats: () =>
                Effect.succeed([
                  {
                    memberKey: "product",
                    expertId: "expert",
                    revision: 1,
                    snapshotId: "seat-snapshot",
                    contentHash: "a".repeat(64),
                    assemblyHash: "b".repeat(64),
                  },
                ]),
              resolveWorkflows: () => Effect.succeed([]),
            }),
          ),
        ),
        Layer.provideMerge(sqlLayer(":memory:")),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const contexts = yield* SuiteContextService;
        const sql = yield* LinxSqlClient;
        const actor = {
          environmentId: "env",
          actor: "member-a",
          canReadProjectFiles: true,
          canManageSuiteProjectAccess: true,
        };
        const source = {
          ...registry,
          references: [{ relativePath: alias, readers: [actor.actor], seats: null }],
          referenceLinks: { outbound: [outgoing], inbound: [] },
        };
        const target = {
          ...registry,
          references: [
            { relativePath: targetPath, readers: [actor.actor], seats: null },
            { relativePath: replacementPath, readers: [actor.actor], seats: null },
          ],
          referenceLinks: { outbound: [], inbound: [inbound] },
        };
        yield* runLinxMigrations;
        yield* contexts.setProjectRegistry(
          { projectId: sourceProjectId, expectedRevision: 0, configuration: source },
          actor,
        );
        yield* contexts.setProjectRegistry(
          { projectId: targetProjectId, expectedRevision: 0, configuration: target },
          actor,
        );
        const request = {
          projectId: sourceProjectId,
          suiteId: seat.suiteId,
          revision: 1,
          scope: { kind: "project" },
          clientRequestId: "open-context",
        } as const;
        const opened = yield* contexts.open(request, actor);
        expect(opened.references).toEqual([
          {
            key: "remote",
            relativePath: alias,
            sha256: hash("Remote version one"),
            versionPolicy: "pinAtOpen",
          },
          {
            key: "remote-follow",
            relativePath: alias,
            sha256: null,
            versionPolicy: "follow",
          },
        ]);
        const context = yield* contexts.read(opened.suiteContextId);
        const run = { threadId: ThreadId.make("suite-root"), runId: RunId.make("run") };
        yield* sql`
        INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
        VALUES ('seat-snapshot', 'expert', 1, '{}', ${hash("expert")}, ${stamp})
      `;
        yield* sql`
        INSERT INTO thread_expert_bindings (t3_thread_id, snapshot_id, t3_project_id, suite_context_id, suite_snapshot_id, member_key, created_at)
        VALUES (${run.threadId}, 'seat-snapshot', ${sourceProjectId}, ${opened.suiteContextId}, ${opened.suiteSnapshotId}, 'product', ${stamp})
      `;
        yield* sql`
        INSERT INTO suite_v2_run_receipts (environment_id, run_id, thread_id, model_selection_json, provider_version)
        VALUES (${actor.environmentId}, ${run.runId}, ${run.threadId}, '{}', 'fixture')
      `;
        const read = () =>
          contexts.readSeatReference(
            context,
            "product",
            actor,
            run,
            "remote",
            hash("Remote version one"),
          );
        yield* fs.writeFileString(targetFile, "Remote version two");
        expect((yield* read()).content).toBe("Remote version one");
        const follow = () =>
          contexts.readSeatReference(context, "product", actor, run, "remote-follow");
        const followed = yield* follow();
        expect(followed.content).toBe("Remote version two");
        yield* fs.writeFileString(targetFile, "Remote version three");
        expect(yield* follow()).toEqual(followed);

        yield* fs.remove(targetFile);
        yield* fs.symlink(replacementFile, targetFile);
        expect((yield* contexts.open(request, actor)).references).toEqual([]);
        expect((yield* Effect.flip(read())).code).toBe("not_found");
        yield* fs.remove(targetFile);
        yield* fs.writeFileString(targetFile, "Remote version two");

        const revoked = { ...target, readers: [] };
        yield* contexts.setProjectRegistry(
          { projectId: targetProjectId, expectedRevision: 1, configuration: revoked },
          actor,
        );
        expect((yield* contexts.open(request, actor)).references).toEqual([]);
        expect((yield* Effect.flip(read())).code).toBe("not_found");
        expect((yield* Effect.flip(follow())).code).toBe("not_found");
        expect(yield* contexts.listRunReferences(context, "product", actor, run)).toEqual([]);

        yield* contexts.setProjectRegistry(
          {
            projectId: targetProjectId,
            expectedRevision: 2,
            configuration: {
              ...target,
              referenceLinks: {
                outbound: [],
                inbound: [{ ...inbound, targetPath: replacementPath }],
              },
            },
          },
          actor,
        );
        yield* contexts.setProjectRegistry(
          {
            projectId: sourceProjectId,
            expectedRevision: 1,
            configuration: {
              ...source,
              referenceLinks: {
                ...source.referenceLinks,
                outbound: [{ ...outgoing, targetPath: replacementPath }],
              },
            },
          },
          actor,
        );
        const replay = yield* contexts.open(request, actor);
        expect(replay.suiteContextId).toBe(opened.suiteContextId);
        expect(replay.references).toEqual([]);
        expect((yield* Effect.flip(read())).code).toBe("not_found");
        const reopened = yield* contexts.open(
          { ...request, clientRequestId: "after-remap" },
          actor,
        );
        expect(reopened.references[0]?.sha256).toBe(hash("Remote unrelated version"));
      }).pipe(Effect.provide(services));
    }).pipe(Effect.provide(NodeServices.layer)),
);
