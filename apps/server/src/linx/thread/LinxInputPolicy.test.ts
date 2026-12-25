// oxlint-disable-next-line effecttsgo/node-builtin-import -- test fixtures create real workspace symlinks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures build symlinked workspace paths.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ChatAttachment,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { toComposerContextId } from "@t3tools/shared/composerContextReferences";

import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "./ThreadBindingRepository.ts";
import {
  validateLinxInput,
  validateLinxThreadMessage,
  type LinxInputActor,
} from "./LinxInputPolicy.ts";

const environmentId = "environment-a";
const projectId = ProjectId.make("project-a");
const actor: LinxInputActor = {
  environmentId,
  actor: "actor-a",
  canReadProjectFiles: true,
};

const contextRecord = (
  record: Record<string, unknown>,
  contextId = "ctx-1",
): OrchestrationMessageContext =>
  ({
    version: 1,
    records: [{ version: 1, contextId, label: "Context", ...record }],
  }) as unknown as OrchestrationMessageContext;

const makeLayer = (workspaceRoot: string) =>
  Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(ProjectStoreV2, {
      get: (id: ProjectId) =>
        Effect.succeed(
          id === projectId ? Option.some({ workspaceRoot, deletedAt: null }) : Option.none(),
        ),
    } as never),
    Layer.succeed(ProjectionStoreV2, {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed({
          id: threadId,
          projectId:
            threadId === ThreadId.make("other-project-thread")
              ? ProjectId.make("project-b")
              : projectId,
          deletedAt: null,
        }),
    } as never),
    Layer.succeed(PeerLinks.PeerLinks, {
      enabled: Effect.succeed(true),
      get: (id: EnvironmentId) =>
        Effect.succeed(
          id === EnvironmentId.make("linked-environment")
            ? Option.some({
                environmentId: id,
                expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
              } as never)
            : id === EnvironmentId.make("expired-environment")
              ? Option.some({
                  environmentId: id,
                  expiresAt: DateTime.makeUnsafe("1969-01-01T00:00:00.000Z"),
                } as never)
              : Option.none(),
        ),
    } as never),
    Layer.succeed(ExpertSnapshotService, {
      getById: () =>
        Effect.succeed({
          snapshotId: "snapshot-a",
          assemblyHash: "assembly-hash",
          skillSelection: [],
        } as never),
    } as never),
    Layer.succeed(SkillPackageService, {
      frozenNodes: () => Effect.succeed([{ packageId: "skill-package", revision: 1 }] as never),
      getByRef: () => Effect.succeed({ name: "frozen-skill" } as never),
    } as never),
  );

const validate = (input: {
  readonly threadId?: string;
  readonly scope?: { readonly kind: "project" | "scratch" };
  readonly snapshotId?: string;
  readonly context?: OrchestrationMessageContext;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly text?: string;
  readonly actor?: LinxInputActor | undefined;
}) =>
  validateLinxInput({
    threadId: input.threadId ?? "thread-a",
    projectId,
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
    actor: "actor" in input ? input.actor : actor,
    message: {
      text: input.text ?? "Inspect the input.",
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.context === undefined ? {} : { context: input.context }),
    },
  });

it.effect("rejects unauthorized and out-of-workspace Context before a provider sees it", () => {
  const workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-input-policy-"));
  const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-input-outside-"));
  NodeFS.writeFileSync(NodePath.join(workspace, "inside.md"), "inside");
  NodeFS.writeFileSync(NodePath.join(outside, "secret.md"), "secret");
  NodeFS.symlinkSync(outside, NodePath.join(workspace, "escape"));
  return Effect.gen(function* () {
    const layer = makeLayer(workspace);
    const run = (input: Parameters<typeof validate>[0]) =>
      validate(input).pipe(Effect.provide(layer));

    yield* run({
      context: contextRecord({ kind: "mention", path: "inside.md" }),
    });
    const traversal = yield* Effect.flip(
      run({ context: contextRecord({ kind: "mention", path: "../secret.md" }) }),
    );
    assert.equal(traversal.code, "invalid_request");
    const symlink = yield* Effect.flip(
      run({ context: contextRecord({ kind: "mention", path: "escape/secret.md" }) }),
    );
    assert.equal(symlink.code, "forbidden");
    const scratchFile = yield* Effect.flip(
      run({
        scope: { kind: "scratch" },
        context: contextRecord({ kind: "mention", path: "inside.md" }),
      }),
    );
    assert.equal(scratchFile.code, "forbidden");

    yield* run({
      context: contextRecord({ kind: "environment", environmentId }),
    });
    yield* run({
      context: contextRecord({ kind: "environment", environmentId: "linked-environment" }),
    });
    const unknownEnvironment = yield* Effect.flip(
      run({
        context: contextRecord({ kind: "environment", environmentId: "unknown-environment" }),
      }),
    );
    assert.equal(unknownEnvironment.code, "forbidden");
    const expiredEnvironment = yield* Effect.result(
      run({
        context: contextRecord({ kind: "environment", environmentId: "expired-environment" }),
      }),
    );
    assert.equal(expiredEnvironment._tag, "Failure", "expired environment should be rejected");
    if (expiredEnvironment._tag === "Failure")
      assert.equal(expiredEnvironment.failure.code, "forbidden");

    const readDenied = yield* Effect.result(
      run({
        actor: { ...actor, canReadProjectFiles: false },
        context: contextRecord({ kind: "mention", path: "inside.md" }),
      }),
    );
    assert.equal(readDenied._tag, "Failure", "a read-less actor should be rejected");
    if (readDenied._tag === "Failure") assert.equal(readDenied.failure.code, "forbidden");
    const danglingEscape = NodePath.join(workspace, "dangling-escape.md");
    NodeFS.symlinkSync(NodePath.join(outside, "not-created-yet.md"), danglingEscape);
    const dangling = yield* Effect.result(
      run({ context: contextRecord({ kind: "mention", path: "dangling-escape.md" }) }),
    );
    assert.equal(dangling._tag, "Failure", "a dangling symlink should be rejected");
    if (dangling._tag === "Failure") assert.equal(dangling.failure.code, "forbidden");

    yield* run({
      context: contextRecord({
        kind: "thread",
        environmentId,
        threadId: "same-project-thread",
        title: "Same project",
      }),
    });
    const foreignProject = yield* Effect.flip(
      run({
        context: contextRecord({
          kind: "thread",
          environmentId,
          threadId: "other-project-thread",
          title: "Other project",
        }),
      }),
    );
    assert.equal(foreignProject.code, "forbidden");
    yield* run({
      context: contextRecord({
        kind: "thread",
        environmentId: "linked-environment",
        threadId: "linked-thread",
        title: "Linked thread",
      }),
    });
    const linkedSuite = yield* Effect.flip(
      run({
        context: contextRecord({
          kind: "thread",
          environmentId: "linked-environment",
          threadId: "linx:suite:v2:member:linked",
          title: "Linked Suite thread",
        }),
      }),
    );
    assert.equal(linkedSuite.code, "forbidden");
    const unknownEnvironmentThread = yield* Effect.flip(
      run({
        context: contextRecord({
          kind: "thread",
          environmentId: "unknown-environment",
          threadId: "remote-thread",
          title: "Remote thread",
        }),
      }),
    );
    assert.equal(unknownEnvironmentThread.code, "forbidden");
    const citation = {
      version: 1 as const,
      environmentId,
      threadId: ThreadId.make("same-project-thread"),
      messageId: "message-1",
      text: "Answer",
      start: 0,
      end: 6,
      prefix: "",
      suffix: "",
    };
    yield* run({
      context: contextRecord({ kind: "response", citation, itemId: "item-1" }),
    });
    const foreignResponse = yield* Effect.result(
      run({
        context: contextRecord({
          kind: "response",
          citation: { ...citation, threadId: ThreadId.make("other-project-thread") },
          itemId: "item-2",
        }),
      }),
    );
    assert.equal(foreignResponse._tag, "Failure", "a foreign response should be rejected");
    if (foreignResponse._tag === "Failure") assert.equal(foreignResponse.failure.code, "forbidden");

    yield* run({
      snapshotId: "snapshot-a",
      context: contextRecord({ kind: "skill", name: "frozen-skill" }),
    });
    const foreignSkill = yield* Effect.flip(
      run({
        snapshotId: "snapshot-a",
        context: contextRecord({ kind: "skill", name: "foreign-skill" }),
      }),
    );
    assert.equal(foreignSkill.code, "forbidden");
  }).pipe(Effect.provide(NodeServices.layer));
});

it.effect("validates attachment IDs, limits, and Context attachment bindings", () => {
  const workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "linx-input-attach-"));
  return Effect.gen(function* () {
    const layer = makeLayer(workspace);
    const run = (input: Parameters<typeof validate>[0]) =>
      validate(input).pipe(Effect.provide(layer));
    const pending: ChatAttachment = {
      id: ChatAttachmentId.make(createPendingAttachmentId("png")!),
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const foreign: ChatAttachment = {
      id: ChatAttachmentId.make(createAttachmentId("other-thread")!),
      type: "image",
      name: "other.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };

    const empty = yield* Effect.flip(run({ text: "   " }));
    assert.equal(empty.code, "invalid_request");
    const duplicate = yield* Effect.flip(run({ attachments: [pending, pending] }));
    assert.equal(duplicate.code, "invalid_request");
    const wrongSegment = yield* Effect.flip(run({ attachments: [foreign] }));
    assert.equal(wrongSegment.code, "invalid_request");
    const unboundContext = yield* Effect.flip(
      run({
        attachments: [pending],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: toComposerContextId("ctx-1"),
              label: "Missing",
              kind: "image",
              attachmentId: "not-attached",
              name: "missing.png",
              mimeType: "image/png",
              sizeBytes: 1,
            },
          ],
        },
      }),
    );
    assert.equal(unboundContext.code, "invalid_request");
    const forgedMetadata = yield* Effect.flip(
      run({
        attachments: [pending],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: toComposerContextId("ctx-1"),
              label: "Shot",
              kind: "image",
              attachmentId: pending.id,
              name: pending.name,
              mimeType: "image/jpeg",
              sizeBytes: pending.sizeBytes,
            },
          ],
        },
      }),
    );
    assert.equal(forgedMetadata.code, "invalid_request");
    yield* run({
      attachments: [pending],
      context: {
        version: 1,
        records: [
          {
            version: 1,
            contextId: toComposerContextId("ctx-1"),
            label: "Shot",
            kind: "image",
            attachmentId: pending.id,
            name: pending.name,
            mimeType: pending.mimeType,
            sizeBytes: pending.sizeBytes,
          },
        ],
      },
    });
  }).pipe(Effect.provide(NodeServices.layer));
});

it.effect("validates standalone Expert threads as Linx input threads", () =>
  Effect.gen(function* () {
    const bindings = Layer.succeed(ThreadBindingRepository, {
      getBinding: (threadId: string) =>
        Effect.succeed({
          threadId,
          snapshotId: "snapshot-a",
          projectId: projectId,
        } as never),
    } as never);
    const foreign: ChatAttachment = {
      id: ChatAttachmentId.make(createAttachmentId("other-thread")!),
      type: "image",
      name: "other.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    for (const threadId of ["linx:standalone-expert:legacy-expert"]) {
      const failure = yield* Effect.flip(
        validateLinxThreadMessage({
          threadId,
          actor,
          message: { text: "Inspect", attachments: [foreign] },
        }).pipe(Effect.provide(bindings)),
      );
      assert.equal(failure.code, "invalid_request");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
