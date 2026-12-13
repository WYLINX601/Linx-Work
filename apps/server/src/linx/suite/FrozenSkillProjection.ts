import type { LinxSkillRef, LinxSkillAssembly } from "@t3tools/contracts";
import { mergeSkillClosure } from "../skill/SkillClosureLimits.ts";

export const frozenRefKey = (ref: LinxSkillRef) =>
  JSON.stringify([ref.packageId, ref.revision, ref.contentHash]);
type Assembly = Pick<LinxSkillAssembly, "assemblyHash" | "nodes" | "edges">;

/** No ambient registry or cross-thread cache. The ordered pair identifies this read-only view. */
export function projectFrozenSkills(
  expert: Assembly,
  workflow: Assembly | null,
  names: ReadonlyMap<string, string>,
) {
  const key = [expert.assemblyHash, workflow?.assemblyHash ?? null] as const;
  const nodes = new Map(
    [...expert.nodes, ...(workflow?.nodes ?? [])].map((ref) => [frozenRefKey(ref), ref]),
  );
  const edges = [...expert.edges, ...(workflow?.edges ?? [])].map(([parent, child]) => ({
    parentKey: frozenRefKey(parent),
    childKey: frozenRefKey(child),
  }));
  const invalid = { ok: false, reason: "limit" } as const;
  const entries = [];
  for (const id of nodes.keys()) {
    const name = names.get(id);
    if (name === undefined) return invalid;
    entries.push({ key: id, name });
  }
  const merged = mergeSkillClosure(entries, edges);
  if (!merged.ok) return merged;
  // Topological layers count the longest path, including shared subtrees and cycles.
  const children = new Map<string, string[]>();
  const degree = new Map<string, number>(Array.from(nodes.keys(), (id) => [id, 0]));
  for (const { parentKey, childKey } of edges) {
    if (!nodes.has(parentKey) || !nodes.has(childKey)) return invalid;
    const list = children.get(parentKey) ?? [];
    list.push(childKey);
    children.set(parentKey, list);
    degree.set(childKey, degree.get(childKey)! + 1);
  }
  let layer = [...nodes.keys()].filter((id) => degree.get(id) === 0);
  let visited = 0;
  for (let depth = 0; layer.length; depth++) {
    if (depth > 8) return invalid;
    visited += layer.length;
    const next: string[] = [];
    for (const id of layer)
      for (const child of children.get(id) ?? []) {
        const count = degree.get(child)! - 1;
        degree.set(child, count);
        if (!count) next.push(child);
      }
    layer = next;
  }
  if (visited !== nodes.size) return invalid;
  return { ok: true, key, nodes: [...nodes.values()] } as const;
}
