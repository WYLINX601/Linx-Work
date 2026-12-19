import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { DraftId } from "./composerDraftStore";

export type ThreadRouteTarget =
  | {
      kind: "server";
      threadRef: ScopedThreadRef;
    }
  | {
      kind: "draft";
      draftId: DraftId;
    };

type DraftThreadRouteState = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  promotedTo?: ScopedThreadRef | null;
};

export type ThreadRouteRenderState = "loading" | "ready" | "missing" | "unreachable" | "failed";

export function isThreadRouteSnapshotAuthoritative(
  status: EnvironmentShellStatus | null | undefined,
): boolean {
  return status === "live";
}

export function resolveThreadRouteRenderState(input: {
  bootstrapComplete: boolean;
  serverThreadExists: boolean;
  serverThreadDeleted: boolean;
  unlistedThreadDetail: EnvironmentThreadState;
  draftThreadExists: boolean;
  /** The app has no enabled connection to the thread's environment, so its shell never goes live. */
  environmentUnreachable?: boolean;
}): ThreadRouteRenderState {
  if (input.draftThreadExists || (input.serverThreadExists && !input.serverThreadDeleted)) {
    return "ready";
  }
  if (input.environmentUnreachable) {
    return "unreachable";
  }
  if (!input.bootstrapComplete) {
    return "loading";
  }
  if (input.serverThreadExists || input.unlistedThreadDetail.status === "deleted") {
    return "missing";
  }
  // Shell membership can lag a new thread; its detail decides.
  const projection = Option.getOrNull(input.unlistedThreadDetail.data);
  if (projection === null) {
    return Option.isSome(input.unlistedThreadDetail.error) ? "failed" : "loading";
  }
  return projection.thread.deletedAt !== null || projection.thread.archivedAt !== null
    ? "missing"
    : "ready";
}

export interface ThreadRouteParams {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface DraftThreadRouteParams {
  readonly draftId: DraftId;
}

export function buildThreadRouteParams(ref: ScopedThreadRef): ThreadRouteParams {
  return { environmentId: ref.environmentId, threadId: ref.threadId };
}

function serverThreadPathParts(pathname: string) {
  const parts = pathname.replace(/\/$/, "").split("/");
  if (parts[0] !== "") return null;
  if (parts.length === 3 && parts[1] && parts[2]) return [parts[1], parts[2]] as const;
  if (
    parts.length === 6 &&
    parts[1] === "projects" &&
    parts[2] &&
    parts[3] === "threads" &&
    parts[4] &&
    parts[5]
  ) {
    return [parts[4], parts[5]] as const;
  }
  return null;
}

/** The router keeps reserved characters encoded in location.pathname. */
export function isThreadRoutePathname(pathname: string, ref: ScopedThreadRef): boolean {
  const parts = serverThreadPathParts(pathname);
  if (parts === null) return false;
  try {
    return (
      decodeURIComponent(parts[0]) === ref.environmentId &&
      decodeURIComponent(parts[1]) === ref.threadId
    );
  } catch {
    return false;
  }
}

const STATIC_ROUTE_ROOTS = new Set([
  "projects",
  "draft",
  "linked",
  "studio",
  "settings",
  "usage",
  "workflows",
  "issues",
  "pull-requests",
  "new",
  "welcome",
  "pair",
  "connect",
  "connect-agent",
  "approve-agent",
  "guest",
]);

export function isAnyThreadRoutePathname(pathname: string): boolean {
  const parts = serverThreadPathParts(pathname);
  if (parts === null) return false;
  if (pathname.startsWith("/projects/")) return pathname.replace(/\/$/, "").split("/").length === 6;
  return !STATIC_ROUTE_ROOTS.has(parts[0]);
}

export function readRouteProjectKey(params: Record<string, unknown>): string | null {
  return typeof params.projectKey === "string" && params.projectKey.length > 0
    ? params.projectKey
    : null;
}

export function buildDraftThreadRouteParams(draftId: DraftId): DraftThreadRouteParams {
  return { draftId };
}

type ThreadRouteLocation =
  | { readonly to: "/$environmentId/$threadId"; readonly params: ThreadRouteParams }
  | { readonly to: "/draft/$draftId"; readonly params: DraftThreadRouteParams }
  | {
      readonly to: "/projects/$projectKey/threads/$environmentId/$threadId";
      readonly params: ThreadRouteParams & { readonly projectKey: string };
    }
  | {
      readonly to: "/projects/$projectKey/draft/$draftId";
      readonly params: DraftThreadRouteParams & { readonly projectKey: string };
    };

export function buildThreadRouteLocation(
  target: ThreadRouteTarget,
  projectKey?: string | null,
): ThreadRouteLocation {
  if (target.kind === "draft") {
    const params = buildDraftThreadRouteParams(target.draftId);
    return projectKey
      ? { to: "/projects/$projectKey/draft/$draftId", params: { ...params, projectKey } }
      : { to: "/draft/$draftId", params };
  }
  const params = buildThreadRouteParams(target.threadRef);
  return projectKey
    ? {
        to: "/projects/$projectKey/threads/$environmentId/$threadId",
        params: { ...params, projectKey },
      }
    : { to: "/$environmentId/$threadId", params };
}

export function buildContextualThreadLocation(
  target: ThreadRouteTarget,
  activeRouteProjectKey: string | null,
  targetLogicalProjectKey: string | null,
): ThreadRouteLocation {
  return buildThreadRouteLocation(
    target,
    activeRouteProjectKey === targetLogicalProjectKey ? activeRouteProjectKey : null,
  );
}

export function buildDomainFallbackLocation(projectKey?: string | null) {
  return projectKey
    ? { to: "/projects/$projectKey" as const, params: { projectKey } }
    : { to: "/" as const };
}

export function resolveThreadRouteRef(
  params: Partial<Record<"environmentId" | "threadId", string | undefined>>,
): ScopedThreadRef | null {
  if (!params.environmentId || !params.threadId) {
    return null;
  }

  return scopeThreadRef(params.environmentId as EnvironmentId, params.threadId as ThreadId);
}

export function resolveThreadRouteTarget(
  params: Partial<Record<"environmentId" | "threadId" | "draftId", string | undefined>>,
): ThreadRouteTarget | null {
  if (params.environmentId && params.threadId) {
    return {
      kind: "server",
      threadRef: scopeThreadRef(params.environmentId as EnvironmentId, params.threadId as ThreadId),
    };
  }

  if (!params.draftId) {
    return null;
  }

  return {
    kind: "draft",
    draftId: params.draftId as DraftId,
  };
}

export function resolveActiveThreadRouteRef(
  target: ThreadRouteTarget | null,
  draftThread: DraftThreadRouteState | null,
  promotedDraftRedirect: ScopedThreadRef | null = null,
): ScopedThreadRef | null {
  if (target?.kind === "server") {
    return target.threadRef;
  }
  if (target?.kind !== "draft") {
    return null;
  }
  return draftThread?.promotedTo ?? promotedDraftRedirect;
}
