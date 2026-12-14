// @effect-diagnostics nodeBuiltinImport:off - inspect isolated staging only.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import { LinxSqlClient, layer } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { layerMemory, SecretStore } from "../secret/SecretStore.ts";
import { SkillPackageService } from "./SkillPackageService.ts";
import { remoteCommand } from "./RemoteSkillCatalogService.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});
const body = "---\nname: example\ndescription: test\n---\nHello";
const sourceId = "builtin:skills_sh";
const selection = { sourceId, skillLocator: "org/repo/example" };
function run<A, E>(
  test: Effect.Effect<A, E, LinxSqlClient | SecretStore | SkillPackageService>,
  mock: object = {},
) {
  return Effect.gen(function* () {
    yield* runLinxMigrations;
    return yield* test;
  }).pipe(
    Effect.provideService(SkillPackageService, mock as typeof SkillPackageService.Service),
    Effect.provide(
      Layer.merge(layerMemory, layer(":memory:").pipe(Layer.provide(NodeServices.layer))),
    ),
  );
}

it.effect("masks PAT, restricts repositories and removes orphaned credentials", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const secrets = yield* SecretStore;
      const saved = yield* remoteCommand("remoteSources.save", {
        repoSlug: "org/repo",
        patSlot: { kind: "secret_set", value: "private-value" },
      });
      const list = yield* remoteCommand("remoteSources.list", {});
      expect(list.sources).toContainEqual(
        expect.objectContaining({ sourceId: saved.sourceId, hasPat: true }),
      );
      expect(JSON.stringify(list)).not.toMatch(/private-value|memory:/);
      const [row] = yield* sql<{
        pat_secret_ref: string;
      }>`SELECT pat_secret_ref FROM remote_skill_sources WHERE source_id=${saved.sourceId}`;
      expect(yield* secrets.resolve(row!.pat_secret_ref)).toBe("private-value");
      yield* remoteCommand("remoteSources.delete", { sourceId: saved.sourceId });
      expect(yield* secrets.resolve(row!.pat_secret_ref)).toBeNull();
      expect((yield* Effect.result(remoteCommand("remoteSources.delete", { sourceId })))._tag).toBe(
        "Failure",
      );
      expect(
        (yield* Effect.result(remoteCommand("remoteSources.save", { repoSlug: "../repo" })))._tag,
      ).toBe("Failure");
    }),
  ),
);

it.effect("previews marketplace content in memory and cleans installation staging", () =>
  Effect.gen(function* () {
    let dir = "";
    const command = vi.fn((action, input) => {
      expect(action).toBe("importBatch");
      const item = input.items[0];
      dir = item.path;
      expect(NodeFS.readFileSync(NodePath.join(dir, "SKILL.md"), "utf8")).toBe(body);
      expect(item.remoteVersionOrSha).toMatch(/^[a-f0-9]{64}$/);
      return Effect.succeed({ results: [{ ref: { revision: 1 }, logicalNameKey: "example" }] });
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ files: [{ path: "SKILL.md", contents: body }] })),
    );
    yield* run(
      Effect.gen(function* () {
        expect((yield* remoteCommand("remotePreview", selection)).skillMdBody).toBe(body);
        expect(command).not.toHaveBeenCalled();
        expect((yield* remoteCommand("remoteInstall", selection)).logicalNameKey).toBe("example");
      }),
      { command },
    );
    expect(NodeFS.existsSync(dir)).toBe(false);
  }),
);

it.effect("rejects path escapes, symlinks and rate limits before import", () =>
  run(
    Effect.gen(function* () {
      const request = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ files: [{ path: "../bad", contents: "x" }] }))
        .mockResolvedValueOnce(
          Response.json({ files: [{ path: "SKILL.md", contents: body, type: "symlink" }] }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 429 }));
      vi.stubGlobal("fetch", request);
      for (let i = 0; i < 3; i++)
        expect((yield* Effect.result(remoteCommand("remoteInstall", selection)))._tag).toBe(
          "Failure",
        );
      expect(request).toHaveBeenCalledTimes(3);
    }),
  ),
);

it.effect(
  "uses master, conditional trees, subtree SHA and only the entry blob during preview",
  () =>
    run(
      Effect.gen(function* () {
        const sha = "a".repeat(40);
        const request = vi
          .fn()
          .mockResolvedValueOnce(
            Response.json(
              {
                sha: "root",
                tree: [
                  { path: "example", type: "tree", sha: "subtree" },
                  ...["SKILL.md", "other"].map((p) => ({
                    path: "example/" + p,
                    type: "blob",
                    mode: "100644",
                    sha,
                    size: Buffer.byteLength(body),
                  })),
                ],
              },
              { headers: { etag: "v1" } },
            ),
          )
          .mockResolvedValueOnce(new Response(null, { status: 304 }))
          .mockResolvedValueOnce(
            Response.json({ encoding: "base64", content: Buffer.from(body).toString("base64") }),
          );
        vi.stubGlobal("fetch", request);
        const result = yield* remoteCommand("remoteSearch", {
          sourceId: "builtin:composio_awesome",
          query: "exam",
        });
        expect(request.mock.calls[0]![0]).toContain("trees/master?recursive=1");
        const preview = yield* remoteCommand("remotePreview", result.items[0]);
        expect(preview.remoteVersionOrSha).toBe("subtree");
        expect(request.mock.calls[1]![1].headers["If-None-Match"]).toBe("v1");
        expect(request).toHaveBeenCalledTimes(3);
      }),
    ),
);

it.effect("only cools successful checks and rejects drift after review", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      yield* sql`PRAGMA foreign_keys=OFF`;
      yield* sql`INSERT INTO skill_active_projections(logical_name_key,slug,active_package_id,active_revision,active_content_hash,dir_digest,materialized_path,source_kind,source_locator,remote_source_id,remote_version_or_sha,updated_at) VALUES('example','example','id',1,'hash','digest','unused','skills_sh',${selection.skillLocator},${sourceId},'old','now')`;
      const response = (contents: string) =>
        Response.json({ files: [{ path: "SKILL.md", contents }] });
      const request = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 429 }))
        .mockResolvedValueOnce(response(body))
        .mockResolvedValueOnce(response(body + " changed"));
      vi.stubGlobal("fetch", request);
      expect((yield* remoteCommand("checkUpdates", { passive: true })).errors).toEqual(["example"]);
      const checked = yield* remoteCommand("checkUpdates", { passive: true });
      expect(checked.updates[0].diff).toMatchObject({
        before: "old",
        after: body,
        modified: ["SKILL.md"],
      });
      yield* remoteCommand("checkUpdates", { passive: true });
      expect(request).toHaveBeenCalledTimes(2);
      expect(
        (yield* Effect.result(remoteCommand("applyUpdate", { logicalNameKey: "example" })))._tag,
      ).toBe("Failure");
      expect(request).toHaveBeenCalledTimes(3);
    }),
    {
      filesFor: () => Effect.succeed([{ path: "SKILL.md", sha256: "old" }]),
      readFile: () => Effect.succeed({ content: "old" }),
    },
  ),
);
