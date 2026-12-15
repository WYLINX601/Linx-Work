export type SkillRef = { packageId: string; revision: number; contentHash: string };
export type Origin = {
  importOnly?: boolean;
  agentId?: string;
  sourceAgent?: string;
  sourceLocator?: string;
  path?: string;
  scope?: string;
};
export type Candidate = Origin & {
  logicalNameKey?: string;
  conflict?: boolean;
  dirDigest?: string;
  status?: string;
  name?: string;
  serverKey?: string;
  transportKind?: string;
  sources?: Origin[];
  existingRef?: SkillRef;
  digest?: string;
  description?: string;
  version?: string;
  error?: string;
  skillMdBody?: string;
  protectedKeys?: string[];
};
export type Cell = {
  agentId: string;
  status: string;
  enabled: boolean;
  compatible?: boolean;
  incompatibilityReason?: string;
  projectionMode?: string;
  serverKey?: string;
  targetPath?: string;
};
export type Row = {
  authKind?: string;
  logicalNameKey?: string;
  activePackageId?: string;
  activeRevision?: number;
  connectionId?: string;
  name: string;
  description?: string;
  category?: string | null;
  groupId?: string;
  sourceKind?: string;
  materializedPath?: string;
  remoteSourceId?: string;
  sourceLocator?: string;
  endpoint?: string;
  transportKind?: string;
  discoveryStatus?: string;
  toolCount?: number;
  currentRevision?: number;
  disabled?: boolean;
  boundExperts?: {
    name: string;
    expertId: string;
    icon?: import("@t3tools/contracts").LinxIdentityIcon | null;
  }[];
  availableUpstreamSha?: string;
  availableUpstreamSummary?: unknown;
  cells: Cell[];
};
export type Group = { groupId: string; displayName: string; colorToken: string };
type PathChoice = { path: string; itemCount: number; exists: boolean; isRecommended: boolean };
export type Target = {
  skillCandidates?: PathChoice[];
  mcpCandidates?: PathChoice[];
  agentId: string;
  skillDir?: string;
  mcpConfigPath?: string;
  preferredProjectionMode?: string;
  exists?: boolean;
};
export type Matrix = {
  defaultProjectionMode?: string;
  rows: Row[];
  groups?: Group[];
  targets?: Target[];
};
export type Result = {
  discoveryStatus?: string;
  discoveryError?: string;
  status?: string;
  error?: string;
  message?: string;
  ref?: SkillRef;
  connectionId?: string;
  revision?: number;
  currentRevision?: number;
  syncResults?: Result[];
  results?: Result[];
};
export function idOf(row: Row) {
  return row.logicalNameKey ?? row.connectionId ?? "";
}
export function blocked(row: Row, cell: Cell) {
  return !cell.enabled && (cell.compatible === false || row.disabled === true);
}
export function origins(item: Candidate) {
  return item.sources?.length ? item.sources : [item];
}
// Discovery already combines byte-identical copies. Each remaining variant
// represents one distinct directory that can supply this logical skill.
export function groupSkills(items: Candidate[]) {
  const groups = new Map<string | Candidate, [Candidate, ...Candidate[]]>();
  for (const item of items) {
    const key = item.logicalNameKey || item.name?.trim().normalize("NFC").toLowerCase() || item;
    const variants = groups.get(key);
    if (variants) variants.push(item);
    else groups.set(key, [item]);
  }
  return Array.from(groups.values());
}

// StudioSyncInput requires JSON even for nested optional fields. Only omit
// absent object properties, leaving invalid array elements for the schema.
export function studioInput(input: Record<string, unknown>): Record<string, unknown> {
  function clean(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      return studioInput(value as Record<string, unknown>);
    }
    return value;
  }
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, clean(value)]),
  );
}

export function mergeRefs(current: readonly SkillRef[], incoming: SkillRef[]) {
  const refs = new Map(current.map((ref) => [ref.packageId, ref]));
  for (const ref of incoming) refs.set(ref.packageId, ref);
  return Array.from(refs.values());
}
export function mcpCandidate({ sourceAgent, sourceLocator, serverKey, protectedKeys }: Candidate) {
  return { sourceAgent, sourceLocator, serverKey, protectedKeys };
}
export const palette = {
  blue: "#3b82f6",
  emerald: "#10b981",
  violet: "#8b5cf6",
  amber: "#f59e0b",
  rose: "#f43f5e",
  teal: "#14b8a6",
  gray: "#80858e",
};

export function canGrant(connection: { disabled: boolean; discoveryStatus?: string }) {
  return (
    !connection.disabled &&
    (connection.discoveryStatus === undefined || connection.discoveryStatus === "verified")
  );
}
export function verificationError(result: Result, fallback: string) {
  return result.discoveryStatus === "failed" ? result.discoveryError || fallback : undefined;
}

// A batch may succeed for some assets while others need separate decisions.
export function pendingToggles(
  skill: boolean,
  keys: string[],
  agentId: string,
  enabled: boolean,
  results: Result[],
) {
  return results.flatMap((result, index) => {
    const key = keys[index];
    return key && (result.status === "conflict" || result.status === "path_confirmation_required")
      ? [{ result, input: { [skill ? "logicalNameKey" : "connectionId"]: key, agentId, enabled } }]
      : [];
  });
}
