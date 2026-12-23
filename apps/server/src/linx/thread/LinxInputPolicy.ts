// oxlint-disable-next-line effecttsgo/node-builtin-import -- POSIX path checks use node:path.
import * as NodePath from "node:path";

import {
  getProviderAttachmentLimitError,
  type ComposerContextRecord,
  EnvironmentId,
  LinxSuiteContextScope,
  type LinxFailure,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { ExpertSnapshotService } from "../expert/ExpertSnapshotService.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SkillPackageService } from "../skill/SkillPackageService.ts";
import { suiteThreadRole } from "../suite/SuiteExecutionPolicy.ts";
import { SuiteV2ExecutionPolicy } from "../suite/SuiteV2ExecutionPolicy.ts";
import { suiteV2ThreadRole } from "../suite/SuiteThreadRole.ts";
import { type LinxInputMessage } from "./LinxInputDigest.ts";
import { isStandaloneExpertThread } from "./StandaloneExpertPolicy.ts";
import { ThreadBindingRepository } from "./ThreadBindingRepository.ts";
import {
  isMalformedStoredTaskPermission,
  taskPermissionAllowsRead,
  type StoredTaskPermission,
} from "../suite/SuiteTaskPermission.ts";

export { serializeLinxInitialMessage, type LinxInputMessage } from "./LinxInputDigest.ts";

export interface LinxInputActor {
  readonly environmentId: string;
  readonly actor: string;
  readonly canReadProjectFiles?: boolean;
  readonly canWriteProjectFiles?: boolean;
}

export interface LinxInputScope {
  readonly kind: "project" | "scratch";
}

export interface LinxInputPolicyInput {
  readonly threadId: string;
  readonly projectId: ProjectId;
  readonly scope?: LinxInputScope | undefined;
  readonly snapshotId?: string | undefined;
  readonly suiteContextId?: string | undefined;
  readonly memberKey?: string | undefined;
  readonly actor: LinxInputActor | undefined;
  readonly taskPermission?: StoredTaskPermission;
  readonly message: LinxInputMessage;
}

const forbidden = (message: string): LinxFailure => ({
  code: "forbidden",
  message,
});

const assertTaskPermissionStoredValid = (raw: string | null | undefined): LinxFailure | undefined =>
  isMalformedStoredTaskPermission(raw)
    ? forbidden("The task permission record is invalid. Start a new task.")
    : undefined;

const invalid = (message: string): LinxFailure => ({
  code: "invalid_request",
  message,
});

const unavailableContext = () =>
  forbidden("The selected context is not available for this message.");

const legacyExpertThreadPrefix = "linx:launch:";
const isLegacyExpertThread = (id: ThreadId) => id.startsWith(legacyExpertThreadPrefix);
const isLegacySuiteThread = (id: ThreadId) => suiteThreadRole(id) !== undefined;
const isSuiteInputThread = (id: ThreadId) =>
  suiteV2ThreadRole(id) !== undefined || isLegacySuiteThread(id);

export const linxThreadNeedsInputValidation = (threadId: string): boolean => {
  const id = ThreadId.make(threadId);
  return (
    suiteV2ThreadRole(id) !== undefined ||
    isStandaloneExpertThread(id) ||
    isLegacyExpertThread(id) ||
    isLegacySuiteThread(id)
  );
};

const decodeSuiteScope = Schema.decodeUnknownOption(Schema.fromJsonString(LinxSuiteContextScope));

const isContextKind = <K extends ComposerContextRecord["kind"]>(
  record: ComposerContextRecord,
  kind: K,
): record is Extract<ComposerContextRecord, { readonly kind: K }> => record.kind === kind;

const validatePathLexically = (relativePath: string): string | null => {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    NodePath.isAbsolute(relativePath) ||
    relativePath.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/u.test(relativePath)
  ) {
    return null;
  }
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..")) return null;
  const cleaned = NodePath.posix.normalize(normalized);
  if (cleaned === "." || cleaned === ".." || cleaned.startsWith("../") || cleaned.startsWith("/")) {
    return null;
  }
  return cleaned;
};

const pathInside = (root: string, candidate: string): boolean => {
  const relative = NodePath.relative(root, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

const validateWorkspacePath = Effect.fn("LinxInputPolicy.validateWorkspacePath")(function* (input: {
  readonly relativePath: string;
  readonly workspaceRoot: string;
}) {
  const cleaned = validatePathLexically(input.relativePath);
  if (cleaned === null) {
    return yield* Effect.fail(
      invalid("A file context must be a relative path inside the project workspace."),
    );
  }
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  if (Option.isNone(fileSystemOption)) {
    return yield* Effect.fail(unavailableContext());
  }
  const fileSystem = fileSystemOption.value;
  const realRoot = yield* fileSystem
    .realPath(input.workspaceRoot)
    .pipe(Effect.orElseSucceed(() => null));
  if (realRoot === null) return yield* Effect.fail(unavailableContext());
  const lexical = NodePath.resolve(input.workspaceRoot, cleaned);
  if (!pathInside(input.workspaceRoot, lexical)) {
    return yield* Effect.fail(
      invalid("A file context must be a relative path inside the project workspace."),
    );
  }
  const real = yield* fileSystem.realPath(lexical).pipe(Effect.orElseSucceed(() => null));
  if (real !== null) {
    if (!pathInside(realRoot, real)) return yield* Effect.fail(unavailableContext());
    return;
  }
  // The target may not exist yet. Check the nearest existing ancestor so a symlinked
  // parent cannot redirect a relative mention outside the workspace.
  const danglingLink = yield* fileSystem.readLink(lexical).pipe(Effect.orElseSucceed(() => null));
  if (danglingLink !== null) return yield* Effect.fail(unavailableContext());
  let ancestor = NodePath.dirname(lexical);
  while (ancestor !== input.workspaceRoot && pathInside(input.workspaceRoot, ancestor)) {
    const realAncestor = yield* fileSystem
      .realPath(ancestor)
      .pipe(Effect.orElseSucceed(() => null));
    if (realAncestor !== null) {
      if (!pathInside(realRoot, realAncestor)) return yield* Effect.fail(unavailableContext());
      return;
    }
    ancestor = NodePath.dirname(ancestor);
  }
});

const threadSeatFor = Effect.fn("LinxInputPolicy.threadSeatFor")(function* (threadId: string) {
  const sql = yield* Effect.serviceOption(LinxSqlClient);
  if (Option.isNone(sql)) return null;
  const rows = yield* sql.value<{
    suite_context_id: string;
    member_key: string;
    actor: string;
    environment_id: string;
    instance_id: string | null;
  }>`
    SELECT suite_context_id, member_key, actor, environment_id, instance_id
    FROM suite_frontstage_slots WHERE thread_id = ${threadId}
    UNION ALL
    SELECT suite_context_id, member_key, actor, environment_id,
      json_extract(model_json, '$.instanceId') AS instance_id
    FROM suite_isolated_replays WHERE thread_id = ${threadId}
    UNION ALL
    SELECT suite_context_id, member_key, actor, environment_id, instance_id
    FROM suite_v2_delegations WHERE child_thread_id = ${threadId}
  `.pipe(Effect.orElseSucceed(() => []));
  return rows[0] ?? null;
});

const linkedEnvironment = Effect.fn("LinxInputPolicy.linkedEnvironment")(function* (
  environmentId: string,
) {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  if (Option.isNone(links)) return false;
  if (links.value.disabled !== undefined) return false;
  const found = yield* links.value
    .get(EnvironmentId.make(environmentId))
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(found)) return false;
  const now = yield* DateTime.now;
  return DateTime.isGreaterThan(found.value.expiresAt, now);
});

const validateThreadReference = Effect.fn("LinxInputPolicy.validateThreadReference")(function* (
  input: LinxInputPolicyInput,
  reference: { readonly environmentId: string; readonly threadId: string },
) {
  if (reference.environmentId !== input.actor?.environmentId) {
    // Linked environments keep the same @thread visibility as ordinary Threads,
    // but a Suite thread always belongs to the current environment's seat.
    if (
      !(yield* linkedEnvironment(reference.environmentId)) ||
      isSuiteInputThread(ThreadId.make(reference.threadId))
    ) {
      return yield* Effect.fail(unavailableContext());
    }
    return;
  }
  if (reference.threadId === input.threadId) return;
  const projections = yield* Effect.serviceOption(ProjectionStoreV2);
  if (Option.isNone(projections)) return yield* Effect.fail(unavailableContext());
  const shell = yield* projections.value
    .getThreadShell(ThreadId.make(reference.threadId))
    .pipe(Effect.orElseSucceed(() => null));
  if (shell === null || shell.deletedAt !== null) {
    return yield* Effect.fail(unavailableContext());
  }
  const role = suiteV2ThreadRole(ThreadId.make(reference.threadId));
  if (role !== undefined) {
    if (input.suiteContextId === undefined || input.memberKey === undefined) {
      return yield* Effect.fail(unavailableContext());
    }
    const seat = yield* threadSeatFor(reference.threadId);
    if (
      seat === null ||
      seat.suite_context_id !== input.suiteContextId ||
      seat.member_key !== input.memberKey ||
      seat.actor !== input.actor?.actor ||
      seat.environment_id !== input.actor?.environmentId
    ) {
      return yield* Effect.fail(unavailableContext());
    }
    return;
  }
  if (input.scope?.kind === "scratch") return yield* Effect.fail(unavailableContext());
  if (shell.projectId !== input.projectId) {
    return yield* Effect.fail(unavailableContext());
  }
});

const frozenSkillNames = Effect.fn("LinxInputPolicy.frozenSkillNames")(function* (
  snapshotId: string | undefined,
) {
  const names = new Set<string>();
  if (snapshotId === undefined) return names;
  const snapshots = yield* Effect.serviceOption(ExpertSnapshotService);
  const skills = yield* Effect.serviceOption(SkillPackageService);
  if (Option.isNone(snapshots) || Option.isNone(skills)) return names;
  const snapshot = yield* snapshots.value
    .getById(snapshotId)
    .pipe(Effect.orElseSucceed(() => null));
  if (snapshot === null) return names;
  const refs =
    snapshot.assemblyHash === undefined
      ? snapshot.skillSelection
      : yield* skills.value.frozenNodes(snapshot.assemblyHash).pipe(Effect.orElseSucceed(() => []));
  for (const ref of refs) {
    const entry = yield* skills.value.getByRef(ref).pipe(Effect.orElseSucceed(() => null));
    if (entry !== null) names.add(entry.name);
  }
  return names;
});

/**
 * Expert/Suite-only input ACL. Normal Thread dispatch is unchanged; this narrows
 * Composer Context to the current environment, project, scope, frozen Skill and
 * Suite seat before the message can reach a provider.
 */
export const validateLinxInput = Effect.fn("LinxInputPolicy.validateLinxInput")(function* (
  input: LinxInputPolicyInput,
) {
  const attachments = input.message.attachments ?? [];
  const context = input.message.context;
  if (input.taskPermission != null && !input.taskPermission.chat) {
    return yield* Effect.fail(forbidden("This task does not allow chat messages."));
  }
  if (
    input.message.text.trim().length === 0 &&
    attachments.length === 0 &&
    (context === undefined || context.records.length === 0)
  ) {
    return yield* Effect.fail(invalid("A message needs text, attachments or context."));
  }
  const limitError = getProviderAttachmentLimitError(attachments);
  if (limitError !== undefined) return yield* Effect.fail(invalid(limitError));

  const ids = new Set<string>();
  const attachmentsById = new Map<string, (typeof attachments)[number]>();
  const targetSegment = toSafeThreadAttachmentSegment(input.threadId);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  for (const attachment of attachments) {
    if (ids.has(attachment.id)) {
      return yield* Effect.fail(invalid("Duplicate attachment ids are not allowed."));
    }
    ids.add(attachment.id);
    attachmentsById.set(attachment.id, attachment);
    const segment = parseThreadSegmentFromAttachmentId(attachment.id);
    if (segment === null) {
      return yield* Effect.fail(invalid("An attachment is not valid for this message."));
    }
    const pending = segment === PENDING_ATTACHMENT_THREAD_SEGMENT;
    if (!pending && (targetSegment === null || segment !== targetSegment)) {
      return yield* Effect.fail(invalid("An attachment is not valid for this message."));
    }
    if (Option.isNone(config) || Option.isNone(fileSystem)) {
      if (!pending) return yield* Effect.fail(unavailableContext());
      continue;
    }
    const path = resolveAttachmentPath({
      attachmentsDir: config.value.attachmentsDir,
      attachment,
    });
    if (path === null)
      return yield* Effect.fail(invalid("An attachment is not valid for this message."));
    const info = yield* fileSystem.value.stat(path).pipe(Effect.orElseSucceed(() => null));
    if (info === null || Number(info.size) !== attachment.sizeBytes) {
      return yield* Effect.fail(invalid("An attachment is not valid for this message."));
    }
  }

  if (context === undefined) return;
  if (input.actor === undefined) {
    return yield* Effect.fail(forbidden("Authenticated access is required for this context."));
  }
  const actor = input.actor;
  const scope = input.scope ?? { kind: "project" as const };
  const projects = yield* Effect.serviceOption(ProjectStoreV2);
  let workspaceRoot: string | null = null;
  if (scope.kind !== "scratch" && Option.isSome(projects)) {
    const project = yield* projects.value
      .get(input.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(project) && project.value.deletedAt === null) {
      workspaceRoot = project.value.workspaceRoot;
    }
  }
  const skillNames = context.records.some((record) => record.kind === "skill")
    ? yield* frozenSkillNames(input.snapshotId)
    : new Set<string>();
  const canReadFiles =
    actor.canReadProjectFiles === true && taskPermissionAllowsRead(input.taskPermission);

  for (const record of context.records) {
    if (isContextKind(record, "image") || isContextKind(record, "file")) {
      const attachment = attachmentsById.get(record.attachmentId);
      if (attachment === undefined) {
        return yield* Effect.fail(
          invalid("A context attachment must be attached to this message."),
        );
      }
      if (
        record.kind !== attachment.type ||
        record.name !== attachment.name ||
        record.mimeType !== attachment.mimeType ||
        record.sizeBytes !== attachment.sizeBytes
      ) {
        return yield* Effect.fail(invalid("A context attachment must match the attached file."));
      }
      if (isContextKind(record, "image") && record.documentSource !== undefined) {
        if (!canReadFiles || scope.kind === "scratch" || workspaceRoot === null) {
          return yield* Effect.fail(unavailableContext());
        }
        yield* validateWorkspacePath({
          relativePath: record.documentSource.relativePath,
          workspaceRoot,
        });
      }
      continue;
    }
    if (isContextKind(record, "mention")) {
      if (!canReadFiles || scope.kind === "scratch" || workspaceRoot === null) {
        return yield* Effect.fail(unavailableContext());
      }
      yield* validateWorkspacePath({ relativePath: record.path, workspaceRoot });
      continue;
    }
    if (isContextKind(record, "document-selection") || isContextKind(record, "review-comment")) {
      if (!canReadFiles || scope.kind === "scratch" || workspaceRoot === null) {
        return yield* Effect.fail(unavailableContext());
      }
      yield* validateWorkspacePath({ relativePath: record.filePath, workspaceRoot });
      continue;
    }
    if (isContextKind(record, "thread")) {
      yield* validateThreadReference(input, record);
      continue;
    }
    if (isContextKind(record, "environment")) {
      if (
        record.environmentId !== actor.environmentId &&
        !(yield* linkedEnvironment(record.environmentId))
      ) {
        return yield* Effect.fail(unavailableContext());
      }
      continue;
    }
    if (isContextKind(record, "skill")) {
      if (!skillNames.has(record.name)) {
        return yield* Effect.fail(unavailableContext());
      }
      continue;
    }
    if (isContextKind(record, "response")) {
      yield* validateThreadReference(input, record.citation);
      for (const subagent of record.subagents ?? []) {
        if (subagent.environmentId !== undefined) {
          yield* validateThreadReference(input, {
            environmentId: subagent.environmentId,
            threadId: subagent.threadId,
          });
        } else {
          yield* validateThreadReference(input, {
            environmentId: actor.environmentId,
            threadId: subagent.threadId,
          });
        }
      }
      continue;
    }
  }
});

/** Validates a later message for an Expert or Suite thread before attachment claims are made. */
export const validateLinxThreadMessage = Effect.fn("LinxInputPolicy.validateLinxThreadMessage")(
  function* (input: {
    readonly threadId: string;
    readonly message: LinxInputMessage;
    readonly actor: LinxInputActor | undefined;
  }) {
    const id = ThreadId.make(input.threadId);
    const role = suiteV2ThreadRole(id);
    const suiteThread = role !== undefined || isLegacySuiteThread(id);
    if (!suiteThread && !isStandaloneExpertThread(id) && !isLegacyExpertThread(id)) return;
    const bindings = yield* Effect.serviceOption(ThreadBindingRepository);
    if (Option.isNone(bindings)) return yield* Effect.fail(unavailableContext());
    const binding = yield* bindings.value
      .getBinding(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (binding === null) return yield* Effect.fail(unavailableContext());
    const storedPermissionError = assertTaskPermissionStoredValid(binding.taskPermissionJson);
    if (storedPermissionError !== undefined) return yield* Effect.fail(storedPermissionError);
    let taskPermission: StoredTaskPermission = binding.taskPermission;
    let suiteContextId: string | undefined;
    let memberKey: string | undefined;
    if (role !== undefined) {
      const seat = yield* threadSeatFor(input.threadId);
      if (seat === null) return yield* Effect.fail(unavailableContext());
      suiteContextId = seat.suite_context_id;
      memberKey = seat.member_key;
      if (seat.instance_id !== null) {
        const policy = yield* Effect.serviceOption(SuiteV2ExecutionPolicy);
        if (Option.isNone(policy)) return yield* Effect.fail(unavailableContext());
        const effective = yield* policy.value
          .effectiveTaskPermission(id, ProviderInstanceId.make(seat.instance_id))
          .pipe(Effect.result);
        if (effective._tag === "Failure") return yield* Effect.fail(unavailableContext());
        taskPermission = effective.success.taskPermission;
      }
    }
    if (taskPermission != null && !taskPermission.chat) {
      return yield* Effect.fail(forbidden("This task does not allow chat messages."));
    }
    if (
      input.message.context === undefined &&
      (input.message.attachments === undefined || input.message.attachments.length === 0)
    )
      return;
    let scope: LinxInputScope = { kind: "project" };
    if (role !== undefined) {
      const sql = yield* Effect.serviceOption(LinxSqlClient);
      if (Option.isSome(sql)) {
        const [row] = yield* sql.value<{ scope_json: string }>`
          SELECT scope_json FROM suite_contexts WHERE suite_context_id = ${suiteContextId}
        `.pipe(Effect.orElseSucceed(() => []));
        if (row !== undefined) {
          const decoded = decodeSuiteScope(row.scope_json);
          if (Option.isNone(decoded)) return yield* Effect.fail(unavailableContext());
          if (decoded.value.kind === "scratch") scope = { kind: "scratch" };
        }
      }
    }
    yield* validateLinxInput({
      threadId: input.threadId,
      projectId: ProjectId.make(binding.projectId),
      scope,
      snapshotId: binding.snapshotId,
      suiteContextId,
      memberKey,
      actor: input.actor,
      taskPermission,
      message: input.message,
    });
  },
);
