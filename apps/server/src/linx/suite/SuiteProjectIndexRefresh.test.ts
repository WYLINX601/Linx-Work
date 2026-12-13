// @effect-diagnostics nodeBuiltinImport:off - test revisions fingerprint raw workspace bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import {
  WorkspaceFileRevisionConflictError,
  WorkspaceFileSystem,
} from "../../workspace/WorkspaceFileSystem.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { LinxSqlClient, layer as sqliteLayer } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import {
  layer,
  renderSuiteProjectIndex,
  SuiteProjectIndexRefresh,
} from "./SuiteProjectIndexRefresh.ts";

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

it("updates only its managed lines and preserves surrounding Markdown and line endings", () => {
  const prefix = "# Project\r\n\r\nHuman prose.\r\n\r\n";
  const initial = renderSuiteProjectIndex(prefix);
  assert.isNotNull(initial);
  assert.isTrue(initial!.startsWith(prefix));
  assert.include(initial, WS_METHODS.linxSuitesGetProjectIndex);
  const suffix = "\r\nMore prose.\r\n";
  assert.equal(renderSuiteProjectIndex(initial! + suffix), initial! + suffix);
});

it("leaves malformed, edited, or duplicate marker regions alone", () => {
  const generated = renderSuiteProjectIndex("")!;
  for (const contents of [
    "<!-- linx-suite-project-index:begin -->\nImportant content",
    "inline " + generated,
    generated + generated,
    "```md\n" + generated + "```\n",
    "```md\nunterminated code\n",
    "<!-- unterminated comment\n",
    generated.replace("Suite publications", "Human review notes"),
  ]) {
    assert.isNull(renderSuiteProjectIndex(contents));
  }
});

it.effect("retains a pending refresh after CAS conflict and reconciles the registered file", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("index-project");
    const environmentId = "index-environment";
    const cwd = "/workspace/index";
    const stamp = "2026-12-11T00:00:00.000Z";
    const project: ProjectRow = {
      projectId,
      title: "Restricted project title",
      hasCustomTitle: false,
      workspaceRoot: cwd,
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
    };
    const fs = yield* FileSystem.FileSystem;
    const files = new Map([["Index.md", "# Project\n"]]);
    let attempts = 0;
    const dependencies = Layer.mergeAll(
      Layer.succeed(FileSystem.FileSystem, { ...fs, realPath: (path) => Effect.succeed(path) }),
      Layer.mock(ProjectStoreV2)({ get: () => Effect.succeedSome(project) }),
      Layer.mock(WorkspaceFileSystem)({
        readFile: Effect.fn("testIndex.readFile")(({ relativePath, canonicalOnly }) => {
          assert.isTrue(canonicalOnly);
          const contents = files.get(relativePath) ?? "";
          return Effect.succeed({
            relativePath,
            contents,
            exists: files.has(relativePath),
            byteLength: contents.length,
            truncated: false,
            sha256: hash(contents),
          });
        }),
        writeFile: Effect.fn("testIndex.writeFile")(function* (input) {
          assert.isTrue(input.canonicalOnly);
          assert.equal(input.cwd, cwd);
          assert.equal(input.expectedSha256, hash(files.get(input.relativePath) ?? ""));
          assert.notInclude(input.contents, project.title);
          if (++attempts === 1) {
            files.set("Index.md", "# Project\n\nA simultaneous human edit.\n");
            return yield* new WorkspaceFileRevisionConflictError({
              workspaceRoot: cwd,
              relativePath: input.relativePath,
              expectedSha256: input.expectedSha256 ?? null,
              actualSha256: hash(files.get("Index.md")!),
            });
          }
          files.set(input.relativePath, input.contents);
          return {
            relativePath: input.relativePath,
            sha256: hash(input.contents),
            byteLength: input.contents.length,
            mtimeMs: 0,
          };
        }),
      }),
    );

    yield* Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const index = yield* SuiteProjectIndexRefresh;
      yield* runLinxMigrations;
      const configuration = {
        readers: ["owner-a"],
        projectEntry: "README.md",
        projectIndex: "Index.md",
        initiatives: [],
        tasks: [],
        references: [],
      };
      yield* sql`
        INSERT INTO suite_project_registry (environment_id, project_id, workspace_root, revision, configuration_json)
        VALUES (${environmentId}, ${projectId}, ${cwd}, 1, ${canonicalExpertV2Json(configuration)})
      `;
      const revisions = () => sql<{ desired_revision: number; applied_revision: number }>`
        SELECT desired_revision, applied_revision FROM suite_project_index_refreshes
      `;

      const rollback = sql.withTransaction(
        index.enqueue(environmentId, projectId).pipe(Effect.andThen(Effect.fail("rollback"))),
      );
      assert.equal(yield* rollback.pipe(Effect.flip), "rollback");
      assert.deepEqual(yield* revisions(), []);
      yield* sql.withTransaction(index.enqueue(environmentId, projectId));
      yield* index.refreshProject(environmentId, projectId);
      assert.equal(attempts, 1);
      assert.deepEqual(yield* revisions(), [{ desired_revision: 1, applied_revision: 0 }]);

      yield* index.reconcile();
      yield* index.reconcile();
      assert.equal(attempts, 2);
      assert.include(files.get("Index.md"), "A simultaneous human edit.");
      assert.include(files.get("Index.md"), WS_METHODS.linxSuitesGetProjectIndex);
      assert.deepEqual(yield* revisions(), [{ desired_revision: 1, applied_revision: 1 }]);

      yield* sql`
        UPDATE suite_project_registry SET revision = 2, configuration_json =
          ${canonicalExpertV2Json({ ...configuration, projectIndex: "Replacement.md" })}
        WHERE project_id = ${projectId}
      `;
      yield* index.reconcile();
      assert.equal(attempts, 2);
      assert.isFalse(files.has("Replacement.md"));

      files.set("Replacement.md", "# Replacement\n");
      yield* index.reconcile();
      assert.equal(attempts, 3);
      assert.equal(files.get("Replacement.md"), renderSuiteProjectIndex("# Replacement\n"));

      // A same-key publication replay can rebuild a subsequently edited index.
      files.set("Replacement.md", "# Recreated by a human\n");
      yield* index.refreshProject(environmentId, projectId);
      assert.equal(attempts, 4);
      assert.equal(
        files.get("Replacement.md"),
        renderSuiteProjectIndex("# Recreated by a human\n"),
      );
      assert.deepEqual(yield* revisions(), [{ desired_revision: 1, applied_revision: 1 }]);
    }).pipe(
      Effect.provide(
        layer.pipe(Layer.provide(dependencies), Layer.provideMerge(sqliteLayer(":memory:"))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
