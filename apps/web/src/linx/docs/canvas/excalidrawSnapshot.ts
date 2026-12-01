import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type EnvironmentId,
  type ScopedThreadRef,
  type WorkspaceDocumentSnapshotSource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { useComposerDraftStore, type ComposerImageAttachment } from "~/composerDraftStore";
import { getServerConfirmedProjectFileQueryData } from "~/components/files/projectFilesQueryState";
import {
  releaseAttachmentUpload,
  uploadPendingAttachment,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { randomUUID } from "~/lib/utils";

const CANVAS_SNAPSHOT_MIME_TYPE = "image/png";

export type CanvasSnapshotFailure = "too_large" | "upload_failed" | "draft_unavailable";

export type CanvasSnapshotResult =
  | { readonly ok: true; readonly imageId: string; readonly attachmentId: string }
  | { readonly ok: false; readonly reason: CanvasSnapshotFailure };

export interface ExcalidrawSnapshotInput {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly relativePath: string;
  readonly documentRevision: string;
  readonly png: Blob;
}

export interface ExcalidrawSnapshotDeps {
  readonly upload: (input: {
    readonly environmentId: EnvironmentId;
    readonly name: string;
    readonly file: File;
  }) => Promise<{ readonly attachmentId: string } | null>;
  readonly markUploadReady: (
    imageId: string,
    environmentId: EnvironmentId,
    attachmentId: string,
  ) => void;
  readonly addImage: (threadRef: ScopedThreadRef, image: ComposerImageAttachment) => boolean;
  readonly releaseUpload: (imageId: string) => void;
  readonly createPreviewUrl: (file: File) => string;
  readonly createId: () => string;
  readonly now: () => Date;
}

const defaultDeps: ExcalidrawSnapshotDeps = {
  upload: async ({ environmentId, name, file }) => {
    const result = await Effect.runPromise(
      uploadPendingAttachment({
        environmentId,
        name,
        mimeType: CANVAS_SNAPSHOT_MIME_TYPE,
        file,
      }),
    );
    return result.status === "uploaded" ? { attachmentId: result.attachmentId } : null;
  },
  markUploadReady: (imageId, environmentId, attachmentId) => {
    useAttachmentUploadStore.setState((state) => ({
      uploadsByImageId: {
        ...state.uploadsByImageId,
        [imageId]: { status: "ready", environmentId, attachmentId },
      },
    }));
  },
  addImage: (threadRef, image) => useComposerDraftStore.getState().addImage(threadRef, image),
  releaseUpload: (imageId) => releaseAttachmentUpload(imageId),
  createPreviewUrl: (file) => URL.createObjectURL(file),
  createId: randomUUID,
  now: () => new Date(),
};

/** Obsidian names exported drawings `<name>.excalidraw.png`; keep that convention. */
export function excalidrawSnapshotFileName(relativePath: string): string {
  const fileName = relativePath.split("/").at(-1) ?? relativePath;
  const stem = fileName.replace(/\.excalidraw$/i, "");
  return `${stem}.excalidraw.png`;
}

/** The disk revision an exported snapshot pins, read from the server-confirmed cache. */
export function readCanvasDocumentRevision(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): string | null {
  return getServerConfirmedProjectFileQueryData(environmentId, cwd, relativePath)?.sha256 ?? null;
}

/**
 * Sends an exported canvas PNG through the pending-attachment pipeline and attaches it to the
 * thread's composer draft with the source document revision. The upload is marked ready before
 * the image joins the draft, so the composer never starts a second transfer for it.
 */
export async function deliverExcalidrawSnapshot(
  input: ExcalidrawSnapshotInput,
  deps: ExcalidrawSnapshotDeps = defaultDeps,
): Promise<CanvasSnapshotResult> {
  if (input.png.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return { ok: false, reason: "too_large" };
  }

  const name = excalidrawSnapshotFileName(input.relativePath);
  const file = new File([input.png], name, { type: CANVAS_SNAPSHOT_MIME_TYPE });
  const upload = await deps.upload({ environmentId: input.environmentId, name, file });
  if (upload === null) return { ok: false, reason: "upload_failed" };

  const imageId = deps.createId();
  const documentSource: WorkspaceDocumentSnapshotSource = {
    kind: "workspace-document-snapshot",
    relativePath: input.relativePath,
    documentRevision: input.documentRevision,
    exportFormat: "excalidraw-png",
    capturedAt: deps.now().toISOString(),
  };
  const image: ComposerImageAttachment = {
    type: "image",
    id: imageId,
    name,
    mimeType: CANVAS_SNAPSHOT_MIME_TYPE,
    sizeBytes: file.size,
    previewUrl: deps.createPreviewUrl(file),
    file,
    documentSource,
  };

  deps.markUploadReady(imageId, input.environmentId, upload.attachmentId);
  if (!deps.addImage(input.threadRef, image)) {
    deps.releaseUpload(imageId);
    return { ok: false, reason: "draft_unavailable" };
  }
  return { ok: true, imageId, attachmentId: upload.attachmentId };
}
