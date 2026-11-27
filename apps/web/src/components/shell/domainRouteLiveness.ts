import { parseProjectRouteKey, resolveActiveRailItem } from "./domainNavigation";

interface ThreadIdentity {
  readonly environmentId: string;
  readonly threadId: string;
}
interface RouteResources {
  readonly environmentsReady: boolean;
  readonly environmentIds: ReadonlySet<string>;
  readonly projectExists: (projectKey: string) => boolean;
  readonly threadExists: (ref: ThreadIdentity, projectKey: string | null) => boolean;
  readonly draft: (draftId: string) => {
    readonly projectKey: string;
    readonly promotedTo?: ThreadIdentity | null;
  } | null;
  readonly promotedDraft: (draftId: string) => ThreadIdentity | null;
  readonly isRegisteredPath: (pathname: string) => boolean;
}

export function resolveAliveDomainHref(href: string, resources: RouteResources): string | null {
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  const url = new URL(href, "https://navigation.invalid");
  const pathname = url.pathname;
  const projectKey = parseProjectRouteKey(pathname);
  if (projectKey !== null && !resources.projectExists(projectKey)) return null;
  let parts: string[];
  try {
    parts = pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  const draftId =
    projectKey !== null && parts[3] === "draft" && parts.length === 5
      ? parts[4]
      : parts[1] === "draft" && parts.length === 3
        ? parts[2]
        : undefined;
  if (draftId) {
    const draft = resources.draft(draftId);
    if (draft && projectKey !== null && draft.projectKey !== projectKey) return null;
    const promoted = draft?.promotedTo ?? resources.promotedDraft(draftId);
    if (promoted) {
      if (!resources.threadExists(promoted, projectKey)) return null;
      return `${projectKey === null ? "" : `/projects/${encodeURIComponent(projectKey)}/threads`}/${encodeURIComponent(promoted.environmentId)}/${encodeURIComponent(promoted.threadId)}${url.search}${url.hash}`;
    }
    return draft === null ? null : href;
  }
  const active = resolveActiveRailItem(pathname, new Set());
  if (active.kind === "none" || !resources.isRegisteredPath(pathname)) return null;
  const thread =
    projectKey !== null && parts[3] === "threads" && parts.length === 6
      ? { environmentId: parts[4]!, threadId: parts[5]! }
      : active.kind === "domain" &&
          active.domain === "home" &&
          parts.length === 3 &&
          parts[1] !== "linked"
        ? { environmentId: parts[1]!, threadId: parts[2]! }
        : null;
  if (thread && !resources.threadExists(thread, projectKey)) return null;
  if (active.kind === "domain" && active.domain === "studio" && resources.environmentsReady) {
    const environment = url.searchParams.get("environment");
    if (environment !== null && !resources.environmentIds.has(environment)) {
      url.searchParams.delete("environment");
      return url.pathname + url.search + url.hash;
    }
  }
  return href;
}
