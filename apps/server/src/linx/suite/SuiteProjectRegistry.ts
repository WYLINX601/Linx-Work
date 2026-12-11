import {
  type ProjectId,
  type LinxSuiteProjectRegistry,
  type LinxSuiteWorkScope,
} from "@t3tools/contracts";

export const reservedSuiteReferenceKeys = new Set([
  "$project",
  "$index",
  "$scope-definition",
  "$scope-index",
]);

type Readers = LinxSuiteProjectRegistry["readers"];
type WorkFolder =
  | LinxSuiteProjectRegistry["initiatives"][number]
  | LinxSuiteProjectRegistry["tasks"][number];

const isBelow = (parent: string, child: string) => child.startsWith(parent + "/");
const allowsReader = (readers: Readers, actor: string) =>
  readers === null || readers.includes(actor);

const allowsScope = (readers: Readers, actor: string | undefined) =>
  actor === undefined || allowsReader(readers, actor);

export type SuiteWorkScope = { readonly parent?: WorkFolder; readonly folder?: WorkFolder };

type ReferenceLinks = NonNullable<LinxSuiteProjectRegistry["referenceLinks"]>;
export type SuiteOutboundReference = ReferenceLinks["outbound"][number];

export function outgoingSuiteReference(
  registry: LinxSuiteProjectRegistry | null,
  alias: string,
): SuiteOutboundReference | undefined {
  return registry?.referenceLinks?.outbound.find(
    (link) => link.alias.toLowerCase() === alias.toLowerCase(),
  );
}

export function incomingSuiteReferenceGrant(
  registry: LinxSuiteProjectRegistry,
  sourceProjectId: ProjectId,
  outgoing: SuiteOutboundReference,
  actor?: string,
) {
  const incoming = registry.referenceLinks?.inbound.find(
    (link) =>
      link.sourceProjectId === sourceProjectId &&
      link.alias === outgoing.alias &&
      link.targetPath === outgoing.targetPath,
  );
  if (
    incoming === undefined ||
    outgoingSuiteReference(registry, incoming.targetPath) !== undefined
  ) {
    return null;
  }
  const scope = resolveSuiteScope(registry, incoming.targetScope, actor);
  if (scope === null) return null;
  const grant = suiteReferenceGrant(registry, scope, incoming.targetPath);
  return grant === undefined ? null : { grant, scope: incoming.targetScope };
}

export function validSuiteProjectRegistry(registry: LinxSuiteProjectRegistry): boolean {
  const folders = [...registry.initiatives, ...registry.tasks];
  const roots = folders.map(({ root }) => root.toLowerCase());
  if (new Set(roots).size !== roots.length) return false;

  for (const initiative of registry.initiatives) {
    if (roots.some((root) => isBelow(root, initiative.root.toLowerCase()))) return false;
  }
  for (const task of registry.tasks) {
    const initiative = registry.initiatives.find((item) => item.initiativeId === task.initiativeId);
    if (
      (task.initiativeId !== undefined &&
        (initiative === undefined || !isBelow(initiative.root, task.root))) ||
      folders.some(
        (folder) =>
          folder !== initiative && isBelow(folder.root.toLowerCase(), task.root.toLowerCase()),
      )
    ) {
      return false;
    }
  }
  return [registry.projectEntry, registry.projectIndex].every((path) =>
    folders.every(
      ({ root }) =>
        root.toLowerCase() !== path.toLowerCase() &&
        !isBelow(root.toLowerCase(), path.toLowerCase()),
    ),
  );
}

export function resolveSuiteScope(
  registry: LinxSuiteProjectRegistry | null,
  scope: LinxSuiteWorkScope,
  actor: string | undefined,
): SuiteWorkScope | null {
  if (registry !== null && !allowsScope(registry.readers, actor)) return null;
  if (scope.kind === "project") return {};
  if (registry === null) return null;

  const initiative = registry.initiatives.find((item) => item.initiativeId === scope.initiativeId);
  if (scope.kind === "initiative") {
    return initiative !== undefined && allowsScope(initiative.readers, actor)
      ? { folder: initiative }
      : null;
  }

  const task = registry.tasks.find((item) => item.taskId === scope.taskId);
  if (
    task === undefined ||
    task.initiativeId !== scope.initiativeId ||
    !allowsScope(task.readers, actor) ||
    (task.initiativeId !== undefined &&
      (initiative === undefined || !allowsScope(initiative.readers, actor)))
  ) {
    return null;
  }
  return initiative === undefined ? { folder: task } : { parent: initiative, folder: task };
}

export function suiteReferenceGrant(
  registry: LinxSuiteProjectRegistry | null,
  scope: SuiteWorkScope,
  relativePath: string,
) {
  if (registry === null) {
    return relativePath === "PROJECT.md" || relativePath === "index.md"
      ? { readers: null, seats: null }
      : undefined;
  }
  const crossesScope = [...registry.initiatives, ...registry.tasks].some(
    (folder) =>
      folder !== scope.folder &&
      folder !== scope.parent &&
      (folder.root.toLowerCase() === relativePath.toLowerCase() ||
        isBelow(folder.root.toLowerCase(), relativePath.toLowerCase())),
  );
  return crossesScope
    ? undefined
    : registry.references.find((item) => item.relativePath === relativePath);
}

export function canReadSuiteReference(
  grant: NonNullable<ReturnType<typeof suiteReferenceGrant>>,
  actor: string,
  seat?: { readonly suiteId: string; readonly memberKey: string },
) {
  return (
    allowsReader(grant.readers, actor) &&
    (grant.seats === null ||
      (seat !== undefined &&
        grant.seats.some(
          (item) => item.suiteId === seat.suiteId && item.memberKey === seat.memberKey,
        )))
  );
}
