import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { domainRouteMemory } from "../shell/domainRouteMemory";
import {
  enterProjectInteraction,
  findReusableProjectDraft,
  projectDraftHref,
} from "./projectDomain";

const ENV = EnvironmentId.make("local");
const PROJECT_ID = ProjectId.make("alpha");
const PROJECT_KEY = "local:alpha";
const projectPath = `/projects/${encodeURIComponent(PROJECT_KEY)}`;
const projectRef = scopeProjectRef(ENV, PROJECT_ID);

function projectGroup(overrides: Partial<SidebarProjectSnapshot> = {}): SidebarProjectSnapshot {
  return {
    id: PROJECT_ID,
    environmentId: ENV,
    projectKey: PROJECT_KEY,
    displayName: "alpha",
    archived: false,
    pinned: true,
    memberProjectRefs: [projectRef],
    ...overrides,
  } as unknown as SidebarProjectSnapshot;
}

function seedDraft(
  draftId: string,
  options: {
    readonly createdAt?: string;
    readonly logicalProjectKey?: string;
    readonly projectRef?: typeof projectRef;
  } = {},
): DraftId {
  const id = DraftId.make(draftId);
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      options.logicalProjectKey ?? PROJECT_KEY,
      options.projectRef ?? projectRef,
      id,
      {
        threadId: ThreadId.make(`thread-${draftId}`),
        ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
      },
    );
  return id;
}

function environment(
  overrides: { readonly resolveAliveHref?: (href: string) => string | null } = {},
) {
  return {
    resolveAliveHref: overrides.resolveAliveHref ?? ((href: string) => href),
    navigate: vi.fn(),
    newThread: vi.fn(),
  };
}

describe("enterProjectInteraction", () => {
  beforeEach(() => {
    domainRouteMemory.clear();
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  });

  it("restores a remembered, still-live conversation", () => {
    const href = `${projectPath}/threads/env/thread-1?q=kept`;
    domainRouteMemory.record(`${projectPath}/threads/env/thread-1`, href, new Set([PROJECT_KEY]));
    const env = environment();
    enterProjectInteraction(projectGroup(), env);
    expect(env.navigate).toHaveBeenCalledWith(href);
    expect(env.newThread).not.toHaveBeenCalled();
  });

  it("falls through an overview-only memory to the project's unsent draft", () => {
    domainRouteMemory.record(projectPath, projectPath, new Set([PROJECT_KEY]));
    const draftId = seedDraft("draft-existing");
    const env = environment();
    enterProjectInteraction(projectGroup(), env);
    expect(env.navigate).toHaveBeenCalledWith(projectDraftHref(PROJECT_KEY, draftId));
    expect(env.newThread).not.toHaveBeenCalled();
  });

  it("falls through a no-longer-live conversation to the unsent draft", () => {
    domainRouteMemory.record(
      `${projectPath}/threads/env/thread-gone`,
      `${projectPath}/threads/env/thread-gone`,
      new Set([PROJECT_KEY]),
    );
    const draftId = seedDraft("draft-existing");
    const env = environment({ resolveAliveHref: () => null });
    enterProjectInteraction(projectGroup(), env);
    expect(env.navigate).toHaveBeenCalledWith(projectDraftHref(PROJECT_KEY, draftId));
  });

  it("starts a new thread only when neither memory nor a draft exists", () => {
    const env = environment();
    const group = projectGroup();
    enterProjectInteraction(group, env);
    expect(env.navigate).not.toHaveBeenCalled();
    expect(env.newThread).toHaveBeenCalledWith(group);
  });

  it("never enters an archived project", () => {
    const env = environment();
    enterProjectInteraction(projectGroup({ archived: true }), env);
    expect(env.navigate).not.toHaveBeenCalled();
    expect(env.newThread).not.toHaveBeenCalled();
  });
});

describe("findReusableProjectDraft", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  });

  it("picks the newest draft even when the store maps an older one", () => {
    seedDraft("draft-mapped", { createdAt: "2026-11-01T00:00:00.000Z" });
    const newest = seedDraft("draft-newer", {
      createdAt: "2026-11-02T00:00:00.000Z",
      logicalProjectKey: "local:alpha-group",
    });
    expect(findReusableProjectDraft(projectGroup())).toBe(newest);
  });

  it("finds a draft saved under the physical key for a grouped project", () => {
    const group = projectGroup({ projectKey: "local:alpha-group" });
    const draft = seedDraft("draft-physical", { logicalProjectKey: "local:alpha" });
    expect(findReusableProjectDraft(group)).toBe(draft);
  });

  it("ignores other projects and promoted drafts", () => {
    const otherProject = scopeProjectRef(ENV, ProjectId.make("other"));
    seedDraft("draft-other", {
      logicalProjectKey: "local:other",
      projectRef: otherProject,
    });
    const promoted = seedDraft("draft-promoted");
    useComposerDraftStore
      .getState()
      .markDraftThreadPromoting(
        scopeThreadRef(ENV, ThreadId.make(`thread-${promoted}`)),
        scopeThreadRef(ENV, ThreadId.make("thread-live")),
      );
    expect(findReusableProjectDraft(projectGroup())).toBeNull();
  });
});
