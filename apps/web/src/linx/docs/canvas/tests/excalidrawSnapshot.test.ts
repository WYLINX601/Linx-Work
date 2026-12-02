import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { attachmentContextRecord } from "~/lib/composerContextRecords";

import {
  deliverExcalidrawSnapshot,
  excalidrawSnapshotFileName,
  type ExcalidrawSnapshotDeps,
} from "../excalidrawSnapshot.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-canvas"));
const REVISION = "a".repeat(64);
const CAPTURED_AT = "2026-12-01T09:30:00.000Z";

const pngBlob = (size = 64) => new Blob([new Uint8Array(size)], { type: "image/png" });

function createDeps(overrides: Partial<ExcalidrawSnapshotDeps> = {}) {
  const calls: string[] = [];
  const uploaded: Array<{ readonly environmentId: EnvironmentId; readonly name: string }> = [];
  const added: ComposerImageAttachment[] = [];
  const deps: ExcalidrawSnapshotDeps = {
    upload: async (input) => {
      calls.push("upload");
      uploaded.push({ environmentId: input.environmentId, name: input.file.name });
      return { attachmentId: "attachment-1" };
    },
    markUploadReady: () => {
      calls.push("ready");
    },
    addImage: (_threadRef, image) => {
      calls.push("add");
      added.push(image);
      return true;
    },
    releaseUpload: () => {
      calls.push("release");
    },
    createPreviewUrl: () => "blob:preview",
    createId: () => "image-1",
    now: () => new Date(CAPTURED_AT),
    ...overrides,
  };
  return { deps, calls, uploaded, added };
}

describe("excalidrawSnapshotFileName", () => {
  it.each([
    ["diagrams/flow.excalidraw", "flow.excalidraw.png"],
    ["flow.EXCALIDRAW", "flow.excalidraw.png"],
    ["notes/plan", "plan.excalidraw.png"],
  ])("names %s as %s", (relativePath, expected) => {
    expect(excalidrawSnapshotFileName(relativePath)).toBe(expected);
  });
});

describe("deliverExcalidrawSnapshot", () => {
  it("uploads the PNG, marks it ready, then adds it to the draft with its document source", async () => {
    const { deps, calls, added, uploaded } = createDeps();

    const result = await deliverExcalidrawSnapshot(
      {
        environmentId: ENVIRONMENT_ID,
        threadRef: THREAD_REF,
        relativePath: "diagrams/flow.excalidraw",
        documentRevision: REVISION,
        png: pngBlob(),
      },
      deps,
    );

    expect(result).toEqual({ ok: true, imageId: "image-1", attachmentId: "attachment-1" });
    expect(calls).toEqual(["upload", "ready", "add"]);
    expect(uploaded).toEqual([{ environmentId: ENVIRONMENT_ID, name: "flow.excalidraw.png" }]);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      type: "image",
      id: "image-1",
      name: "flow.excalidraw.png",
      mimeType: "image/png",
      sizeBytes: 64,
      previewUrl: "blob:preview",
      documentSource: {
        kind: "workspace-document-snapshot",
        relativePath: "diagrams/flow.excalidraw",
        documentRevision: REVISION,
        exportFormat: "excalidraw-png",
        capturedAt: CAPTURED_AT,
      },
    });
  });

  it("projects the snapshot's document source into the provider payload without an inline reference", async () => {
    const { deps, added } = createDeps();

    const delivered = await deliverExcalidrawSnapshot(
      {
        environmentId: ENVIRONMENT_ID,
        threadRef: THREAD_REF,
        relativePath: "diagrams/flow.excalidraw",
        documentRevision: REVISION,
        png: pngBlob(),
      },
      deps,
    );
    expect(delivered.ok).toBe(true);
    const record = attachmentContextRecord({
      attachment: added[0]!,
      attachmentId: "attachment-1",
    });

    // The composer never inserts an inline marker for a directly attached snapshot, so the
    // projection itself must carry the document source to the provider.
    const projected = projectComposerContextForProvider({
      text: "Here is the canvas.",
      records: [record],
    });

    expect(projected).toContain('<context kind="image"');
    expect(projected).toContain("documentSourcePath: diagrams/flow.excalidraw");
    expect(projected).toContain(`documentRevision: ${REVISION}`);
    expect(projected).toContain("exportFormat: excalidraw-png");
    expect(projected).toContain(`capturedAt: ${CAPTURED_AT}`);
  });

  it("fails without uploading when the export exceeds the provider image limit", async () => {
    const { deps, calls } = createDeps();

    const result = await deliverExcalidrawSnapshot(
      {
        environmentId: ENVIRONMENT_ID,
        threadRef: THREAD_REF,
        relativePath: "flow.excalidraw",
        documentRevision: REVISION,
        png: pngBlob(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1),
      },
      deps,
    );

    expect(result).toEqual({ ok: false, reason: "too_large" });
    expect(calls).toEqual([]);
  });

  it("releases a finished upload when the draft cannot take the image", async () => {
    const { deps, calls } = createDeps({ addImage: () => false });

    const result = await deliverExcalidrawSnapshot(
      {
        environmentId: ENVIRONMENT_ID,
        threadRef: THREAD_REF,
        relativePath: "flow.excalidraw",
        documentRevision: REVISION,
        png: pngBlob(),
      },
      deps,
    );

    expect(result).toEqual({ ok: false, reason: "draft_unavailable" });
    expect(calls).toEqual(["upload", "ready", "release"]);
  });

  it("adds nothing when the upload fails", async () => {
    const { deps, calls } = createDeps({ upload: async () => null });

    const result = await deliverExcalidrawSnapshot(
      {
        environmentId: ENVIRONMENT_ID,
        threadRef: THREAD_REF,
        relativePath: "flow.excalidraw",
        documentRevision: REVISION,
        png: pngBlob(),
      },
      deps,
    );

    expect(result).toEqual({ ok: false, reason: "upload_failed" });
    expect(calls).toEqual([]);
  });
});
