import { isAnyThreadRoutePathname } from "../../threadRoutes";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";

export type NavDomainId = "home" | "projects" | "tasks" | "studio" | "usage" | "settings";
export type ActiveRailItem =
  | { readonly kind: "domain"; readonly domain: NavDomainId }
  | { readonly kind: "pinned-project"; readonly projectKey: string }
  | { readonly kind: "none" };
export type ContextSidebarMode =
  | { readonly kind: "home-threads" }
  | { readonly kind: "projects-list" }
  | { readonly kind: "project-threads"; readonly projectKey: string }
  | { readonly kind: "tasks" }
  | { readonly kind: "studio" }
  | { readonly kind: "settings" }
  | { readonly kind: "none" };

export function parseProjectRouteKey(pathname: string): string | null {
  const parts = pathname.split("/");
  if (parts[1] !== "projects" || !parts[2]) return null;
  try {
    return decodeURIComponent(parts[2]);
  } catch {
    return null;
  }
}

/** A route that opens one concrete conversation, not the project's overview page. */
export function isProjectSessionHref(href: string, projectKey: string): boolean {
  let parts: string[];
  try {
    const url = new URL(href, "https://navigation.invalid");
    parts = url.pathname.replace(/\/$/, "").split("/").map(decodeURIComponent);
  } catch {
    return false;
  }
  if (parts[1] !== "projects" || parts[2] !== projectKey) return false;
  return (
    (parts[3] === "threads" && parts.length === 6 && Boolean(parts[4]) && Boolean(parts[5])) ||
    (parts[3] === "draft" && parts.length === 5 && Boolean(parts[4]))
  );
}

export function resolveActiveRailItem(
  pathname: string,
  pinnedProjectKeys: ReadonlySet<string>,
): ActiveRailItem {
  const parts = pathname.replace(/\/$/, "").split("/");
  const root = parts[1];
  const projectKey = parseProjectRouteKey(pathname);
  if (root === "projects") {
    if (parts.length > 2 && projectKey === null) return { kind: "none" };
    return projectKey !== null && pinnedProjectKeys.has(projectKey)
      ? { kind: "pinned-project", projectKey }
      : { kind: "domain", domain: "projects" };
  }
  if ((root === "pull-requests" || root === "issues") && parts.length === 2)
    return { kind: "domain", domain: "tasks" };
  if (root === "studio" || root === "settings") return { kind: "domain", domain: root };
  if (root === "usage" && parts.length === 2) return { kind: "domain", domain: "usage" };
  if (
    pathname === "/" ||
    pathname === "/new" ||
    (root === "draft" && parts.length === 3 && Boolean(parts[2])) ||
    (root === "linked" && parts.length > 2)
  )
    return { kind: "domain", domain: "home" };
  // The shell validates dynamic thread routes against the router's matches.
  if (isAnyThreadRoutePathname(pathname)) return { kind: "domain", domain: "home" };
  return { kind: "none" };
}

export function resolveContextSidebarMode(pathname: string): ContextSidebarMode {
  const projectKey = parseProjectRouteKey(pathname);
  const parts = pathname.replace(/\/$/, "").split("/");
  if (projectKey !== null) {
    return (parts[3] === "threads" && parts.length === 6 && parts[4] && parts[5]) ||
      (parts[3] === "draft" && parts.length === 5 && parts[4])
      ? { kind: "project-threads", projectKey }
      : { kind: "projects-list" };
  }
  if (pathname === "/workflows") return { kind: "home-threads" };
  const item = resolveActiveRailItem(pathname, new Set());
  if (item.kind !== "domain") return { kind: "none" };
  switch (item.domain) {
    case "home":
      return { kind: "home-threads" };
    case "projects":
      return { kind: "projects-list" };
    case "usage":
      return { kind: "none" };
    default:
      return { kind: item.domain };
  }
}

export function resolveDomainDefaultLocation(
  domain: NavDomainId,
  options: { readonly pullRequestsSupported: boolean; readonly issuesSupported: boolean },
): { readonly pathname: string; readonly search?: Record<string, unknown> } {
  switch (domain) {
    case "home":
      return { pathname: "/" };
    case "projects":
      return { pathname: "/projects" };
    case "studio":
      return { pathname: "/studio/experts" };
    case "usage":
      return { pathname: "/usage" };
    case "settings":
      return { pathname: "/settings/general" };
    case "tasks":
      return !options.pullRequestsSupported && options.issuesSupported
        ? { pathname: "/issues", search: { ...readIssueListPreferences() } }
        : { pathname: "/pull-requests", search: { ...readPullRequestListPreferences() } };
  }
}
