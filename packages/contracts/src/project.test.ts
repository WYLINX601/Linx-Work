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
  ReceivedProjectIcon,
  StoredProjectIcon,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectMutation,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";

const decodeProjectCreatePayload = Schema.decodeUnknownSync(ProjectCreatePayload);
const decodeProjectUpdatePayload = Schema.decodeUnknownSync(ProjectUpdatePayload);
const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);

describe("project RPC errors", () => {
  it("keeps whitespace in file paths across the wire", () => {
    const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
      Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value));

    for (const relativePath of [" ", " report.txt", "report.txt\t"]) {
      const cwd = "/workspace";
      const resolvedPath = `${cwd}/${relativePath}`;
      expect(roundTrip(ProjectReadFileInput, { cwd, relativePath }).relativePath).toBe(
        relativePath,
      );
      expect(
        roundTrip(ProjectWriteFileInput, { cwd, relativePath, contents: "" }).relativePath,
      ).toBe(relativePath);
      expect(
        roundTrip(ProjectReadFileResult, {
          relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
        }).relativePath,
      ).toBe(relativePath);
      expect(roundTrip(ProjectWriteFileResult, { relativePath }).relativePath).toBe(relativePath);
      for (const FileError of [ProjectReadFileError, ProjectWriteFileError]) {
        const error = new FileError({
          cwd,
          relativePath,
          failure: "operation_failed",
          resolvedPath,
          operationPath: resolvedPath,
        });
        expect(roundTrip(FileError, error)).toMatchObject({
          relativePath,
          resolvedPath,
          operationPath: resolvedPath,
        });
      }
    }
  });

  it("derives stable messages from structured request context while retaining causes", () => {
    const cause = new Error("sensitive platform detail");
    const searchError = new ProjectSearchEntriesError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 20,
      failure: "search_index_search_failed",
      normalizedCwd: "/workspace",
      detail: "index unavailable",
      cause,
    });
    const readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      failure: "operation_failed",
      operation: "read",
      operationPath: "/workspace/src/index.ts",
      resolvedPath: "/workspace/src/index.ts",
      cause,
    });

    expect(searchError.message).toBe("Failed to search workspace entries in '/workspace'.");
    expect(searchError.message).not.toContain(cause.message);
    expect(searchError.normalizedCwd).toBe("/workspace");
    expect(searchError.queryLength).toBe("authorization: Bearer secret-token".length);
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.message).not.toMatch(/Bearer|secret-token/);
    expect(searchError.cause).toBe(cause);
    expect(readError.message).toBe("Failed to read workspace file 'src/index.ts' in '/workspace'.");
    expect(readError.message).not.toContain(cause.message);
    expect(readError.cause).toBe(cause);

    const contentSearchError = new ProjectSearchContentsError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 100,
      failure: "search_index_search_failed",
      cause,
    });
    expect(contentSearchError.message).toBe("Failed to search workspace contents in '/workspace'.");
    expect(contentSearchError.message).not.toContain(cause.message);
    expect(contentSearchError).not.toHaveProperty("query");
    expect(contentSearchError.cause).toBe(cause);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const decodeSearchError = Schema.decodeUnknownSync(ProjectSearchEntriesError);
    const decodeWriteError = Schema.decodeUnknownSync(ProjectWriteFileError);

    const searchError = decodeSearchError({
      _tag: "ProjectSearchEntriesError",
      message: "Legacy project search failure.",
      query: "legacy sensitive query",
    });
    const writeError = decodeWriteError({
      _tag: "ProjectWriteFileError",
      message: "Legacy project write failure.",
    });

    expect(searchError.message).toBe("Legacy project search failure.");
    expect(searchError.cwd).toBeUndefined();
    expect(searchError.queryLength).toBeUndefined();
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.failure).toBeUndefined();
    expect(writeError.message).toBe("Legacy project write failure.");
    expect(writeError.relativePath).toBeUndefined();
    expect(writeError.failure).toBeUndefined();
  });
});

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
  it("accepts workspace file paths up to 1024 characters", () => {
    const pathAtLimit = "a".repeat(1024);
    expect(decodeReadFileInput({ cwd: "/workspace", relativePath: pathAtLimit })).toBeDefined();
    expect(
      decodeWriteFileInput({ cwd: "/workspace", relativePath: pathAtLimit, contents: "" }),
    ).toBeDefined();
    for (const relativePath of [pathAtLimit + "a", "a".repeat(2048)]) {
      expect(() => decodeReadFileInput({ cwd: "/workspace", relativePath })).toThrow();
      expect(() =>
        decodeWriteFileInput({ cwd: "/workspace", relativePath, contents: "" }),
      ).toThrow();
    }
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

describe("shared project payloads", () => {
  it("preserves omitted, false, and null values through RPC envelopes", () => {
    const create = decodeProjectCreatePayload({
      title: " Example ",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    const update = decodeProjectUpdatePayload({
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    const envelope = { commandId: "command", projectId: "project" };
    expect(decodeProjectMutation({ type: "project.create", ...envelope, ...create })).toEqual({
      type: "project.create",
      ...envelope,
      title: "Example",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    expect(decodeProjectMutation({ type: "project.update", ...envelope, ...update })).toEqual({
      type: "project.update",
      ...envelope,
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    expect(Object.hasOwn(create, "scripts")).toBe(false);
    expect(Object.hasOwn(update, "title")).toBe(false);
    expect(
      decodeProjectMutation({ type: "project.update", ...envelope, title: undefined }),
    ).toHaveProperty("title", undefined);
  });
});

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

const decodeStoredIcon = Schema.decodeUnknownEffect(StoredProjectIcon);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("reads monograms stored in the pre-v2 fallback shape", () =>
  Effect.gen(function* () {
    const monogram = { kind: "monogram", text: "T3", color: "violet" } as const;
    const fallback = { kind: "lucide", name: "folder-code", color: "violet" } as const;
    for (const legacy of [
      { ...fallback, monogramText: "T3" },
      { ...fallback, monogram: "T3" },
    ]) {
      assert.deepEqual(yield* decodeStoredIcon(legacy), monogram);
      assert.deepEqual(yield* decodeReceivedIcon(legacy), monogram);
    }
  }),
);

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
