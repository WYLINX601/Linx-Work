const MAX_NODES = 512;
const MAX_EDGES = 4096;

export interface SkillClosureEntry {
  readonly key: string;
  readonly name: string;
}

export interface SkillClosureEdge {
  readonly parentKey: string;
  readonly childKey: string;
}

export type SkillClosureMergeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "conflict" | "limit" };

const logicalName = (name: string) => name.normalize("NFC").toLowerCase();

/**
 * Validates the union of two frozen Skill assemblies. Entries are deduplicated by exact
 * package ref, while logical names must still identify one ref across both closures.
 */
export const mergeSkillClosure = (
  entries: ReadonlyArray<SkillClosureEntry>,
  edges: ReadonlyArray<SkillClosureEdge> = [],
): SkillClosureMergeResult => {
  const packages = new Map<string, SkillClosureEntry>();
  for (const entry of entries) {
    if (!packages.has(entry.key)) packages.set(entry.key, entry);
  }
  if (packages.size > MAX_NODES) return { ok: false, reason: "limit" };
  if (new Set(edges.map((edge) => `${edge.parentKey}\0${edge.childKey}`)).size > MAX_EDGES) {
    return { ok: false, reason: "limit" };
  }
  const names = new Map<string, string>();
  for (const entry of packages.values()) {
    const name = logicalName(entry.name);
    const prior = names.get(name);
    if (prior !== undefined && prior !== entry.key) return { ok: false, reason: "conflict" };
    names.set(name, entry.key);
  }
  return { ok: true };
};
