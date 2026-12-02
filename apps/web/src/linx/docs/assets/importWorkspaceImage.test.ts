import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  importWorkspaceImage,
  WORKSPACE_IMAGE_MAX_BYTES,
  workspaceImageFileName,
  workspaceImageTargetPath,
  type WorkspaceImageImportDeps,
} from "./importWorkspaceImage.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const createId = () => "abcdef12-3456";

function imageFile(name: string, mimeType: string, size = 64): File {
  return new File([new Uint8Array(size)], name, { type: mimeType });
}

function deps(overrides: Partial<WorkspaceImageImportDeps> = {}): WorkspaceImageImportDeps {
  return {
    upload: vi.fn(async () => ({ ok: true, attachmentId: "attachment-image" })),
    importAttachment: vi.fn(async () => true),
    deletePending: vi.fn(),
    createId,
    ...overrides,
  };
}

describe("workspaceImageFileName", () => {
  it("sanitizes the stem, appends a short id and derives the extension from MIME", () => {
    expect(workspaceImageFileName("My Screenshot (1).PNG", "image/png", createId)).toBe(
      "My-Screenshot-1-abcdef12.png",
    );
    expect(workspaceImageFileName("截图 一.jpg", "image/jpeg", createId)).toBe(
      "截图-一-abcdef12.jpg",
    );
  });

  it("falls back to image when the name has no usable characters", () => {
    expect(workspaceImageFileName("###.png", "image/png", createId)).toBe("image-abcdef12.png");
  });
});

describe("workspaceImageTargetPath", () => {
  it("places assets beside the document", () => {
    expect(workspaceImageTargetPath("README.md", "a.png")).toBe("assets/a.png");
    expect(workspaceImageTargetPath("notes/today.md", "a.png")).toBe("notes/assets/a.png");
    expect(workspaceImageTargetPath("a/b/today.md", "a.png")).toBe("a/b/assets/a.png");
  });
});

describe("importWorkspaceImage", () => {
  it("uploads, imports and returns a relative Markdown link", async () => {
    const fake = deps();

    const result = await importWorkspaceImage(
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/repo",
        documentPath: "notes/today.md",
        file: imageFile("diagram.png", "image/png"),
      },
      fake,
    );

    expect(result).toEqual({
      ok: true,
      relativePath: "notes/assets/diagram-abcdef12.png",
      markdownSrc: "./assets/diagram-abcdef12.png",
      markdown: "![diagram](./assets/diagram-abcdef12.png)",
      attachmentId: "attachment-image",
    });
    expect(fake.importAttachment).toHaveBeenCalledWith({
      environmentId: ENVIRONMENT_ID,
      cwd: "/repo",
      relativePath: "notes/assets/diagram-abcdef12.png",
      attachmentId: "attachment-image",
    });
    expect(fake.deletePending).not.toHaveBeenCalled();
  });

  it("rejects SVG and other unsupported types before uploading", async () => {
    const fake = deps();

    const result = await importWorkspaceImage(
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/repo",
        documentPath: "notes/today.md",
        file: imageFile("icon.svg", "image/svg+xml"),
      },
      fake,
    );

    expect(result).toEqual({ ok: false, reason: "unsupported_mime" });
    expect(fake.upload).not.toHaveBeenCalled();
  });

  it("rejects images over 10 MiB before uploading", async () => {
    const fake = deps();
    const file = imageFile("huge.png", "image/png");
    Object.defineProperty(file, "size", { value: WORKSPACE_IMAGE_MAX_BYTES + 1 });

    const result = await importWorkspaceImage(
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/repo",
        documentPath: "notes/today.md",
        file,
      },
      fake,
    );

    expect(result).toEqual({ ok: false, reason: "too_large" });
    expect(fake.upload).not.toHaveBeenCalled();
  });

  it("reports an upload failure and cleans up a minted attachment", async () => {
    const fake = deps({
      upload: vi.fn(async () => ({ ok: false, attachmentId: "attachment-minted" })),
    });

    const result = await importWorkspaceImage(
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/repo",
        documentPath: "notes/today.md",
        file: imageFile("diagram.png", "image/png"),
      },
      fake,
    );

    expect(result).toEqual({ ok: false, reason: "upload_failed" });
    expect(fake.importAttachment).not.toHaveBeenCalled();
    expect(fake.deletePending).toHaveBeenCalledWith(ENVIRONMENT_ID, "attachment-minted");
  });

  it("cleans up the pending attachment when the workspace import fails", async () => {
    const fake = deps({ importAttachment: vi.fn(async () => false) });

    const result = await importWorkspaceImage(
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/repo",
        documentPath: "notes/today.md",
        file: imageFile("diagram.png", "image/png"),
      },
      fake,
    );

    expect(result).toEqual({ ok: false, reason: "import_failed" });
    expect(fake.deletePending).toHaveBeenCalledWith(ENVIRONMENT_ID, "attachment-image");
  });
});
