import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, type EnvironmentId } from "@t3tools/contracts";
import { deletePendingAttachmentUpload } from "@t3tools/client-runtime/state/attachments";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { attachmentEnvironment } from "~/state/attachments";
import { projectEnvironment } from "~/state/projects";
import { uploadPendingAttachment } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { randomUUID } from "~/lib/utils";

import {
  isSupportedMarkdownImageMimeType,
  markdownImageExtension,
  type MarkdownImageMimeType,
} from "../markdown/MarkdownSyntaxPolicy";

export const WORKSPACE_IMAGE_MAX_BYTES = PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;

export type WorkspaceImageImportFailure =
  | "unsupported_mime"
  | "too_large"
  | "upload_failed"
  | "import_failed"
  | "empty_name";

export type WorkspaceImageImportResult =
  | {
      readonly ok: true;
      readonly relativePath: string;
      /** The Markdown destination, relative to the document. */
      readonly markdownSrc: string;
      readonly markdown: string;
      readonly attachmentId: string;
    }
  | { readonly ok: false; readonly reason: WorkspaceImageImportFailure };

export interface WorkspaceImageImportInput {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** Workspace-relative path of the Markdown document receiving the image. */
  readonly documentPath: string;
  readonly file: File;
}

export interface WorkspaceImageUploadResult {
  readonly ok: boolean;
  readonly attachmentId: string | null;
}

export interface WorkspaceImageImportDeps {
  readonly upload: (input: {
    readonly environmentId: EnvironmentId;
    readonly name: string;
    readonly mimeType: MarkdownImageMimeType;
    readonly file: File;
  }) => Promise<WorkspaceImageUploadResult>;
  readonly importAttachment: (input: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly relativePath: string;
    readonly attachmentId: string;
  }) => Promise<boolean>;
  readonly deletePending: (environmentId: EnvironmentId, attachmentId: string) => void;
  readonly createId: () => string;
}

const defaultDeps: WorkspaceImageImportDeps = {
  upload: async ({ environmentId, name, mimeType, file }) => {
    const result = await Effect.runPromise(
      uploadPendingAttachment({ environmentId, name, mimeType, file }),
    );
    return {
      ok: result.status === "uploaded",
      attachmentId: result.attachmentId,
    };
  },
  importAttachment: async ({ environmentId, cwd, relativePath, attachmentId }) => {
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.importAttachment, {
      environmentId,
      input: { cwd, relativePath, attachmentId },
    });
    return result._tag === "Success";
  },
  deletePending: (environmentId, attachmentId) => {
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentEnvironment.remove,
      environmentId,
      attachmentId,
    });
  },
  createId: randomUUID,
};

/**
 * Copies a pasted or dropped image into `<document dir>/assets/` through the
 * pending-attachment pipeline and the workspace import RPC. A failure removes
 * the pending attachment and inserts nothing, so no dead link reaches the doc.
 */
export async function importWorkspaceImage(
  input: WorkspaceImageImportInput,
  deps: WorkspaceImageImportDeps = defaultDeps,
): Promise<WorkspaceImageImportResult> {
  if (!isSupportedMarkdownImageMimeType(input.file.type)) {
    return { ok: false, reason: "unsupported_mime" };
  }
  if (input.file.size > WORKSPACE_IMAGE_MAX_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  const mimeType = input.file.type.toLowerCase() as MarkdownImageMimeType;
  const fileName = workspaceImageFileName(input.file.name, mimeType, deps.createId);
  if (fileName === null) return { ok: false, reason: "empty_name" };
  const relativePath = workspaceImageTargetPath(input.documentPath, fileName);
  const alt = workspaceImageAlt(input.file.name);

  const upload = await deps.upload({
    environmentId: input.environmentId,
    name: fileName,
    mimeType,
    file: input.file,
  });
  if (!upload.ok || upload.attachmentId === null) {
    if (upload.attachmentId !== null) {
      deps.deletePending(input.environmentId, upload.attachmentId);
    }
    return { ok: false, reason: "upload_failed" };
  }

  const imported = await deps.importAttachment({
    environmentId: input.environmentId,
    cwd: input.cwd,
    relativePath,
    attachmentId: upload.attachmentId,
  });
  if (!imported) {
    deps.deletePending(input.environmentId, upload.attachmentId);
    return { ok: false, reason: "import_failed" };
  }

  const markdownSrc = `./${relativePath.split("/").slice(-2).join("/")}`;
  return {
    ok: true,
    relativePath,
    markdownSrc,
    markdown: `![${alt}](${markdownSrc})`,
    attachmentId: upload.attachmentId,
  };
}

export function workspaceImageFileName(
  originalName: string,
  mimeType: MarkdownImageMimeType,
  createId: () => string,
): string | null {
  const stem = originalName
    .replace(/\.[^./\\]*$/u, "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  const shortId = createId()
    .replace(/[^a-zA-Z0-9]/gu, "")
    .slice(0, 8);
  if (shortId.length === 0) return null;
  return `${stem.length === 0 ? "image" : stem}-${shortId}.${markdownImageExtension(mimeType)}`;
}

/** Assets live next to the document, so moving the pair keeps the link working. */
export function workspaceImageTargetPath(documentPath: string, fileName: string): string {
  const slash = documentPath.lastIndexOf("/");
  const directory = slash === -1 ? "" : documentPath.slice(0, slash);
  return directory === "" ? `assets/${fileName}` : `${directory}/assets/${fileName}`;
}

function workspaceImageAlt(originalName: string): string {
  const stem = originalName.replace(/\.[^./\\]*$/u, "").trim();
  return stem.length === 0 ? "image" : stem.replace(/[[\]\\]/gu, "");
}
