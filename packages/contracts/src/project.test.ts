import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  LinxWorkspaceImportAttachmentFailure,
  LinxWorkspaceImportAttachmentInput,
  LinxWorkspaceImportAttachmentResult,
  ProjectFaviconPath,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
  ReceivedProjectIcon,
} from "./project.ts";

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

effectIt.effect("project favicon paths keep edge whitespace in file names", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath(" logo.png"), " logo.png");
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath("   ")))._tag, "Failure");
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      faviconPath: " logo.png",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(shell.faviconPath, " logo.png");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);

const sha256 = "a".repeat(64);
const decodeReadFileInput = Schema.decodeUnknownSync(ProjectReadFileInput);
const decodeWriteFileInput = Schema.decodeUnknownSync(ProjectWriteFileInput);
const decodeReadFileResult = Schema.decodeUnknownSync(ProjectReadFileResult);
const decodeWriteFileResult = Schema.decodeUnknownSync(ProjectWriteFileResult);
const decodeWriteFileError = Schema.decodeUnknownSync(ProjectWriteFileError);
const decodeImportAttachmentInput = Schema.decodeUnknownSync(LinxWorkspaceImportAttachmentInput);
const decodeImportAttachmentResult = Schema.decodeUnknownSync(LinxWorkspaceImportAttachmentResult);
const decodeImportAttachmentFailure = Schema.decodeUnknownSync(
  LinxWorkspaceImportAttachmentFailure,
);
const encodeSync = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
  Schema.encodeSync(schema)(value) as unknown;

describe("project file revisions", () => {
  it("accepts workspace file paths up to 4096 characters", () => {
    const pathAtLimit = "a".repeat(4096);
    expect(decodeReadFileInput({ cwd: "/workspace", relativePath: pathAtLimit })).toBeDefined();
    expect(
      decodeWriteFileInput({ cwd: "/workspace", relativePath: pathAtLimit, contents: "" }),
    ).toBeDefined();
    const tooLong = pathAtLimit + "a";
    expect(() => decodeReadFileInput({ cwd: "/workspace", relativePath: tooLong })).toThrow();
    expect(() =>
      decodeWriteFileInput({ cwd: "/workspace", relativePath: tooLong, contents: "" }),
    ).toThrow();
  });

  it("carries read limits and revision metadata over the wire", () => {
    const input = decodeReadFileInput({
      cwd: "/workspace",
      relativePath: "notes.md",
      maxBytes: 10 * 1024 * 1024,
    });
    expect(input.maxBytes).toBe(10 * 1024 * 1024);
    const result = decodeReadFileResult({
      relativePath: "notes.md",
      contents: "# Notes",
      byteLength: 7,
      truncated: false,
      sha256,
      mtimeMs: 1_700_000_000_000,
    });
    expect(encodeSync(ProjectReadFileResult, result)).toMatchObject({ sha256 });
  });

  it("distinguishes create-only from cas and legacy writes", () => {
    const createOnly = decodeWriteFileInput({
      cwd: "/workspace",
      relativePath: "notes.md",
      contents: "",
      expectedSha256: null,
    });
    expect(createOnly).toHaveProperty("expectedSha256", null);
    expect(encodeSync(ProjectWriteFileInput, createOnly)).toHaveProperty("expectedSha256", null);

    const cas = decodeWriteFileInput({
      cwd: "/workspace",
      relativePath: "notes.md",
      contents: "",
      expectedSha256: sha256,
    });
    expect(cas).toHaveProperty("expectedSha256", sha256);

    const legacy = decodeWriteFileInput({
      cwd: "/workspace",
      relativePath: "notes.md",
      contents: "",
    });
    expect(Object.hasOwn(legacy, "expectedSha256")).toBe(false);

    const result = decodeWriteFileResult({
      relativePath: "notes.md",
      sha256,
      byteLength: 12,
      mtimeMs: 1_700_000_000_000,
    });
    expect(encodeSync(ProjectWriteFileResult, result)).toEqual({
      relativePath: "notes.md",
      sha256,
      byteLength: 12,
      mtimeMs: 1_700_000_000_000,
    });
  });

  it("carries both revisions in a conflict error", () => {
    const error = decodeWriteFileError({
      _tag: "ProjectWriteFileError",
      cwd: "/workspace",
      relativePath: "notes.md",
      failure: "revision_conflict",
      expectedSha256: sha256,
      actualSha256: null,
      message: "The file changed on disk.",
    });
    expect(error.failure).toBe("revision_conflict");
    expect(error.expectedSha256).toBe(sha256);
    expect(error.actualSha256).toBeNull();
    expect(encodeSync(ProjectWriteFileError, error)).toMatchObject({
      failure: "revision_conflict",
      expectedSha256: sha256,
      actualSha256: null,
    });
  });

  it("decodes workspace attachment import contracts and failures", () => {
    const input = decodeImportAttachmentInput({
      cwd: "/workspace",
      relativePath: "assets/pasted-1.png",
      attachmentId: "pending-0b9f6f8e-3d1a-4b6e-9b6e-3d1a4b6e9b6e",
    });
    expect(input.relativePath).toBe("assets/pasted-1.png");
    const result = decodeImportAttachmentResult({
      relativePath: "assets/pasted-1.png",
      sha256,
      byteLength: 8,
      mimeType: "image/png",
    });
    expect(result.mimeType).toBe("image/png");
    expect(
      LinxWorkspaceImportAttachmentFailure.literals.every((failure) =>
        decodeImportAttachmentFailure(failure),
      ),
    ).toBe(true);
  });
});
