import { stringifySearchWith, type AnyRouter } from "@tanstack/react-router";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import {
  isProjectSessionHref,
  parseProjectRouteKey,
  resolveActiveRailItem,
  resolveDomainDefaultLocation,
  type ActiveRailItem,
  type NavDomainId,
} from "./domainNavigation";

export interface DomainRouteMemory {
  record(pathname: string, href: string, pinnedProjectKeys: ReadonlySet<string>): void;
  getDomainHref(domain: NavDomainId): string | null;
  getPinnedProjectHref(projectKey: string): string | null;
  clear(): void;
}

export function createDomainRouteMemory(): DomainRouteMemory {
  const byDomain = new Map<NavDomainId, string>();
  const byPinnedProject = new Map<string, string>();
  return {
    record(pathname, href, pinnedProjectKeys) {
      const cleanHref = withoutAssistantCitationHash(href);
      const projectKey = parseProjectRouteKey(pathname);
      // Only a conversation replaces a project's remembered session; browsing its overview
      // page must not erase where the user left off.
      if (projectKey !== null && isProjectSessionHref(pathname, projectKey)) {
        byPinnedProject.set(projectKey, cleanHref);
      }
      const active = resolveActiveRailItem(pathname, pinnedProjectKeys);
      if (active.kind === "domain") byDomain.set(active.domain, cleanHref);
    },
    getDomainHref: (domain) => byDomain.get(domain) ?? null,
    getPinnedProjectHref: (projectKey) => byPinnedProject.get(projectKey) ?? null,
    clear() {
      byDomain.clear();
      byPinnedProject.clear();
    },
  };
}

export const domainRouteMemory = createDomainRouteMemory();

export function startDomainRouteMemoryTracking(
  router: AnyRouter,
  memory: DomainRouteMemory,
  getPinnedProjectKeys: () => ReadonlySet<string>,
): () => void {
  const record = () => {
    const { pathname, href } = router.state.location;
    const matches = router.state.matches;
    if (
      !matches.length ||
      matches.some((match) => match.status === "notFound" || match.globalNotFound)
    )
      return;
    memory.record(pathname, href, getPinnedProjectKeys());
  };
  record();
  return router.subscribe("onResolved", record);
}

export interface RailClickResolutionContext {
  readonly activeItem: ActiveRailItem;
  readonly currentPathname: string;
  readonly pinnedProjectKeys: ReadonlySet<string>;
  readonly sidebarOpen: boolean;
  readonly hasContextSidebar: boolean;
  readonly pullRequestsSupported: boolean;
  readonly issuesSupported: boolean;
  readonly resolveAliveHref: (href: string) => string | null;
}
export type RailClickAction =
  | { readonly kind: "noop" }
  | { readonly kind: "expand-sidebar" }
  | { readonly kind: "navigate"; readonly href: string; readonly expandSidebar?: boolean }
  | {
      readonly kind: "enter-project-interaction";
      readonly projectKey: string;
      readonly expandSidebar?: boolean;
    };

function sameItem(left: ActiveRailItem, right: ActiveRailItem): boolean {
  return left.kind === "domain" && right.kind === "domain"
    ? left.domain === right.domain
    : left.kind === "pinned-project" && right.kind === "pinned-project"
      ? left.projectKey === right.projectKey
      : left.kind === "none" && right.kind === "none";
}

export function resolveRailItemClick(
  clicked: Exclude<ActiveRailItem, { readonly kind: "none" }>,
  memory: Pick<DomainRouteMemory, "getDomainHref" | "getPinnedProjectHref">,
  ctx: RailClickResolutionContext,
): RailClickAction {
  if (sameItem(clicked, ctx.activeItem)) {
    // The overview page already highlights this project, but clicking its icon still asks
    // to enter a conversation; only a click from inside one is a repeated click.
    if (
      clicked.kind === "pinned-project" &&
      !isProjectSessionHref(ctx.currentPathname, clicked.projectKey)
    ) {
      return {
        kind: "enter-project-interaction",
        projectKey: clicked.projectKey,
        ...(ctx.sidebarOpen ? {} : { expandSidebar: true }),
      };
    }
    return ctx.hasContextSidebar && !ctx.sidebarOpen
      ? { kind: "expand-sidebar" }
      : { kind: "noop" };
  }
  if (
    clicked.kind === "domain" &&
    clicked.domain === "projects" &&
    ctx.activeItem.kind === "pinned-project"
  ) {
    const href = `/projects/${encodeURIComponent(ctx.activeItem.projectKey)}`;
    return {
      kind: "navigate",
      href: ctx.resolveAliveHref(href) ?? "/projects",
      expandSidebar: !ctx.sidebarOpen,
    };
  }
  const remembered =
    clicked.kind === "domain"
      ? memory.getDomainHref(clicked.domain)
      : memory.getPinnedProjectHref(clicked.projectKey);
  const alive = remembered === null ? null : ctx.resolveAliveHref(remembered);
  if (alive !== null) {
    const target = resolveActiveRailItem(alive.split(/[?#]/)[0]!, ctx.pinnedProjectKeys);
    if (
      sameItem(clicked, target) &&
      (clicked.kind === "domain" || isProjectSessionHref(alive, clicked.projectKey))
    )
      return { kind: "navigate", href: alive };
  }
  // A pinned project opens into a conversation, never its overview page.
  if (clicked.kind === "pinned-project")
    return { kind: "enter-project-interaction", projectKey: clicked.projectKey };
  const location = resolveDomainDefaultLocation(clicked.domain, ctx);
  return {
    kind: "navigate",
    href: location.pathname + stringifySearchWith(JSON.stringify)(location.search ?? {}),
  };
}
