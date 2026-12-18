import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ThreadId,
  type ChatAttachment,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import { toComposerContextId } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import {
  suiteReplayAttachmentsDigest,
  suiteReplayProviderText,
  suiteReplayTextHash,
  verifySuiteReplayInput,
  verifySuiteReplayBranch,
} from "./SuiteReplayInput.ts";
import { linxMessageInputDigest, serializeLinxInitialMessage } from "../thread/LinxInputDigest.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";

it.effect(
  "verifies only the selected ancestors through the original cutoff and rejects a changed or missing branch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "suite-replay-" });
      const path = paths.join(temporary, "fixture_session.jsonl");
      const header = '{"type":"session","id":"session"}\n';
      const root = '{"type":"model_change","id":"root","parentId":null}\n';
      const sibling = '{"type":"message","id":"other","parentId":"root"}\n';
      const leaf = '{"type":"message","id":"leaf","parentId":"root","text":"历史"}\n';
      const proof = {
        native_session_id: "session",
        cutoff_entry_id: "leaf",
        ancestor_entry_ids_json: '["root","leaf"]',
        single_branch_sha256: suiteReplayTextHash(root + leaf),
      };
      const verify = verifySuiteReplayBranch(path, proof);
      yield* fs.writeFile(
        path,
        Buffer.concat([Buffer.from(header + root + sibling + leaf), Buffer.from([255, 10])]),
      );
      assert.equal(yield* verify, "verified");
      yield* fs.writeFileString(path, header + root + leaf.replace("历史", "changed"));
      assert.equal(yield* verify, "conflict");
      yield* fs.writeFileString(
        path,
        header + root + sibling + leaf.replace('"parentId":"root"', '"parentId":"other"'),
      );
      assert.equal(yield* verify, "conflict");
      yield* fs.writeFileString(path, header + root);
      assert.equal(yield* verify, "missing");
      yield* fs.rename(path, path + ".moved");
      assert.equal(yield* verify, "missing");
      yield* fs.symlink(path + ".moved", path);
      assert.equal(yield* verify, "missing");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses replay when the original attachment, context, or input digest no longer matches",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "suite-replay-verify-",
      });
      const attachment: ChatAttachment = {
        id: ChatAttachmentId.make("replay-verify-12345678-1234-1234-1234-123456789abc"),
        type: "file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
      };
      const attachmentPath = resolveAttachmentPath({ attachmentsDir, attachment })!;
      yield* fs.writeFile(attachmentPath, Uint8Array.from([1, 2, 3]));
      const context: OrchestrationMessageContext = {
        version: 1,
        records: [
          {
            version: 1,
            contextId: toComposerContextId("ctx-1"),
            label: "notes.md",
            kind: "mention",
            path: "notes.md",
          },
        ],
      };
      const message = {
        text: "Inspect [notes.md](t3-context://v1/mention/ctx-1)",
        attachments: [attachment],
        context,
      };
      const providerText = yield* suiteReplayProviderText({
        message,
        attachmentsDir,
        fileSystem: fs,
      });
      const inputSha256 = linxMessageInputDigest(message).inputSha256;
      const providerTextSha256 = suiteReplayTextHash(providerText);
      const verify = (overrides?: {
        readonly message?: typeof message;
        readonly inputSha256?: string;
        readonly providerTextSha256?: string;
      }) =>
        verifySuiteReplayInput({
          message: overrides?.message ?? message,
          expectedMessageInputSha256: overrides?.inputSha256 ?? inputSha256,
          expectedProviderTextSha256: overrides?.providerTextSha256 ?? providerTextSha256,
          attachmentsDir,
          fileSystem: fs,
        });

      assert.isTrue(yield* verify());
      assert.isFalse(yield* verify({ inputSha256: "0".repeat(64) }));
      assert.isFalse(yield* verify({ providerTextSha256: "0".repeat(64) }));
      assert.isFalse(
        yield* verify({
          message: { ...message, text: `${message.text} changed` },
        }),
      );
      assert.isFalse(
        yield* verify({
          message: { ...message, context: { version: 1, records: [] } },
        }),
      );
      assert.isFalse(
        yield* verify({
          message: {
            ...message,
            attachments: [{ ...attachment, name: "replaced.txt", sizeBytes: 3 }],
          },
        }),
      );
      const attachmentsSha = yield* suiteReplayAttachmentsDigest({
        attachments: [attachment],
        attachmentsDir,
        fileSystem: fs,
      });
      assert.isNotNull(attachmentsSha);
      yield* fs.writeFile(attachmentPath, Uint8Array.from([9, 8, 7]));
      assert.isFalse(
        yield* verifySuiteReplayInput({
          message,
          expectedMessageInputSha256: inputSha256,
          expectedAttachmentsSha256: attachmentsSha,
          expectedProviderTextSha256: providerTextSha256,
          attachmentsDir,
          fileSystem: fs,
        }),
      );
      yield* fs.writeFile(attachmentPath, Uint8Array.from([1, 2, 3]));
      assert.isTrue(
        yield* verifySuiteReplayInput({
          message,
          expectedMessageInputSha256: inputSha256,
          expectedAttachmentsSha256: attachmentsSha,
          expectedProviderTextSha256: providerTextSha256,
          attachmentsDir,
          fileSystem: fs,
        }),
      );
      yield* fs.remove(attachmentPath);
      assert.isFalse(yield* verify());
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "projects attachment paths and Composer context into replay provider text and input digests",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "suite-replay-input-",
      });
      const attachment: ChatAttachment = {
        id: ChatAttachmentId.make("replay-thread-12345678-1234-1234-1234-123456789abc"),
        type: "file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
      };
      const context: OrchestrationMessageContext = {
        version: 1,
        records: [
          {
            version: 1,
            contextId: toComposerContextId("ctx-1"),
            label: "notes.md",
            kind: "mention",
            path: "notes.md",
          },
        ],
      };
      const message = {
        text: "Inspect [notes.md](t3-context://v1/mention/ctx-1)",
        attachments: [attachment],
        context,
      };
      const providerText = yield* suiteReplayProviderText({
        message,
        attachmentsDir,
        fileSystem: fs,
      });
      assert.include(providerText, "[Mention: notes.md; ref=ctx-1]");
      assert.include(providerText, "notes.txt");
      assert.include(providerText, attachmentsDir);

      const bare = linxMessageInputDigest({ text: message.text });
      const full = linxMessageInputDigest(message);
      assert.notEqual(full.attachmentsSha256, bare.attachmentsSha256);
      assert.notEqual(full.contextSha256, bare.contextSha256);
      assert.notEqual(full.inputSha256, bare.inputSha256);
      assert.equal(
        full.inputSha256,
        linxMessageInputDigest({
          text: message.text,
          attachments: [attachment],
          context,
        }).inputSha256,
      );
      assert.equal(
        linxMessageInputDigest({ text: "Hi" }).inputSha256,
        linxMessageInputDigest({ text: "Hi", attachments: [] }).inputSha256,
      );
      assert.equal(
        serializeLinxInitialMessage({ text: "Hi" }),
        serializeLinxInitialMessage({ text: "Hi", attachments: [] }),
      );
      assert.notEqual(
        serializeLinxInitialMessage({ text: "Hi", attachments: [attachment], context }),
        serializeLinxInitialMessage({ text: "Hi" }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("matches the sender note and output schema instructions sent to the provider", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const attachmentsDir = yield* fs.makeTempDirectoryScoped({
      prefix: "suite-replay-provider-text-",
    });
    const message = {
      text: "Summarize the finding.",
      attachments: [],
      createdBy: "agent" as const,
      creationSource: "web" as const,
      senderThreadId: ThreadId.make("parent-thread"),
    };
    const plain = yield* suiteReplayProviderText({ message, attachmentsDir, fileSystem: fs });
    assert.isTrue(
      plain.startsWith('[T3 Code: the agent in T3 thread "parent-thread" sent this message'),
    );
    assert.notInclude(plain, "t3_submit_output");
    const outputSchema = { type: "object" as const };
    const withOutput = yield* suiteReplayProviderText({
      message,
      attachmentsDir,
      fileSystem: fs,
      outputSchema,
    });
    assert.include(withOutput, "t3_submit_output");
    assert.include(withOutput, '{"type":"object"}');
  }).pipe(Effect.provide(NodeServices.layer)),
);
