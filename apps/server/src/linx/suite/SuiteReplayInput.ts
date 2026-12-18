// @effect-diagnostics nodeBuiltinImport:off - Match Pi's native SHA-256 over UTF-8 user text.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "node:crypto";
import * as FileSystem from "effect/FileSystem";
import {
  type ChatAttachment,
  type OrchestrationMessageContext,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2LinkedSender,
  type ScheduledTaskId,
  type ThreadId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";

import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { isProviderCommand, outputInstructions } from "../../orchestration-v2/runOutput.ts";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";
import { linxMessageInputDigest } from "../thread/LinxInputDigest.ts";

export const suiteReplayTextHash = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

const bytesHash = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

/** The exact user text the Pi adapter sends, including attachment paths and Composer context. */
export const suiteReplayProviderText = Effect.fn("SuiteReplayInput.providerText")(
  function* (input: {
    readonly message: SuiteReplayMessageInput;
    readonly attachmentsDir: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly outputSchema?: Parameters<typeof outputInstructions>[0] | undefined;
  }) {
    const projected = projectComposerContextForProvider({
      text: input.message.text,
      records: input.message.context?.records ?? [],
    });
    const noted = withMessageSenderNote(
      {
        createdBy: input.message.createdBy ?? "user",
        creationSource: input.message.creationSource ?? "web",
        ...(input.message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: input.message.scheduledTaskId }),
        ...(input.message.senderThreadId === undefined
          ? {}
          : { senderThreadId: input.message.senderThreadId }),
        ...(input.message.linkedSender === undefined
          ? {}
          : { linkedSender: input.message.linkedSender }),
      },
      projected,
    );
    const userText =
      input.outputSchema === undefined ||
      isProviderCommand({ text: noted, attachments: input.message.attachments })
        ? noted
        : `${noted}\n\n${outputInstructions(input.outputSchema)}`;
    return yield* providerMessageTextWithAttachmentPaths({
      text: userText,
      attachments: input.message.attachments,
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment }),
      resolveExtractedTextPath: (path) =>
        DocumentText.resolveExtractedTextPath(path).pipe(
          Effect.provideService(FileSystem.FileSystem, input.fileSystem),
        ),
    });
  },
);

export interface SuiteReplayMessageInput {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
}

/** The original attachment bytes must still be present at the size the message recorded. */
export const suiteReplayAttachmentsValid = Effect.fn("SuiteReplayInput.attachmentsValid")(
  function* (input: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly attachmentsDir: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentSegments?: ReadonlySet<string> | undefined;
  }) {
    return yield* Effect.forEach(
      input.attachments,
      (attachment) =>
        Effect.gen(function* () {
          if (input.attachmentSegments !== undefined) {
            const segment = parseThreadSegmentFromAttachmentId(attachment.id);
            if (segment === null || !input.attachmentSegments.has(segment)) return false;
          }
          const path = resolveAttachmentPath({
            attachmentsDir: input.attachmentsDir,
            attachment,
          });
          if (path === null) return false;
          const info = yield* input.fileSystem.stat(path).pipe(Effect.orElseSucceed(() => null));
          return info !== null && Number(info.size) === attachment.sizeBytes;
        }),
      { concurrency: 1 },
    ).pipe(Effect.map((results) => results.every(Boolean)));
  },
);

/** Hash of the original attachment metadata and bytes, independent of the replay thread. */
export const suiteReplayAttachmentsDigest = Effect.fn("SuiteReplayInput.attachmentsDigest")(
  function* (input: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly attachmentsDir: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentSegments?: ReadonlySet<string> | undefined;
  }) {
    if (input.attachments.length === 0) return null;
    const entries = yield* Effect.forEach(
      input.attachments,
      (attachment) =>
        Effect.gen(function* () {
          if (input.attachmentSegments !== undefined) {
            const segment = parseThreadSegmentFromAttachmentId(attachment.id);
            if (segment === null || !input.attachmentSegments.has(segment)) return null;
          }
          const path = resolveAttachmentPath({
            attachmentsDir: input.attachmentsDir,
            attachment,
          });
          if (path === null) return null;
          const info = yield* input.fileSystem.stat(path).pipe(Effect.orElseSucceed(() => null));
          if (info === null || Number(info.size) !== attachment.sizeBytes) return null;
          const bytes = yield* input.fileSystem
            .readFile(path)
            .pipe(Effect.orElseSucceed(() => null));
          if (bytes === null) return null;
          return {
            id: attachment.id,
            type: attachment.type,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            contentSha256: bytesHash(bytes),
          };
        }),
      { concurrency: 1 },
    );
    if (entries.some((entry) => entry === null)) return null;
    return bytesHash(canonicalExpertV2Json(entries));
  },
);

/** The replay thread may only run when the original message input still matches its seal. */
export const verifySuiteReplayInput = Effect.fn("SuiteReplayInput.verifyInput")(function* (input: {
  readonly message: SuiteReplayMessageInput;
  readonly expectedMessageInputSha256: string | null;
  readonly expectedAttachmentsSha256?: string | null | undefined;
  readonly expectedProviderTextSha256: string;
  readonly outputSchema?: Parameters<typeof outputInstructions>[0] | undefined;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
}) {
  if (
    input.expectedMessageInputSha256 !== null &&
    input.expectedMessageInputSha256 !== linxMessageInputDigest(input.message).inputSha256
  ) {
    return false;
  }
  if (
    input.message.attachments.length > 0 &&
    !(yield* suiteReplayAttachmentsValid({
      attachments: input.message.attachments,
      attachmentsDir: input.attachmentsDir,
      fileSystem: input.fileSystem,
    }))
  ) {
    return false;
  }
  if (input.message.attachments.length > 0) {
    if (input.expectedAttachmentsSha256 === null) return false;
    if (input.expectedAttachmentsSha256 !== undefined) {
      const actual = yield* suiteReplayAttachmentsDigest({
        attachments: input.message.attachments,
        attachmentsDir: input.attachmentsDir,
        fileSystem: input.fileSystem,
      });
      if (actual === null || actual !== input.expectedAttachmentsSha256) return false;
    }
  }
  const providerText = yield* suiteReplayProviderText({
    message: input.message,
    attachmentsDir: input.attachmentsDir,
    fileSystem: input.fileSystem,
    ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
  }).pipe(Effect.orElseSucceed(() => null));
  return (
    providerText !== null && suiteReplayTextHash(providerText) === input.expectedProviderTextSha256
  );
});

export const replayRootCommands = new Set<string>([
  "thread.create",
  "message.dispatch",
  "thread.visit",
  "thread.mark-unread",
  "thread.stop",
  "run.interrupt",
  "thread.interrupt.unresponsive",
  "thread.background-work.settle",
  "thread.archive",
  "thread.unarchive",
  "thread.delete",
  "thread.pin",
  "thread.unpin",
  "thread.pin.reorder",
  "thread.active.reorder",
  "thread.snooze",
  "thread.unsnooze",
  "thread.settle",
  "thread.auto-settle",
  "thread.unsettle",
  "thread.auto-settle.set",
  "thread.tag.set",
]);

interface NativeReplayBranch {
  readonly native_session_id: string;
  readonly cutoff_entry_id: string | null;
  readonly ancestor_entry_ids_json: string;
  readonly single_branch_sha256: string | null;
}

async function verifyNativeBranch(
  path: string,
  proof: NativeReplayBranch,
): Promise<"verified" | "conflict" | "missing"> {
  if (
    !NodePath.isAbsolute(path) ||
    !NodePath.basename(path).endsWith("_" + proof.native_session_id + ".jsonl")
  )
    return "conflict";
  const ids: unknown = JSON.parse(proof.ancestor_entry_ids_json);
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > 4096 ||
    ids.some((id) => typeof id !== "string") ||
    new Set(ids).size !== ids.length ||
    ids.at(-1) !== proof.cutoff_entry_id ||
    proof.single_branch_sha256 === null
  )
    return "conflict";
  const ancestors = new Set(ids);
  const file = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    if (!(await file.stat()).isFile()) return "missing";
    // Only the authorized prefix is decoded. Future conversation entries never become replay input.
    const hash = NodeCrypto.createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const bytes = Buffer.alloc(16384);
    let tail: Buffer = Buffer.alloc(0);
    let first = true;
    let index = 0;
    const limit = 4 * 1024 * 1024;
    for (let cursor = 0; cursor < limit;) {
      const { bytesRead } = await file.read(
        bytes,
        0,
        Math.min(bytes.length, limit - cursor),
        cursor,
      );
      if (bytesRead === 0) return "missing";
      cursor += bytesRead;
      tail = Buffer.concat([tail, bytes.subarray(0, bytesRead)]);
      let end;
      while ((end = tail.indexOf(10)) !== -1) {
        const line = decoder.decode(tail.subarray(0, end));
        tail = tail.subarray(end + 1);
        if (!line.trim()) continue;
        const entry: unknown = JSON.parse(line);
        if (typeof entry !== "object" || entry === null || !("id" in entry)) return "conflict";
        if (first) {
          if (
            !("type" in entry) ||
            entry.type !== "session" ||
            entry.id !== proof.native_session_id
          )
            return "conflict";
          first = false;
          continue;
        }
        if (!ancestors.has(entry.id)) continue;
        if (
          entry.id !== ids[index] ||
          !("parentId" in entry) ||
          entry.parentId !== (index === 0 ? null : ids[index - 1])
        )
          return "conflict";
        hash.update(JSON.stringify(entry)).update("\n");
        if (++index === ids.length)
          return hash.digest("hex") === proof.single_branch_sha256 ? "verified" : "conflict";
      }
    }
    return "missing";
  } finally {
    await file.close();
  }
}

export const verifySuiteReplayBranch = (path: string, proof: NativeReplayBranch) =>
  Effect.tryPromise({
    try: () => verifyNativeBranch(path, proof),
    catch: (cause) => (cause instanceof SyntaxError ? ("conflict" as const) : ("missing" as const)),
  }).pipe(Effect.catch((outcome) => Effect.succeed(outcome)));
