// @effect-diagnostics nodeBuiltinImport:off - pending uploads live in a directory plain NodeFS reads fastest.
// @effect-diagnostics globalDateInEffect:off - pending upload age is filesystem housekeeping, not business time.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  LinxWorkspaceImportAttachmentFailure,
  type LinxWorkspaceImportAttachmentInput,
  type LinxWorkspaceImportAttachmentResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { fileHeaderMimeType } from "../workspace/fileHeaderMimeType.ts";

// Mirrors attachmentStore's sweep age; an import of an older pending upload would race cleanup.
const PENDING_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class WorkspaceAssetImportError extends Schema.TaggedError<WorkspaceAssetImportError>()(
  "WorkspaceAssetImportError",
  {
    failure: LinxWorkspaceImportAttachmentFailure,
    message: Schema.String,
  },
) {}

export class WorkspaceAssetImport extends Context.Service<
  WorkspaceAssetImport,
  {
    readonly importAttachment: (
      input: LinxWorkspaceImportAttachmentInput,
    ) => Effect.Effect<LinxWorkspaceImportAttachmentResult, WorkspaceAssetImportError>;
  }
>()("t3/assets/WorkspaceAssetImport") {}

const sha256Hex = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const importFailure = (error: { readonly _tag: string }): LinxWorkspaceImportAttachmentFailure => {
  switch (error._tag) {
    case "WorkspaceFileAlreadyExistsError":
      return "file_exists";
    case "WorkspacePathOutsideRootError":
      return "workspace_path_outside_root";
    case "WorkspaceFilePathEscapeError":
      return "resolved_path_outside_root";
    case "WorkspaceFileExtensionMismatchError":
      return "unsupported_mime_type";
    default:
      return "operation_failed";
  }
};

/** Bridges a pending chat upload into the workspace as a create-only image file. */
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

  const fail = (failure: LinxWorkspaceImportAttachmentFailure, message: string) =>
    Effect.fail(new WorkspaceAssetImportError({ failure, message }));

  const importAttachment: WorkspaceAssetImport["Service"]["importAttachment"] = Effect.fn(
    "WorkspaceAssetImport.importAttachment",
  )(function* (input) {
    if (
      parseThreadSegmentFromAttachmentId(input.attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT
    ) {
      return yield* fail(
        "attachment_not_pending",
        "Only pending attachment uploads can be imported into a workspace.",
      );
    }
    const attachmentPath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: input.attachmentId,
    });
    if (attachmentPath === null) {
      return yield* fail("attachment_not_found", "The pending attachment no longer exists.");
    }
    const stat = yield* Effect.tryPromise({
      try: () => NodeFSP.stat(attachmentPath),
      catch: () => "unreadable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(stat) || !stat.value.isFile()) {
      return yield* fail("attachment_not_found", "The pending attachment no longer exists.");
    }
    if (Date.now() - stat.value.mtimeMs > PENDING_ATTACHMENT_MAX_AGE_MS) {
      return yield* fail("attachment_not_found", "The pending attachment has expired.");
    }
    if (stat.value.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      return yield* fail(
        "attachment_too_large",
        `The attachment is larger than ${PROVIDER_SEND_TURN_MAX_IMAGE_BYTES} bytes.`,
      );
    }
    const bytes = yield* Effect.tryPromise({
      try: () => NodeFSP.readFile(attachmentPath),
      catch: () => "unreadable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(bytes)) {
      return yield* fail("attachment_not_found", "The pending attachment could not be read.");
    }
    // The client's declared MIME is untrusted; the file header decides what this really is.
    const sniffed = fileHeaderMimeType(bytes.value);
    const mimeType = WorkspaceFileSystem.WORKSPACE_IMAGE_MIME_TYPES.find(
      (candidate) => candidate === sniffed,
    );
    if (mimeType === undefined) {
      return yield* fail(
        "unsupported_mime_type",
        "The attachment is not a PNG, JPEG, WebP, or GIF image.",
      );
    }

    const written = yield* workspaceFileSystem
      .writeBytes({
        cwd: input.cwd,
        relativePath: input.relativePath,
        bytes: bytes.value,
        mimeType,
      })
      .pipe(Effect.catch((error) => fail(importFailure(error), error.message)));
    // The workspace copy is authoritative; a failed cleanup just leaves the sweep to collect it.
    yield* Effect.promise(() =>
      Promise.all([
        NodeFSP.unlink(attachmentPath).catch(() => undefined),
        NodeFSP.unlink(`${attachmentPath}.txt`).catch(() => undefined),
      ]),
    );
    return {
      relativePath: written.relativePath,
      sha256: written.sha256 ?? sha256Hex(bytes.value),
      byteLength: written.byteLength ?? bytes.value.length,
      mimeType,
    };
  });

  return WorkspaceAssetImport.of({ importAttachment });
});

export const layer = Layer.effect(WorkspaceAssetImport, make);
