// @effect-diagnostics nodeBuiltinImport:off - pending upload fixtures are raw files.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import * as NodeCryptoEffects from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as WorkspaceAssetImport from "./WorkspaceAssetImport.ts";

const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: () => Effect.void,
});

const layerWorkspace = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspaceAssetImport.layer),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-asset-import-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoEffects.layer)),
);

const pngBytes = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const makePendingAttachment = Effect.fn("makePendingAttachment")(function* (
  bytes: Uint8Array,
  extension = "png",
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const attachmentId = `pending-${NodeCrypto.randomUUID()}`;
  const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.${extension}`);
  yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
  yield* fileSystem.writeFile(attachmentPath, bytes);
  return { attachmentId, attachmentPath };
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceAssetImportLive", (it) => {
  const makeWorkspace = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-asset-import-" });
  });

  describe("importAttachment", () => {
    it.effect("imports a pending image and removes the pending upload", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeWorkspace;
        const pending = yield* makePendingAttachment(pngBytes);

        const result = yield* assetImport.importAttachment({
          cwd,
          relativePath: "assets/pasted.png",
          attachmentId: pending.attachmentId,
        });

        expect(result).toEqual({
          relativePath: "assets/pasted.png",
          sha256: NodeCrypto.createHash("sha256").update(pngBytes).digest("hex"),
          byteLength: pngBytes.length,
          mimeType: "image/png",
        });
        expect([...(yield* fileSystem.readFile(path.join(cwd, "assets/pasted.png")))]).toEqual([
          ...pngBytes,
        ]);
        expect(yield* fileSystem.exists(pending.attachmentPath)).toBe(false);

        const missing = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted-again.png",
            attachmentId: pending.attachmentId,
          })
          .pipe(Effect.flip);
        expect(missing.failure).toBe("attachment_not_found");
      }),
    );

    it.effect("refuses a workspace file that already exists", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeWorkspace;
        yield* fileSystem.makeDirectory(path.join(cwd, "assets"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(cwd, "assets/pasted.png"), "existing");
        const pending = yield* makePendingAttachment(pngBytes);

        const error = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted.png",
            attachmentId: pending.attachmentId,
          })
          .pipe(Effect.flip);

        expect(error.failure).toBe("file_exists");
        expect(yield* fileSystem.readFileString(path.join(cwd, "assets/pasted.png"))).toBe(
          "existing",
        );
        expect(yield* fileSystem.exists(pending.attachmentPath)).toBe(true);
      }),
    );

    it.effect("only accepts pending attachment ids", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const cwd = yield* makeWorkspace;

        const error = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted.png",
            attachmentId: `thread-1-${NodeCrypto.randomUUID()}`,
          })
          .pipe(Effect.flip);

        expect(error.failure).toBe("attachment_not_pending");
      }),
    );

    it.effect("sniffs the real image type instead of trusting the extension", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const cwd = yield* makeWorkspace;
        const pending = yield* makePendingAttachment(pngBytes);

        const error = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted.jpg",
            attachmentId: pending.attachmentId,
          })
          .pipe(Effect.flip);

        expect(error.failure).toBe("unsupported_mime_type");
      }),
    );

    it.effect("rejects content that is not a supported image", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const cwd = yield* makeWorkspace;
        const pending = yield* makePendingAttachment(new TextEncoder().encode("<svg/>"));

        const error = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted.png",
            attachmentId: pending.attachmentId,
          })
          .pipe(Effect.flip);

        expect(error.failure).toBe("unsupported_mime_type");
      }),
    );

    it.effect("rejects images beyond the provider send ceiling", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const cwd = yield* makeWorkspace;
        const oversized = new Uint8Array(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1);
        oversized.set(pngBytes);
        const pending = yield* makePendingAttachment(oversized);

        const error = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted.png",
            attachmentId: pending.attachmentId,
          })
          .pipe(Effect.flip);

        expect(error.failure).toBe("attachment_too_large");
      }),
    );

    it.effect("rejects a pending upload old enough for the sweep", () =>
      Effect.gen(function* () {
        const assetImport = yield* WorkspaceAssetImport.WorkspaceAssetImport;
        const cwd = yield* makeWorkspace;
        const pending = yield* makePendingAttachment(pngBytes);
        yield* Effect.promise(() => NodeFSP.utimes(pending.attachmentPath, 0, 0));

        const error = yield* assetImport
          .importAttachment({
            cwd,
            relativePath: "assets/pasted.png",
            attachmentId: pending.attachmentId,
          })
          .pipe(Effect.flip);

        expect(error.failure).toBe("attachment_not_found");
      }),
    );
  });
});
