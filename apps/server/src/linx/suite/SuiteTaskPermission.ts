import type {
  LinxResolvedTaskPermission,
  LinxSuiteV2Configuration,
  LinxTaskPermission,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type StoredTaskPermission = LinxResolvedTaskPermission | null | undefined;

export interface SuiteTaskPermissionFacts {
  readonly scope: "project" | "scratch";
  readonly canReadProjectFiles: boolean;
  readonly canWriteProjectFiles: boolean;
  readonly policy: LinxSuiteV2Configuration["policy"];
  readonly seat: {
    readonly sandbox?: LinxSuiteV2Configuration["policy"]["sandbox"];
  };
  readonly expert: {
    readonly nativeTools: ReadonlyArray<string>;
    readonly mcpGrants: ReadonlyArray<{
      readonly connectionId: string;
      readonly tools: ReadonlyArray<string>;
    }>;
  };
}

export const expertPermissionCeiling = (
  snapshot:
    | {
        readonly schemaVersion?: number;
        readonly configuration?: {
          readonly nativeTools?: ReadonlyArray<string>;
          readonly mcpGrants?: ReadonlyArray<{
            readonly connectionId: string;
            readonly tools: ReadonlyArray<string>;
          }>;
        };
      }
    | null
    | undefined,
): SuiteTaskPermissionFacts["expert"] => ({
  nativeTools:
    snapshot?.schemaVersion === 2 ? [...(snapshot.configuration?.nativeTools ?? [])] : [],
  mcpGrants:
    snapshot?.schemaVersion === 2
      ? (snapshot.configuration?.mcpGrants ?? []).map((grant) => ({
          connectionId: grant.connectionId,
          tools: [...grant.tools],
        }))
      : [],
});

export const NO_WRITE_TASK_PERMISSION: LinxResolvedTaskPermission = {
  chat: true,
  read: false,
  scratchWrite: false,
  projectWrite: false,
  mcpTools: [],
  nativeTools: [],
};

const emptyPermission: LinxResolvedTaskPermission = {
  chat: false,
  read: false,
  scratchWrite: false,
  projectWrite: false,
  mcpTools: [],
  nativeTools: [],
};

const seatExplicitlyReadOnly = (seat: {
  readonly sandbox?: LinxSuiteV2Configuration["policy"]["sandbox"];
}) => seat.sandbox === "read-only";

const intersectMcp = (
  requested: ReadonlyArray<{
    readonly connectionId: string;
    readonly tools: ReadonlyArray<string>;
  }>,
  expert: SuiteTaskPermissionFacts["expert"]["mcpGrants"],
) =>
  requested.flatMap((grant) => {
    const ceiling = expert.find((entry) => entry.connectionId === grant.connectionId);
    if (ceiling === undefined) return [];
    const tools = grant.tools.filter((tool) => ceiling.tools.includes(tool));
    return tools.length === 0 ? [] : [{ connectionId: grant.connectionId, tools }];
  });

const intersectNative = (requested: ReadonlyArray<string>, expert: ReadonlyArray<string>) =>
  requested.filter((tool) => expert.includes(tool));

const intersectResolvedMcp = (
  parent: LinxResolvedTaskPermission["mcpTools"],
  child: LinxResolvedTaskPermission["mcpTools"],
) =>
  parent.flatMap((grant) => {
    const candidate = child.find((entry) => entry.connectionId === grant.connectionId);
    if (candidate === undefined) return [];
    const tools = candidate.tools.filter((tool) => grant.tools.includes(tool));
    return tools.length === 0 ? [] : [{ connectionId: grant.connectionId, tools }];
  });

export const intersectResolvedTaskPermissions = (
  left: LinxResolvedTaskPermission,
  right: LinxResolvedTaskPermission,
): LinxResolvedTaskPermission => {
  const result: LinxResolvedTaskPermission = {
    chat: left.chat && right.chat,
    read: left.read && right.read,
    scratchWrite: left.scratchWrite && right.scratchWrite,
    projectWrite: left.projectWrite && right.projectWrite,
    mcpTools: intersectResolvedMcp(left.mcpTools, right.mcpTools),
    nativeTools: left.nativeTools.filter((tool) => right.nativeTools.includes(tool)),
  };
  if (left.delegate !== undefined || right.delegate !== undefined)
    (result as { delegate?: boolean }).delegate = left.delegate === true && right.delegate === true;
  if (left.worktree !== undefined || right.worktree !== undefined)
    (result as { worktree?: boolean }).worktree = left.worktree === true && right.worktree === true;
  return result;
};

export const constrainTaskPermissionToExpert = (
  permission: LinxResolvedTaskPermission,
  expert: SuiteTaskPermissionFacts["expert"],
): LinxResolvedTaskPermission => ({
  ...permission,
  mcpTools: intersectMcp(permission.mcpTools, expert.mcpGrants),
  nativeTools: intersectNative(permission.nativeTools, expert.nativeTools),
});

/**
 * Applies the user-requested ceiling, user scopes and workspace kind.
 * Omitted requests default to conversation plus read access, with no writes or tools.
 */
export const resolveRequestedTaskPermission = (
  requested: LinxTaskPermission | undefined,
  facts: Pick<
    SuiteTaskPermissionFacts,
    "scope" | "canReadProjectFiles" | "canWriteProjectFiles" | "seat"
  >,
): LinxResolvedTaskPermission => {
  if (requested === undefined) {
    return {
      ...NO_WRITE_TASK_PERMISSION,
      read: facts.canReadProjectFiles,
    };
  }
  if (requested.chat === false) return emptyPermission;
  const seatReadOnly = seatExplicitlyReadOnly(facts.seat);
  const projectWrite =
    requested.projectWrite === true &&
    facts.scope === "project" &&
    facts.canWriteProjectFiles &&
    !seatReadOnly;
  const scratchWrite =
    requested.scratchWrite === true &&
    facts.scope === "scratch" &&
    facts.canWriteProjectFiles &&
    !seatReadOnly;
  const mcpTools =
    facts.scope === "scratch"
      ? []
      : (requested.mcpTools ?? []).map((grant) => ({
          connectionId: grant.connectionId,
          tools: [...grant.tools],
        }));
  return {
    chat: true,
    read: requested.read === true && facts.canReadProjectFiles,
    scratchWrite,
    projectWrite,
    mcpTools,
    nativeTools: [...(requested.nativeTools ?? [])],
    ...(requested.delegate === undefined ? {} : { delegate: requested.delegate === true }),
    ...(requested.worktree === undefined ? {} : { worktree: requested.worktree === true }),
  };
};

/**
 * Resolves the user-requested task ceiling against live user scopes, the frozen Expert,
 * Suite/seat narrowing fields and project scope. Host isolation and the actual workspace
 * are verified again at execution time; this result is never a substitute for that check.
 */
export const resolveSuiteTaskPermission = (
  requested: LinxTaskPermission | undefined,
  facts: SuiteTaskPermissionFacts,
): LinxResolvedTaskPermission => {
  const requestedCeiling = resolveRequestedTaskPermission(requested, facts);
  const suiteReadOnly = facts.policy.sandbox === "read-only";
  return {
    ...requestedCeiling,
    scratchWrite: requestedCeiling.scratchWrite && !suiteReadOnly,
    projectWrite: requestedCeiling.projectWrite && !suiteReadOnly,
    mcpTools: intersectMcp(requestedCeiling.mcpTools, facts.expert.mcpGrants),
    nativeTools: intersectNative(requestedCeiling.nativeTools, facts.expert.nativeTools),
  };
};

/** Narrows a delegated child permission by its parent task; no child can exceed its parent. */
export const narrowSuiteTaskPermission = (
  parent: LinxResolvedTaskPermission,
  requested: LinxTaskPermission | undefined,
  facts: SuiteTaskPermissionFacts,
): LinxResolvedTaskPermission => {
  const resolved = resolveSuiteTaskPermission(requested, facts);
  return intersectResolvedTaskPermissions(parent, resolved);
};

const decodePermission = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      chat: Schema.Boolean,
      read: Schema.Boolean,
      scratchWrite: Schema.Boolean,
      projectWrite: Schema.Boolean,
      delegate: Schema.optionalKey(Schema.Boolean),
      worktree: Schema.optionalKey(Schema.Boolean),
      mcpTools: Schema.Array(
        Schema.Struct({
          connectionId: Schema.String,
          tools: Schema.Array(Schema.String),
        }),
      ),
      nativeTools: Schema.Array(Schema.String),
    }),
  ),
);

export const encodeTaskPermission = (permission: LinxResolvedTaskPermission): string =>
  JSON.stringify(permission);

let storedPermissionCache: {
  readonly raw: string;
  readonly value: LinxResolvedTaskPermission;
} | null = null;

/** Null means a historical row that predates task-level permissions. */
export const decodeStoredTaskPermission = (
  value: string | null | undefined,
): LinxResolvedTaskPermission | null => {
  if (value == null) return null;
  if (storedPermissionCache?.raw === value) return storedPermissionCache.value;
  const decoded = decodePermission(value);
  if (decoded._tag === "None") return null;
  storedPermissionCache = { raw: value, value: decoded.value };
  return decoded.value;
};

export const isMalformedStoredTaskPermission = (value: string | null | undefined): boolean =>
  value != null && decodeStoredTaskPermission(value) === null;

export const taskPermissionAllowsNativeTool = (
  permission: LinxResolvedTaskPermission | null | undefined,
  tool: string,
) => permission === null || permission === undefined || permission.nativeTools.includes(tool);

export const taskPermissionAllowsMcpTool = (
  permission: LinxResolvedTaskPermission | null | undefined,
  connectionId: string,
  tool: string,
) =>
  permission === null ||
  permission === undefined ||
  permission.mcpTools.some(
    (grant) => grant.connectionId === connectionId && grant.tools.includes(tool),
  );

export const taskPermissionAllowsRead = (
  permission: LinxResolvedTaskPermission | null | undefined,
) => permission === null || permission === undefined || permission.read;

export const taskPermissionAllowsProjectWrite = (
  permission: LinxResolvedTaskPermission | null | undefined,
) => permission === null || permission === undefined || permission.projectWrite;

export const taskPermissionAllowsDelegation = (
  permission: LinxResolvedTaskPermission | null | undefined,
) => permission === null || permission === undefined || permission.delegate === true;

export const taskPermissionAllowsWorktreeManagement = (
  permission: LinxResolvedTaskPermission | null | undefined,
) => permission === null || permission === undefined || permission.worktree === true;

export const taskPermissionDenialReasons = (
  requested: LinxTaskPermission | undefined,
  resolved: LinxResolvedTaskPermission,
): ReadonlyArray<string> => {
  if (requested === undefined) return [];
  const reasons: Array<string> = [];
  if (requested.read === true && !resolved.read) reasons.push("read");
  if (requested.scratchWrite === true && !resolved.scratchWrite) reasons.push("scratchWrite");
  if (requested.projectWrite === true && !resolved.projectWrite) reasons.push("projectWrite");
  if (requested.delegate === true && resolved.delegate !== true) reasons.push("delegate");
  if (requested.worktree === true && resolved.worktree !== true) reasons.push("worktree");
  for (const grant of requested.mcpTools ?? []) {
    const resolvedGrant = resolved.mcpTools.find(
      (entry) => entry.connectionId === grant.connectionId,
    );
    for (const tool of grant.tools)
      if (!resolvedGrant?.tools.includes(tool)) reasons.push(`mcp:${grant.connectionId}/${tool}`);
  }
  for (const tool of requested.nativeTools ?? [])
    if (!resolved.nativeTools.includes(tool)) reasons.push(`native:${tool}`);
  return reasons;
};
