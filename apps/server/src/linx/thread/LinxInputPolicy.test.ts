// @effect-diagnostics nodeBuiltinImport:off - test fixtures create real workspace symlinks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { toComposerContextId } from "@t3tools/shared/composerContextReferences";

import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { validateLinxInput, type LinxInputActor } from "./LinxInputPolicy.ts";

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
      get: (id: EnvironmentId) =>
        Effect.succeed(
          id === EnvironmentId.make("linked-environment")
            ? Option.some({ environmentId: id } as never)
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
