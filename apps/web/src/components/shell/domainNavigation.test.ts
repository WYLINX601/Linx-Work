import { describe, expect, it } from "vite-plus/test";
import {
  parseProjectRouteKey,
  resolveActiveRailItem,
  resolveContextSidebarMode,
  resolveDomainDefaultLocation,
} from "./domainNavigation";
import {
  createDomainRouteMemory,
  resolveRailItemClick,
  type RailClickResolutionContext,
} from "./domainRouteMemory";
import { resolveAliveDomainHref } from "./domainRouteLiveness";

const projectKey = "github.com/pingdotgg/t3code";
const projectPath = `/projects/${encodeURIComponent(projectKey)}`;
const pinned = new Set([projectKey]);
const projectsItem = { kind: "domain", domain: "projects" } as const;
const pinnedItem = { kind: "pinned-project", projectKey } as const;
const home = { kind: "domain", domain: "home" } as const;
function context(overrides: Partial<RailClickResolutionContext> = {}): RailClickResolutionContext {
  return {
    activeItem: home,
    currentPathname: "/",
    pinnedProjectKeys: pinned,
    sidebarOpen: true,
    hasContextSidebar: true,
    pullRequestsSupported: true,
    issuesSupported: true,
    resolveAliveHref: (href) => href,
    ...overrides,
  };
}

const resources = {
  environmentsReady: true,
  environmentIds: new Set(["env"]),
  projectExists: (key: string) => key === projectKey,
  threadExists: (ref: { environmentId: string; threadId: string }) =>
    ref.environmentId === "env" && ref.threadId === "live",
  draft: (id: string) =>
    id === "draft" ? { projectKey, promotedTo: { environmentId: "env", threadId: "live" } } : null,
  promotedDraft: (id: string) =>
    id === "removed-draft" ? { environmentId: "env", threadId: "live" } : null,
  isRegisteredPath: (path: string) => path !== "/unknown/path",
};

describe("domain navigation", () => {
  it("decodes only the project segment and keeps project list and thread modes separate", () => {
    expect(parseProjectRouteKey(`${projectPath}/threads/env/live`)).toBe(projectKey);
    expect(parseProjectRouteKey("/projects/%broken")).toBeNull();
    expect(parseProjectRouteKey("/projects")).toBeNull();
    expect(resolveContextSidebarMode("/projects")).toEqual({ kind: "projects-list" });
    expect(resolveContextSidebarMode(projectPath)).toEqual({ kind: "projects-list" });
    expect(resolveContextSidebarMode(`${projectPath}/threads/env/live`)).toEqual({
      kind: "project-threads",
      projectKey,
    });
    expect(resolveContextSidebarMode(`${projectPath}/draft/draft`)).toEqual({
      kind: "project-threads",
      projectKey,
    });
  });

  it("hands the single highlight back to Projects after unpinning and leaves workflows unhighlighted", () => {
    expect(resolveActiveRailItem(`${projectPath}/threads/env/live`, pinned)).toEqual(pinnedItem);
    expect(resolveActiveRailItem(`${projectPath}/threads/env/live`, new Set())).toEqual(
      projectsItem,
    );
    expect(resolveActiveRailItem("/workflows", pinned)).toEqual({ kind: "none" });
    expect(resolveContextSidebarMode("/workflows")).toEqual({ kind: "home-threads" });
    expect(resolveActiveRailItem("/unknown", pinned)).toEqual({ kind: "none" });
    expect(resolveActiveRailItem("/env/live", pinned)).toEqual(home);
    expect(resolveActiveRailItem("/issues", pinned)).toEqual({ kind: "domain", domain: "tasks" });
  });

  it("only expands a collapsed contextual sidebar on repeated clicks", () => {
    const memory = createDomainRouteMemory();
    expect(resolveRailItemClick(home, memory, context())).toEqual({ kind: "noop" });
    expect(resolveRailItemClick(home, memory, context({ sidebarOpen: false }))).toEqual({
      kind: "expand-sidebar",
    });
    expect(
      resolveRailItemClick(home, memory, context({ sidebarOpen: false, hasContextSidebar: false })),
    ).toEqual({ kind: "noop" });
    expect(
      resolveRailItemClick(
        pinnedItem,
        memory,
        context({ activeItem: pinnedItem, sidebarOpen: false }),
      ),
    ).toEqual({ kind: "expand-sidebar" });
  });

  it("partitions project memories, removes citation hashes, and returns a pinned project to its list", () => {
    const memory = createDomainRouteMemory();
    memory.record("/projects", "/projects", pinned);
    memory.record(
      `${projectPath}/threads/env/live`,
      `${projectPath}/threads/env/live?q=test#assistant-citation=transient`,
      pinned,
    );
    expect(memory.getDomainHref("projects")).toBe("/projects");
    expect(memory.getPinnedProjectHref(projectKey)).toBe(`${projectPath}/threads/env/live?q=test`);
    expect(
      resolveRailItemClick(
        projectsItem,
        memory,
        context({ activeItem: pinnedItem, sidebarOpen: false }),
      ),
    ).toEqual({ kind: "navigate", href: projectPath, expandSidebar: true });
    expect(resolveRailItemClick(pinnedItem, memory, context())).toEqual({
      kind: "navigate",
      href: `${projectPath}/threads/env/live?q=test`,
    });
    memory.clear();
    expect(memory.getPinnedProjectHref(projectKey)).toBeNull();
  });

  it("ignores Projects memory that was pinned after the visit, and rejects memory in another domain", () => {
    const memory = createDomainRouteMemory();
    memory.record(projectPath, `${projectPath}?q=kept`, new Set());
    expect(resolveRailItemClick(projectsItem, memory, context())).toEqual({
      kind: "navigate",
      href: "/projects",
    });
    const corrupted = {
      getDomainHref: () => "/settings/general",
      getPinnedProjectHref: () => "/settings/general",
    };
    expect(resolveRailItemClick(projectsItem, corrupted, context())).toEqual({
      kind: "navigate",
      href: "/projects",
    });
  });

  it("uses capability-aware Task defaults including the both-unsupported upgrade view", () => {
    const memory = createDomainRouteMemory();
    memory.record("/pull-requests", "/pull-requests?selected=gone", pinned);
    const fallback = resolveRailItemClick(
      { kind: "domain", domain: "tasks" },
      memory,
      context({ pullRequestsSupported: false, resolveAliveHref: () => null }),
    );
    expect(fallback.kind === "navigate" && fallback.href.startsWith("/issues?")).toBe(true);
    expect(
      resolveDomainDefaultLocation("tasks", {
        pullRequestsSupported: false,
        issuesSupported: false,
      }).pathname,
    ).toBe("/pull-requests");
    expect(
      resolveDomainDefaultLocation("tasks", { pullRequestsSupported: true, issuesSupported: true })
        .search,
    ).toMatchObject({ involvement: "all", state: "open" });
  });

  it("rewrites promoted draft memories directly into surviving threads with project context", () => {
    const memory = createDomainRouteMemory();
    memory.record(`${projectPath}/draft/draft`, `${projectPath}/draft/draft?q=preserved`, pinned);
    const resolveAliveHref = (href: string) => resolveAliveDomainHref(href, resources);
    expect(resolveRailItemClick(pinnedItem, memory, context({ resolveAliveHref }))).toEqual({
      kind: "navigate",
      href: `${projectPath}/threads/env/live?q=preserved`,
    });
    expect(resolveAliveHref("/draft/removed-draft")).toBe("/env/live");
    expect(
      resolveAliveDomainHref(`${projectPath}/draft/draft`, {
        ...resources,
        threadExists: () => false,
      }),
    ).toBeNull();
  });

  it("drops stale resources and unknown pseudo-thread routes, but clears only invalid Studio environment queries", () => {
    for (const href of [
      "/env/gone",
      "/draft/missing",
      "/projects/archived",
      "/unknown/path",
      "/projects/%broken",
      "//evil.invalid/path",
    ]) {
      expect(resolveAliveDomainHref(href, resources), href).toBeNull();
    }
    expect(
      resolveAliveDomainHref("/studio/skills?environment=gone&filter=kept#section", resources),
    ).toBe("/studio/skills?filter=kept#section");
    expect(resolveAliveDomainHref("/studio/skills?environment=env", resources)).toBe(
      "/studio/skills?environment=env",
    );
    expect(
      resolveAliveDomainHref("/studio/skills?environment=gone", {
        ...resources,
        environmentsReady: false,
      }),
    ).toBe("/studio/skills?environment=gone");
  });
});
