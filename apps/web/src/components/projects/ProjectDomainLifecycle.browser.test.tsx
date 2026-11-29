import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { openCommandPalette } from "../../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler, type NewThreadHandler } from "../../hooks/useHandleNewThread";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { Route as ProjectKeyIndexRoute } from "../../routes/_chat.projects.$projectKey.index";
import { Route as ProjectsIndexRoute } from "../../routes/_chat.projects.index";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import {
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShells,
} from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useIssuesSupported,
  usePrimaryEnvironmentId,
  usePullRequestsSupported,
} from "../../state/environments";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { domainRouteMemory } from "../shell/domainRouteMemory";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../state/environments", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock(import("../../state/projects"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      projectConfigsReadyAtom: Atom.make(true),
    },
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(compileResolvedKeybindingsConfig([])),
  };
});
vi.mock("../../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));

const ENV_LOCAL = EnvironmentId.make("local");
const handleNewThreadMock = vi.fn<NewThreadHandler>(async () => null);

function makeProject(
  id: string,
  options?: { readonly pinned?: boolean; readonly archived?: boolean },
): Project {
  return {
    id: ProjectId.make(id),
    environmentId: ENV_LOCAL,
    title: id,
    workspaceRoot: `/workspace/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    scripts: [],
    ...(options?.pinned ? { pinnedAt: "2026-11-26T00:00:00.000Z" } : {}),
    ...(options?.archived ? { archivedAt: "2026-11-26T00:00:00.000Z" } : {}),
  };
}

function setupShellState() {
  const keys = ["chat_thread_sidebar_open", "chat_thread_sidebar_width"];
  const previous = keys.map((key) => localStorage.getItem(key));
  const previousSettings = getClientSettings();
  const previousScope = useUiStateStore.getState().sidebarProjectScopeKeys;
  localStorage.setItem(keys[0]!, JSON.stringify(true));
  localStorage.removeItem(keys[1]!);
  domainRouteMemory.clear();
  vi.mocked(openCommandPalette).mockClear();
  handleNewThreadMock.mockReset();
  handleNewThreadMock.mockResolvedValue(null);
  vi.mocked(useNewThreadHandler).mockReturnValue(handleNewThreadMock);
  useComposerDraftStore.setState({
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  vi.mocked(usePrimaryEnvironmentId).mockReturnValue(ENV_LOCAL);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([ENV_LOCAL]);
  vi.mocked(useAllEnvironmentProjectSnapshotsReady).mockReturnValue(true);
  vi.mocked(readThreadShell).mockReturnValue(null);
  vi.mocked(useDelegatedUnderParent).mockReturnValue(new Set());
  vi.mocked(usePullRequestsSupported).mockReturnValue(true);
  vi.mocked(useIssuesSupported).mockReturnValue(true);
  return {
    [Symbol.dispose]() {
      keys.forEach((key, index) => {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      });
      __setClientSettingsForTests(previousSettings);
      useUiStateStore.getState().setSidebarProjectScopeKeys(previousScope);
      domainRouteMemory.clear();
    },
  };
}

function createProjectDomainRouter(initialEntry: string) {
  const root = createRootRoute({
    component: () => (
      <AppSidebarLayout>
        <Outlet />
      </AppSidebarLayout>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const projects = createRoute({
    getParentRoute: () => chat,
    path: "projects",
    component: () => <Outlet />,
  });
  const projectsIndex = createRoute({
    getParentRoute: () => projects,
    path: "/",
    component: ProjectsIndexRoute.options.component!,
  });
  const projectKey = createRoute({
    getParentRoute: () => projects,
    path: "$projectKey",
    component: () => <Outlet />,
  });
  const projectKeyIndex = createRoute({
    getParentRoute: () => projectKey,
    path: "/",
    component: ProjectKeyIndexRoute.options.component!,
  });
  const projectThread = createRoute({
    getParentRoute: () => projectKey,
    path: "threads/$environmentId/$threadId",
    component: () => <main data-testid="thread-canvas">Project thread canvas</main>,
  });
  const projectDraft = createRoute({
    getParentRoute: () => projectKey,
    path: "draft/$draftId",
    component: () => <main data-testid="draft-canvas">Project draft canvas</main>,
  });
  const settingsProjects = createRoute({
    getParentRoute: () => chat,
    path: "settings/projects",
    validateSearch: (raw: Record<string, unknown>) =>
      typeof raw.project === "string" ? { project: raw.project } : {},
    component: () => <main data-testid="project-settings-page">Project settings view</main>,
  });
  const pullRequests = createRoute({
    getParentRoute: () => chat,
    path: "pull-requests",
    component: () => <main>Pull requests list</main>,
  });
  const issues = createRoute({
    getParentRoute: () => chat,
    path: "issues",
    component: () => <main>Issues list</main>,
  });

  return createRouter({
    routeTree: root.addChildren([
      chat.addChildren([
        projects.addChildren([
          projectsIndex,
          projectKey.addChildren([projectKeyIndex, projectThread, projectDraft]),
        ]),
        settingsProjects,
        pullRequests,
        issues,
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    disableGlobalCatchBoundary: true,
  });
}

describe("Projects and Tasks domains", () => {
  it("renders a 0-project empty state on /projects without redirecting", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);

    const router = createProjectDomainRouter("/projects");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect
      .element(screen.getByText("Add a project to start your first thread."))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/projects");
    await userEvent.click(screen.getByRole("button", { name: "Add project", exact: true }).first());
    expect(openCommandPalette).toHaveBeenCalledWith({ open: "add-project" });
  });

  it("redirects /projects to the first unarchived pinned project and transitions State 1 <-> State 2", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    useUiStateStore.getState().setSidebarProjectScopeKeys(["home-only-filter"]);

    const alpha = makeProject("alpha");
    const beta = makeProject("beta", { pinned: true });
    const archived = makeProject("legacy", { archived: true });
    const projects = [alpha, beta, archived];
    const betaThread = makeThreadFixture({
      environmentId: ENV_LOCAL,
      id: ThreadId.make("beta-thread"),
      projectId: beta.id,
      title: "Beta feature work",
    });
    const alphaThread = makeThreadFixture({
      environmentId: ENV_LOCAL,
      id: ThreadId.make("alpha-thread"),
      projectId: alpha.id,
      title: "Alpha unrelated work",
    });
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue([betaThread, alphaThread]);

    const snapshots = buildSidebarProjectSnapshots({
      projects,
      settings: DEFAULT_CLIENT_SETTINGS,
      primaryEnvironmentId: ENV_LOCAL,
      resolveEnvironmentLabel: () => null,
    });
    const betaKey = snapshots.find((group) => group.id === beta.id)!.projectKey;
    const archivedKey = snapshots.find((group) => group.id === archived.id)!.projectKey;

    const router = createProjectDomainRouter("/projects");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    // State 1: /projects redirects to the first unarchived pinned project (beta).
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });
    await expect.element(screen.getByRole("heading", { name: "beta" })).toBeVisible();
    await expect.element(screen.getByText("1 active · 0 running · 0 pinned")).toBeVisible();
    await expect.element(screen.getByText("Beta feature work")).toBeVisible();
    expect(screen.getByText("Alpha unrelated work").query()).toBeNull();

    // State 2: entering a thread switches context sidebar to single-project thread mode.
    await router.navigate({
      to: "/projects/$projectKey/threads/$environmentId/$threadId",
      params: {
        projectKey: betaKey,
        environmentId: ENV_LOCAL,
        threadId: betaThread.id,
      },
    });
    await expect.element(screen.getByTestId("thread-canvas")).toBeVisible();
    const sidebar = screen.container.querySelector('[data-workspace-area="sidebar"]')!;
    await vi.waitFor(() => {
      expect(sidebar.textContent).toContain("Projects");
      expect(sidebar.textContent).toContain("Beta feature work");
    });
    expect(sidebar.textContent).not.toContain("Alpha unrelated work");
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(["home-only-filter"]);

    // Clicking "← Projects" returns to State 1 (/projects/$projectKey).
    const backButton = [...sidebar.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Projects",
    );
    expect(backButton).toBeDefined();
    await userEvent.click(backButton!);
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });

    // Direct navigation to an archived project redirects back to /projects -> beta.
    await router.navigate({
      to: "/projects/$projectKey",
      params: { projectKey: archivedKey },
    });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });

    // Expanding Archived in ProjectsContextSidebar links archived projects to /settings/projects.
    await userEvent.click(screen.getByRole("button", { name: /Archived/ }));
    const archivedLink = screen.getByRole("link", { name: "legacy" });
    await expect.element(archivedLink).toBeVisible();
    await userEvent.click(archivedLink);
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/projects");
      expect(router.state.location.search).toEqual({
        project: archivedKey,
      });
    });
    expect(scopeProjectRef(beta.environmentId, beta.id).projectId).toBe(beta.id);
  });

  it("double-clicks a project row into its unsent draft and reuses it on repeat entry", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const alpha = makeProject("alpha");
    const beta = makeProject("beta", { pinned: true });
    vi.mocked(useProjects).mockReturnValue([alpha, beta]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);

    const snapshots = buildSidebarProjectSnapshots({
      projects: [alpha, beta],
      settings: DEFAULT_CLIENT_SETTINGS,
      primaryEnvironmentId: ENV_LOCAL,
      resolveEnvironmentLabel: () => null,
    });
    const alphaKey = snapshots.find((group) => group.id === alpha.id)!.projectKey;
    const betaKey = snapshots.find((group) => group.id === beta.id)!.projectKey;
    const draftId = DraftId.make("draft-beta");
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        betaKey,
        scopeProjectRef(beta.environmentId, beta.id),
        draftId,
        {
          threadId: ThreadId.make("draft-thread-beta"),
          createdAt: "2026-11-26T00:00:00.000Z",
        },
      );

    const router = createProjectDomainRouter("/projects");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });

    await userEvent.dblClick(screen.getByRole("link", { name: "beta" }));
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/projects/${encodeURIComponent(betaKey)}/draft/${draftId}`,
      );
    });
    expect(handleNewThreadMock).not.toHaveBeenCalled();
    expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual([
      draftId,
    ]);

    // Entering the same project again reuses that draft instead of creating another.
    await router.navigate({ to: "/projects/$projectKey", params: { projectKey: betaKey } });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });
    await userEvent.dblClick(screen.getByRole("link", { name: "beta" }));
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/projects/${encodeURIComponent(betaKey)}/draft/${draftId}`,
      );
    });
    expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual([
      draftId,
    ]);

    // A project with no draft starts one through the shared new-thread handler.
    await router.navigate({ to: "/projects/$projectKey", params: { projectKey: betaKey } });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });
    await userEvent.dblClick(screen.getByRole("link", { name: "alpha" }));
    expect(handleNewThreadMock).toHaveBeenCalledTimes(1);
    expect(handleNewThreadMock.mock.calls[0]?.[1]).toEqual({ routeProjectKey: alphaKey });
  });

  it("enters a project from the keyboard and ignores double clicks on its hover actions", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const alpha = makeProject("alpha");
    const beta = makeProject("beta", { pinned: true });
    vi.mocked(useProjects).mockReturnValue([alpha, beta]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);

    const snapshots = buildSidebarProjectSnapshots({
      projects: [alpha, beta],
      settings: DEFAULT_CLIENT_SETTINGS,
      primaryEnvironmentId: ENV_LOCAL,
      resolveEnvironmentLabel: () => null,
    });
    const alphaKey = snapshots.find((group) => group.id === alpha.id)!.projectKey;
    const betaKey = snapshots.find((group) => group.id === beta.id)!.projectKey;

    const router = createProjectDomainRouter("/projects");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
    });

    const alphaLink = screen.getByRole("link", { name: "alpha" });
    alphaLink.element().focus();
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    expect(handleNewThreadMock).toHaveBeenCalledTimes(1);
    expect(handleNewThreadMock.mock.calls[0]?.[1]).toEqual({ routeProjectKey: alphaKey });

    const newThreadButton = screen.getByRole("button", { name: "New thread in alpha" });
    handleNewThreadMock.mockClear();
    await userEvent.dblClick(newThreadButton);
    // A double click must not start two drafts; only its first click counts.
    expect(handleNewThreadMock).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe(`/projects/${encodeURIComponent(betaKey)}`);
  });

  it("keeps the last conversation when visiting the overview and enters it from the rail", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const beta = makeProject("beta", { pinned: true });
    const betaThread = makeThreadFixture({
      environmentId: ENV_LOCAL,
      id: ThreadId.make("beta-thread"),
      projectId: beta.id,
      title: "Beta feature work",
    });
    vi.mocked(useProjects).mockReturnValue([beta]);
    vi.mocked(useQuietThreadShells).mockReturnValue([betaThread]);
    const snapshots = buildSidebarProjectSnapshots({
      projects: [beta],
      settings: DEFAULT_CLIENT_SETTINGS,
      primaryEnvironmentId: ENV_LOCAL,
      resolveEnvironmentLabel: () => null,
    });
    const betaKey = snapshots.find((group) => group.id === beta.id)!.projectKey;
    const projectPath = `/projects/${encodeURIComponent(betaKey)}`;
    const threadPath = `${projectPath}/threads/${ENV_LOCAL}/${betaThread.id}`;
    const draftId = DraftId.make("draft-beta");
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        betaKey,
        scopeProjectRef(beta.environmentId, beta.id),
        draftId,
        {
          threadId: ThreadId.make("draft-thread-beta"),
          createdAt: "2026-11-26T00:00:00.000Z",
        },
      );

    vi.mocked(readThreadShell).mockReturnValue({
      environmentId: betaThread.environmentId,
      projectId: betaThread.projectId,
      deletedAt: null,
      archivedAt: null,
    } as never);

    const router = createProjectDomainRouter(threadPath);
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await vi.waitFor(() => {
      expect(domainRouteMemory.getPinnedProjectHref(betaKey)).toBe(threadPath);
    });

    // Browsing the overview must not overwrite where the conversation was left.
    await router.navigate({ to: "/projects/$projectKey", params: { projectKey: betaKey } });
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(projectPath));
    expect(domainRouteMemory.getPinnedProjectHref(betaKey)).toBe(threadPath);

    // Clicking the already highlighted pinned icon still enters the conversation.
    await userEvent.click(screen.getByRole("button", { name: "beta" }));
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(threadPath);
    });
  });

  it("renders TasksContextSidebar with both entries and Unavailable indicators when unsupported", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(usePullRequestsSupported).mockReturnValue(false);
    vi.mocked(useIssuesSupported).mockReturnValue(false);

    const router = createProjectDomainRouter("/pull-requests");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    const sidebar = screen.container.querySelector('[data-workspace-area="sidebar"]')!;
    expect(sidebar.textContent).toContain("Tasks");
    const prLink = screen.getByRole("link", { name: /Pull requests/ });
    const issuesLink = screen.getByRole("link", { name: /Issues/ });
    await expect.element(prLink).toBeVisible();
    await expect.element(issuesLink).toBeVisible();
    expect(prLink.element()).toHaveAttribute("aria-current", "page");
    expect(sidebar.textContent?.match(/Unavailable/g)).toHaveLength(2);

    await userEvent.click(issuesLink);
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/issues");
    });
    expect(issuesLink.element()).toHaveAttribute("aria-current", "page");
  });
});
