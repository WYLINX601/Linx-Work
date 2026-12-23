// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fixture writes a real pending attachment.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fixture builds a real attachment path.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ChatAttachment,
  type LinxOpenSuiteMemberInput,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { SessionStore } from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import {
  CommandReceiptStoreV2,
  type CommandReceiptV2,
} from "../../orchestration-v2/CommandReceiptStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import {
  attachmentRelativePath,
  createPendingAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import { ExpertDefinitionService } from "../expert/ExpertDefinitionService.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { layer as sqliteLayer, LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { layer as bindingLayer } from "../thread/ThreadBindingRepository.ts";
import { ThreadLauncher } from "../thread/ThreadLauncher.ts";
import { SuiteContextService, type ResolvedSuiteContext } from "./SuiteContextService.ts";
import { SuiteMemberService, layer as suiteMemberLayer } from "./SuiteMemberService.ts";
import { SuiteScratchReservations } from "./SuiteScratchReservations.ts";
import { NO_WRITE_TASK_PERMISSION } from "./SuiteTaskPermission.ts";
import { SuiteV2ExecutionPolicy } from "./SuiteV2ExecutionPolicy.ts";
import { SuiteV2Service } from "./SuiteV2Service.ts";

const environmentId = EnvironmentId.make("environment-suite-member");
const projectId = ProjectId.make("project-suite-member");
const modelSelection = {
  instanceId: ProviderInstanceId.make("pi"),
  model: "probe-model",
} satisfies ModelSelection;
const suiteContextId = "suite-context-1";
const suiteSnapshotId = "suite-snapshot-1";
const seatSnapshotId = "seat-snapshot-1";
const createdAt = IsoDateTime.make("2026-12-17T00:00:00.000Z");

const projectRow = (workspaceRoot: string): ProjectRow => ({
  projectId,
  workspaceRoot,
  title: "Suite project",
  hasCustomTitle: false,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt,
  updatedAt: createdAt,
  deletedAt: null,
});

const makeContext = (workspaceRoot: string): ResolvedSuiteContext => ({
  suiteContextId,
  environmentId,
  ownerActor: "member-a",
  projectId,
  suiteSnapshotId,
  scope: { kind: "project" },
  scopeRoot: "",
  workspaceRoot,
  modelSelection: null,
  taskPermission: {
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  },
  contextRevision: 1,
  snapshot: {
    version: 2,
    suiteId: "suite-1",
    suiteRevision: 1,
    configuration: {
      name: "Review Suite",
      coordinator: {
        memberKey: "lead",
        expertId: "lead-expert",
        expertRevision: 1,
        title: "Lead",
        responsibilities: "Coordinate",
        roleType: "coordinator",
        enabled: true,
      },
      specialists: [
        {
          memberKey: "researcher",
          expertId: "researcher-expert",
          expertRevision: 1,
          title: "Researcher",
          responsibilities: "Research",
          roleType: "specialist",
          enabled: true,
        },
      ],
      workflows: [],
      instructions: "",
      policy: {
        maxActiveDelegations: 4,
        sandbox: "read-only",
        workspaceIsolation: "shared",
        approval: "never",
      },
      referenceSelectors: [],
    },
    resolvedSeats: [
      {
        memberKey: "researcher",
        expertId: "researcher-expert",
        revision: 1,
        snapshotId: seatSnapshotId,
        contentHash: "a".repeat(64),
        assemblyHash: "b".repeat(64),
      },
    ],
    resolvedWorkflows: [],
  },
});

const makeReceipt = (
  commandId: CommandId,
  threadId: ThreadId,
  commandType: string,
): CommandReceiptV2 => ({
  commandId,
  threadId,
  commandType,
  acceptedAt: DateTime.makeUnsafe("2026-12-17T00:00:00.000Z"),
  resultSequence: 1,
  status: "accepted",
  error: null,
});

const memberInput = (
  clientRequestId: string,
  workspaceRoot: string,
  input: Partial<LinxOpenSuiteMemberInput["initialMessage"]> & { readonly text: string },
): LinxOpenSuiteMemberInput => {
  return {
    suiteContextId,
    memberKey: "researcher",
    initialMessage: {
      clientRequestId,
      ...input,
    },
  };
};

const makeStack = (input: {
  readonly workspaceRoot: string;
  readonly pendingAttachmentSize?: number;
  readonly referenceShell?: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
  };
  readonly contextOverrides?: Partial<ResolvedSuiteContext>;
}) => {
  const context = { ...makeContext(input.workspaceRoot), ...input.contextOverrides };
  const receipts = new Map<CommandId, CommandReceiptV2>();
  const commands: Array<OrchestrationV2Command> = [];
  const launches: Array<{ readonly threadId: string }> = [];
  const scratchPreparations: Array<{
    readonly threadId: ThreadId;
    readonly taskPermissionJson?: string | null;
  }> = [];
  let projected: {
    readonly threadId: ThreadId;
    readonly runId: string;
    readonly messageId: MessageId;
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context: unknown;
  } | null = null;
  const shell = {
    id: ThreadId.make("unused"),
    projectId,
    archivedAt: null,
    deletedAt: null,
    latestRunId: null,
    worktreePath: "/tmp/linx-suite-worktree",
  };
  const dependencies = Layer.mergeAll(
    Layer.succeed(SuiteContextService, {
      authorizeOpenMember: () => Effect.succeed(context),
      assertRequiredReferencesAvailable: () => Effect.void,
      authorizeHistory: () => Effect.succeed(context),
    } as never),
    Layer.succeed(SuiteV2Service, { assertActiveSeat: () => Effect.void } as never),
    Layer.succeed(SuiteV2ExecutionPolicy, {
      validateModel: () => Effect.void,
      validateWorkspace: () => Effect.void,
    } as never),
    Layer.succeed(ExpertSnapshotService, {
      getById: () =>
        Effect.succeed({
          snapshotId: seatSnapshotId,
          expertId: "researcher-expert",
          schemaVersion: 2,
          configuration: {
            nativeTools: ["read_file", "write_file"],
            mcpGrants: [{ connectionId: "mcp-1", tools: ["search", "write"] }],
          },
        } as never),
    } as never),
    Layer.succeed(ExpertDefinitionService, {
      identity: () =>
        Effect.succeed({ title: "Researcher", icon: null, preferredModel: null } as never),
    } as never),
    Layer.succeed(ThreadLauncher, {
      resolveExpertModel: () => Effect.succeed(modelSelection),
    } as never),
    Layer.succeed(ProjectStoreV2, {
      get: (id: ProjectId) =>
        Effect.succeed(
          id === projectId ? Option.some(projectRow(input.workspaceRoot)) : Option.none(),
        ),
    } as never),
    Layer.succeed(ProjectionStoreV2, {
      getThreadShell: (threadId: ThreadId) => {
        if (input.referenceShell?.threadId === threadId) {
          return Effect.succeed({
            ...shell,
            id: threadId,
            projectId: input.referenceShell.projectId,
          } as never);
        }
        if (!launches.some((launch) => launch.threadId === threadId)) {
          return Effect.succeed(null);
        }
        return Effect.succeed({ ...shell, id: threadId } as never);
      },
      getThreadRecords: (_threadId: ThreadId, fields: ReadonlyArray<string>) =>
        Effect.succeed(
          (fields.includes("runs")
            ? {
                runs: [
                  projected === null
                    ? null
                    : {
                        id: projected.runId,
                        userMessageId: projected.messageId,
                        ordinal: 1,
                        status: "running",
                      },
                ].filter((run) => run !== null),
              }
            : {}) as never,
        ),
      getMessagesById: (_threadId: ThreadId, ids: ReadonlyArray<MessageId>) =>
        Effect.succeed(
          new Map(
            ids.flatMap((id) =>
              projected === null || projected.messageId !== id
                ? []
                : [
                    [
                      id,
                      {
                        id,
                        threadId: projected.threadId,
                        runId: projected.runId,
                        role: "user",
                        text: projected.text,
                        attachments: projected.attachments,
                        ...(projected.context === undefined ? {} : { context: projected.context }),
                      },
                    ] as const,
                  ],
            ),
          ) as never,
        ),
    } as never),
    Layer.succeed(ThreadLaunchService, {
      launch: (request: { readonly commandId: CommandId; readonly threadId: string }) => {
        launches.push({ threadId: request.threadId });
        receipts.set(
          request.commandId,
          makeReceipt(request.commandId, ThreadId.make(request.threadId), "thread.create"),
        );
        return Effect.succeed({
          resumed: false,
          runId: null,
          workspaceStrategy: {
            type: "existing_worktree",
            worktreePath: "/tmp/linx-suite-worktree",
          },
        });
      },
    } as never),
    Layer.succeed(ThreadManagementService, {
      dispatch: (command: OrchestrationV2Command) => {
        commands.push(command);
        if (command.type === "message.dispatch") {
          receipts.set(
            command.commandId,
            makeReceipt(command.commandId, command.threadId, "message.dispatch"),
          );
          projected = {
            threadId: command.threadId,
            runId: "run-suite-member-1",
            messageId: command.messageId,
            text: command.text,
            attachments: command.attachments,
            context: command.context,
          };
          return Effect.succeed({
            sequence: commands.length,
            storedEvents: [
              {
                event: {
                  type: "message.updated",
                  payload: { attachments: command.attachments },
                },
              },
            ],
          } as never);
        }
        return Effect.succeed({ sequence: commands.length, storedEvents: [] } as never);
      },
      hasReceipt: (commandId: CommandId) => Effect.succeed(receipts.has(commandId)),
    } as never),
    Layer.succeed(CommandReceiptStoreV2, {
      getByCommandId: (commandId: CommandId) =>
        Effect.succeed(
          receipts.get(commandId) === undefined
            ? Option.none()
            : Option.some(receipts.get(commandId)!),
        ),
    } as never),
    Layer.succeed(SessionStore, {
      listActive: () => Effect.succeed([]),
    } as never),
    Layer.succeed(ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    } as never),
    Layer.succeed(DocumentText.DocumentText, {
      ensure: () => Effect.undefined,
    } as never),
    Layer.succeed(SuiteScratchReservations, {
      prepare: (request: {
        readonly threadId: ThreadId;
        readonly taskPermissionJson?: string | null;
      }) => {
        scratchPreparations.push({
          threadId: request.threadId,
          ...(request.taskPermissionJson === undefined
            ? {}
            : { taskPermissionJson: request.taskPermissionJson }),
        });
        return Effect.succeed({ folder: "/tmp/linx-suite-scratch", commandId: "command" });
      },
      release: () => Effect.void,
    } as never),
  );
  const layer = suiteMemberLayer.pipe(
    Layer.provideMerge(dependencies),
    Layer.provideMerge(bindingLayer),
    Layer.provideMerge(sqliteLayer(":memory:")),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "linx-suite-member-" })),
    Layer.provideMerge(NodeServices.layer),
  );
  return { layer, commands, launches, context, scratchPreparations };
};

const actor = {
  environmentId,
  actor: "member-a",
  canReadProjectFiles: true,
  canWriteProjectFiles: true,
  canManageSuiteProjectAccess: true,
};

const seedSuiteDatabase = Effect.fn("SuiteMemberService.test.seedSuiteDatabase")(function* (
  workspaceRoot: string,
) {
  const sql = yield* LinxSqlClient;
  yield* runLinxMigrations;
  yield* sql`
    INSERT INTO suite_snapshots (suite_snapshot_id, suite_id, revision, content_json, content_hash, created_at)
    VALUES (${suiteSnapshotId}, 'suite-1', 1, '{}', ${"c".repeat(64)}, ${createdAt})
  `;
  yield* sql`
    INSERT INTO suite_contexts (suite_context_id, environment_id, project_id, owner_actor, suite_snapshot_id, scope_json, context_revision, created_at)
    VALUES (${suiteContextId}, ${environmentId}, ${projectId}, ${actor.actor}, ${suiteSnapshotId}, '{"kind":"project"}', 1, ${createdAt})
  `;
  yield* sql`
    INSERT INTO expert_snapshots (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
    VALUES (${seatSnapshotId}, 'researcher-expert', 1, '{}', ${"d".repeat(64)}, ${createdAt})
  `;
  return workspaceRoot;
});

it.effect(
  "claims member attachments, remaps Context, and reuses the same first message on retry",
  () =>
    Effect.gen(function* () {
      const fs = yield* Effect.promise(() => import("node:fs/promises"));
      const workspaceRoot = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const directory = await fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-ws-"));
          return directory;
        }),
        (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
      );
      const pendingId = createPendingAttachmentId("png");
      const attachment: ChatAttachment = {
        type: "image",
        id: ChatAttachmentId.make(pendingId),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const stack = makeStack({ workspaceRoot });
      yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const pendingPath = NodePath.join(
          config.attachmentsDir,
          attachmentRelativePath(attachment)!,
        );
        NodeFS.mkdirSync(NodePath.dirname(pendingPath), { recursive: true });
        NodeFS.writeFileSync(pendingPath, Buffer.from([1, 2, 3]));
        yield* seedSuiteDatabase(workspaceRoot);
        const members = yield* SuiteMemberService;
        const request = memberInput("member-first", workspaceRoot, {
          text: "Inspect the screenshot.",
          attachments: [attachment],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: "file-1" as never,
                label: "shot.png",
                kind: "image",
                attachmentId: pendingId as never,
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 3,
              },
            ],
          },
        });
        const opened = yield* members.open(request, actor);
        assert.isFalse(opened.reused);
        assert.isTrue(opened.threadId.startsWith("linx:suite:v2:member:"));
        assert.lengthOf(stack.commands, 1);
        const command = stack.commands[0];
        assert.equal(command?.type, "message.dispatch");
        if (command?.type !== "message.dispatch") return;
        assert.lengthOf(command.attachments, 1);
        const claimed = command.attachments[0]!;
        const segment = toSafeThreadAttachmentSegment(opened.threadId);
        assert.isTrue(claimed.id.startsWith(`${segment}-`));
        assert.notEqual(claimed.id, pendingId);
        assert.equal(command.context?.records[0]?.kind, "image");
        const fileRecord = command.context?.records[0];
        assert.isTrue(
          fileRecord !== undefined &&
            "attachmentId" in fileRecord &&
            fileRecord.attachmentId === claimed.id,
          "the Context attachment id must track the claim",
        );
        const claimedPath = NodePath.join(config.attachmentsDir, attachmentRelativePath(claimed)!);
        assert.isTrue(NodeFS.existsSync(claimedPath));
        assert.equal(NodeFS.statSync(claimedPath).size, 3);

        const retried = yield* members.open(request, actor);
        assert.isTrue(retried.reused);
        assert.equal(retried.threadId, opened.threadId);
        assert.lengthOf(stack.commands, 1);
      }).pipe(Effect.provide(stack.layer));
    }),
);

it.effect("rejects unauthorized Context before any attachment claim or dispatch", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-acl-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    );
    const stack = makeStack({
      workspaceRoot,
      referenceShell: {
        threadId: ThreadId.make("foreign-thread"),
        projectId: ProjectId.make("other-project"),
      },
    });
    yield* Effect.gen(function* () {
      yield* seedSuiteDatabase(workspaceRoot);
      const members = yield* SuiteMemberService;
      const failure = yield* Effect.flip(
        members.open(
          memberInput("member-acl", workspaceRoot, {
            text: "Read the foreign thread.",
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  contextId: "thread-1" as never,
                  label: "Foreign thread",
                  kind: "thread",
                  environmentId,
                  threadId: ThreadId.make("foreign-thread"),
                  title: "Foreign thread",
                },
              ],
            },
          }),
          actor,
        ),
      );
      assert.equal(failure.code, "forbidden");
      assert.lengthOf(stack.commands, 0);
      assert.lengthOf(stack.launches, 0);
    }).pipe(Effect.provide(stack.layer));
  }),
);

it.effect("rejects reused initial-message keys with changed attachments or Context", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-idem-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    );
    const stack = makeStack({ workspaceRoot });
    yield* Effect.gen(function* () {
      yield* seedSuiteDatabase(workspaceRoot);
      const members = yield* SuiteMemberService;
      const first = memberInput("member-idempotent", workspaceRoot, {
        text: "Original input.",
      });
      yield* members.open(first, actor);
      assert.lengthOf(stack.commands, 1);
      const changed = memberInput("member-idempotent", workspaceRoot, {
        text: "Changed input.",
      });
      const failure = yield* Effect.flip(members.open(changed, actor));
      assert.equal(failure.code, "idempotency_conflict");

      NodeFS.writeFileSync(NodePath.join(workspaceRoot, "notes.md"), "notes");
      const changedContext = memberInput("member-idempotent", workspaceRoot, {
        text: "Original input.",
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: "mention-1" as never,
              label: "notes.md",
              kind: "mention",
              path: "notes.md",
            },
          ],
        },
      });
      const contextFailure = yield* Effect.flip(members.open(changedContext, actor));
      assert.equal(contextFailure.code, "idempotency_conflict");

      const config = yield* ServerConfig.ServerConfig;
      const pendingId = createPendingAttachmentId("png");
      const attachment: ChatAttachment = {
        type: "image",
        id: ChatAttachmentId.make(pendingId),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const pendingPath = NodePath.join(config.attachmentsDir, attachmentRelativePath(attachment)!);
      NodeFS.mkdirSync(NodePath.dirname(pendingPath), { recursive: true });
      NodeFS.writeFileSync(pendingPath, Buffer.from([1, 2, 3]));
      const changedAttachments = memberInput("member-idempotent", workspaceRoot, {
        text: "Original input.",
        attachments: [attachment],
      });
      const attachmentFailure = yield* Effect.flip(members.open(changedAttachments, actor));
      assert.equal(attachmentFailure.code, "idempotency_conflict");
      assert.lengthOf(stack.commands, 1);
    }).pipe(Effect.provide(stack.layer));
  }),
);

it.effect("persists narrowed member task permissions and intersects them with the Context", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-task-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    );
    const stack = makeStack({
      workspaceRoot,
      contextOverrides: {
        snapshot: {
          ...makeContext(workspaceRoot).snapshot,
          resolvedWorkflows: [
            {
              workflowId: "review",
              assemblyHash: "a".repeat(64),
              packageId: "skill_" + "b".repeat(24),
              revision: 1,
              contentHash: "c".repeat(64),
            },
          ],
          configuration: {
            ...makeContext(workspaceRoot).snapshot.configuration,
            policy: { maxActiveDelegations: 4 },
            workflows: [],
          },
        },
        taskPermission: {
          chat: true,
          read: true,
          scratchWrite: false,
          projectWrite: true,
          mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
          nativeTools: ["read_file"],
        },
      },
    });
    yield* Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      yield* seedSuiteDatabase(workspaceRoot);
      const members = yield* SuiteMemberService;
      yield* members.open(
        {
          ...memberInput("member-task", workspaceRoot, { text: "Inspect." }),
          taskPermission: {
            read: true,
            projectWrite: true,
            mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
            nativeTools: ["read_file"],
          },
        },
        actor,
      );
      const [slot] = yield* sql<{ task_permission_json: string | null }>`
        SELECT task_permission_json FROM suite_frontstage_slots
        WHERE actor = ${actor.actor} AND member_key = 'researcher'
      `;
      const [binding] = yield* sql<{ task_permission_json: string | null }>`
        SELECT task_permission_json FROM thread_expert_bindings
        WHERE t3_thread_id IN (SELECT thread_id FROM suite_frontstage_slots WHERE actor = ${actor.actor})
      `;
      const expected = JSON.stringify({
        chat: true,
        read: true,
        scratchWrite: false,
        projectWrite: true,
        mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
        nativeTools: ["read_file"],
      });
      assert.equal(slot?.task_permission_json, expected);
      assert.equal(binding?.task_permission_json, expected);
      const mismatch = yield* Effect.flip(
        members.open(
          {
            ...memberInput("member-task-changed", workspaceRoot, { text: "Inspect." }),
            taskPermission: { read: true },
          },
          actor,
        ),
      );
      assert.equal(mismatch.code, "revision_conflict");
      const workflowMismatch = yield* Effect.flip(
        members.open(
          {
            ...memberInput("member-workflow-changed", workspaceRoot, { text: "Inspect." }),
            taskPermission: {
              read: true,
              projectWrite: true,
              mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
              nativeTools: ["read_file"],
            },
            workflowId: "review",
          },
          actor,
        ),
      );
      assert.equal(workflowMismatch.code, "revision_conflict");
      assert.include(workflowMismatch.message, "different active workflow");
      assert.lengthOf(stack.commands, 1);
    }).pipe(Effect.provide(stack.layer));
  }),
);

it.effect("rejects explicit task permissions on a legacy Context", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-legacy-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    );
    const stack = makeStack({ workspaceRoot, contextOverrides: { taskPermission: null } });
    yield* Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      yield* seedSuiteDatabase(workspaceRoot);
      yield* sql`
        UPDATE suite_contexts SET task_permission_json = NULL
        WHERE suite_context_id = ${suiteContextId}
      `;
      const members = yield* SuiteMemberService;
      const refused = yield* Effect.flip(
        members.open(
          {
            ...memberInput("member-legacy-task", workspaceRoot, { text: "Inspect." }),
            taskPermission: { read: true },
          },
          actor,
        ),
      );
      assert.equal(refused.code, "revision_conflict");
      assert.lengthOf(stack.commands, 0);
    }).pipe(Effect.provide(stack.layer));
  }),
);

it.effect("explains writes denied by an explicit read-only Suite policy", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-read-only-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    );
    const stack = makeStack({ workspaceRoot });
    yield* Effect.gen(function* () {
      yield* seedSuiteDatabase(workspaceRoot);
      const members = yield* SuiteMemberService;
      const refused = yield* Effect.flip(
        members.open(
          {
            ...memberInput("member-read-only-policy", workspaceRoot, { text: "Inspect." }),
            taskPermission: { read: true, projectWrite: true },
          },
          { ...actor, canWriteProjectFiles: true },
        ),
      );
      assert.equal(refused.code, "forbidden");
      assert.include(refused.message, "projectWrite");
      assert.lengthOf(stack.commands, 0);
    }).pipe(Effect.provide(stack.layer));
  }),
);

it.effect("does not allocate Scratch directories for a read-only member task", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"));
    const workspaceRoot = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(NodePath.join("/tmp", "linx-suite-member-scratch-"))),
      (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
    );
    const stack = makeStack({
      workspaceRoot,
      contextOverrides: {
        scope: { kind: "scratch" },
        taskPermission: { ...NO_WRITE_TASK_PERMISSION, read: true },
      },
    });
    yield* Effect.gen(function* () {
      yield* seedSuiteDatabase(workspaceRoot);
      const sql = yield* LinxSqlClient;
      yield* sql`
        UPDATE suite_contexts SET scope_json = '{"kind":"scratch"}', workspace_root = NULL
        WHERE suite_context_id = ${suiteContextId}
      `;
      const members = yield* SuiteMemberService;
      yield* members.open(
        {
          suiteContextId,
          memberKey: "researcher",
          sessionProtocol: 1,
          clientRequestId: "member-scratch-read",
          taskPermission: { read: true },
        },
        actor,
      );
      assert.lengthOf(stack.scratchPreparations, 0);
    }).pipe(Effect.provide(stack.layer));
  }),
);
