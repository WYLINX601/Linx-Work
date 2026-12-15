import {
  EnvironmentId,
  type LinxExpertDefinition,
  type LinxExpertDefinitionSummary,
  type LinxMcpConnectionSummary,
  type LinxSkillPackageSummary,
  type LinxSuiteDetail,
} from "@t3tools/contracts";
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
import { Route as SettingsExpertsRoute } from "../../routes/_chat.settings.experts";
import { Route as StudioRoute } from "../../routes/_chat.studio";
import { Route as StudioExpertsRoute } from "../../routes/_chat.studio.experts";
import { Route as StudioIndexRoute } from "../../routes/_chat.studio.index";
import { Route as StudioMcpRoute } from "../../routes/_chat.studio.mcp";
import { Route as StudioSkillsRoute } from "../../routes/_chat.studio.skills";
import { Route as StudioSuitesRoute } from "../../routes/_chat.studio.suites";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { domainRouteMemory } from "../shell/domainRouteMemory";
import type { StudioEnvironmentSummary } from "./useStudioEnvironment";

type QueryTag =
  | { readonly kind: "v2"; readonly environmentId: EnvironmentId; readonly id: string }
  | { readonly kind: "experts"; readonly environmentId: EnvironmentId }
  | { readonly kind: "expertDetail"; readonly environmentId: EnvironmentId; readonly id: string }
  | {
      readonly kind: "catalog";
      readonly environmentId: EnvironmentId;
      readonly includeArchived: boolean;
    }
  | { readonly kind: "skills"; readonly environmentId: EnvironmentId }
  | { readonly kind: "mcp"; readonly environmentId: EnvironmentId }
  | { readonly kind: "mcpDetail"; readonly environmentId: EnvironmentId; readonly id: string }
  | { readonly kind: "suites"; readonly environmentId: EnvironmentId }
  | { readonly kind: "suiteDetail"; readonly environmentId: EnvironmentId; readonly id: string };

const ENV_1 = EnvironmentId.make("env-1");
const ENV_2 = EnvironmentId.make("env-2");
const ENV_OFFLINE = EnvironmentId.make("env-offline");

const UPDATED_AT = "2026-11-26T00:00:00.000Z";

function makeEnvironment(
  id: EnvironmentId,
  label: string,
  phase: "connected" | "disconnected",
): StudioEnvironmentSummary {
  return {
    environmentId: id,
    label,
    connection: { phase },
    entry: { enabled: true },
    serverConfig: null,
  } as unknown as StudioEnvironmentSummary;
}

const fixture = vi.hoisted(() => ({
  studioV2: false,
  environments: [] as ReadonlyArray<StudioEnvironmentSummary>,
  primaryEnvironmentId: null as EnvironmentId | null,
  isReady: true,
  canManage: true,
  expertsByEnv: {} as Record<string, ReadonlyArray<LinxExpertDefinitionSummary>>,
  expertDetailByKey: {} as Record<string, LinxExpertDefinition>,
  skillsByEnv: {} as Record<string, ReadonlyArray<LinxSkillPackageSummary>>,
  mcpByEnv: {} as Record<string, ReadonlyArray<LinxMcpConnectionSummary>>,
  suitesByEnv: {} as Record<string, ReadonlyArray<LinxSuiteDetail>>,
  command: vi.fn(),
}));

vi.mock(import("../Sidebar"), () => ({
  default: (() => <button type="button">Home sidebar</button>) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: fixture.environments,
    isReady: fixture.isReady,
  })) as never,
  usePrimaryEnvironmentId: () => fixture.primaryEnvironmentId,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => fixture.canManage,
}));
vi.mock(import("../../state/linx"), async (original) => ({
  ...(await original()),
  studioSync: (async (environmentId: string, method: string) => {
    if (method === "linx.skills.syncMatrix")
      return {
        rows: (fixture.skillsByEnv[environmentId] ?? [])
          .filter((pkg) => !pkg.archived)
          .map((pkg) => ({
            name: pkg.name,
            logicalNameKey: pkg.name,
            activePackageId: pkg.packageId,
            cells: [],
          })),
      };
    return { rows: [], items: [] };
  }) as never,
  linxExpertDefinitions: (({ environmentId }: { environmentId: EnvironmentId }) => ({
    kind: "experts",
    environmentId,
  })) as never,
  linxExpertDefinition: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { expertId: string };
  }) => ({
    kind: "expertDetail",
    environmentId,
    id: input.expertId,
  })) as never,
  linxSkillCatalog: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { includeArchived?: boolean };
  }) => ({
    kind: "catalog",
    includeArchived: input.includeArchived === true,
    environmentId,
  })) as never,
  linxSkillPackages: (({ environmentId }: { environmentId: EnvironmentId }) => ({
    kind: "skills",
    environmentId,
  })) as never,
  linxMcpConnections: (({ environmentId }: { environmentId: EnvironmentId }) => ({
    kind: "mcp",
    environmentId,
  })) as never,
  linxMcpConnection: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { connectionId: string };
  }) => ({
    kind: "mcpDetail",
    environmentId,
    id: input.connectionId,
  })) as never,
  linxSuites: (({ environmentId }: { environmentId: EnvironmentId }) => ({
    kind: "suites",
    environmentId,
  })) as never,
  linxSuiteDetail: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { suiteId: string };
  }) => ({
    kind: "suiteDetail",
    environmentId,
    id: input.suiteId,
  })) as never,
}));
vi.mock(import("../../state/linxSuiteStudio"), async (original) => ({
  ...(await original()),
  studioSuitesV2: (({ environmentId }: { environmentId: EnvironmentId }) => ({
    kind: "suites",
    environmentId,
  })) as never,
  studioSuiteRevisionV2: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { suiteId: string };
  }) => ({
    kind: "suiteDetail",
    environmentId,
    id: input.suiteId,
  })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const [actual, { Atom }] = await Promise.all([original(), import("effect/reactivity")]);
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const config = (linxStudioV2: boolean) =>
    Atom.make({
      environment: {
        capabilities: {
          studioManagementV2: linxStudioV2,
          suiteManualsV2: linxStudioV2,
          linxStudioV2,
          linxSuiteStudio: linxStudioV2,
          linxSuiteExecution: false,
        },
      },
    });
  const legacy = config(false);
  const current = config(true);
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(compileResolvedKeybindingsConfig([])),
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => (fixture.studioV2 ? current : legacy)) as never,
    },
  };
});
vi.mock(import("../../state/linxExpertV2"), async (original) => ({
  ...(await original()),
  expertRevisionV2: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { expertId: string };
  }) => ({ kind: "v2", environmentId, id: input.expertId, history: true })) as never,
  expertV2Definition: (({
    environmentId,
    input,
  }: {
    environmentId: EnvironmentId;
    input: { expertId: string };
  }) => ({ kind: "v2", environmentId, id: input.expertId })) as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: QueryTag | null) => {
    const refresh = vi.fn();
    if (query === null) {
      return { isPending: false, data: undefined, refresh };
    }
    switch (query.kind) {
      case "experts":
        return { isPending: false, data: fixture.expertsByEnv[query.environmentId] ?? [], refresh };
      case "v2": {
        const item = fixture.expertDetailByKey[`${query.environmentId}:${query.id}`];
        return {
          isSuccess: true,
          isPending: false,
          refresh,
          data: item
            ? {
                ...item,
                icon: null,
                metadataRevision: 7,
                preferredModel: null,
                configuration: {
                  title: "history" in query ? "Earlier title" : item.title,
                  ...("history" in query
                    ? { preferredModel: { instanceId: "obsolete", model: "retired" } }
                    : {}),
                  description: "",
                  roleType: "specialist",
                  persona: item.persona,
                  instructions: "",
                  roleSource: null,
                  skillRoots: [],
                  references: [],
                  nativeTools: [],
                  mcpGrants: [],
                },
              }
            : null,
        };
      }
      case "expertDetail":
        return {
          isPending: false,
          data: fixture.expertDetailByKey[`${query.environmentId}:${query.id}`] ?? null,
          refresh,
        };
      case "catalog":
        return {
          isPending: false,
          data: (fixture.skillsByEnv[query.environmentId] ?? [])
            .filter((pkg) => query.includeArchived || !pkg.archived)
            .map((pkg) => ({
              name: pkg.name,
              archived: pkg.archived,
              ref: {
                packageId: pkg.packageId,
                revision: pkg.currentRevision,
                contentHash: pkg.contentHash,
              },
            })),
          refresh,
        };
      case "skills":
        return { isPending: false, data: fixture.skillsByEnv[query.environmentId] ?? [], refresh };
      case "mcp":
        return { isPending: false, data: fixture.mcpByEnv[query.environmentId] ?? [], refresh };
      case "mcpDetail":
        return { isPending: false, data: null, refresh };
      case "suites":
        return { isPending: false, data: fixture.suitesByEnv[query.environmentId] ?? [], refresh };
      case "suiteDetail":
        return {
          isPending: false,
          data:
            (fixture.suitesByEnv[query.environmentId] ?? []).find(
              (suite) => suite.suiteId === query.id,
            ) ?? null,
          refresh,
        };
    }
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => fixture.command) as never,
}));

function resetFixtures() {
  fixture.studioV2 = false;
  fixture.environments = [
    makeEnvironment(ENV_1, "Primary Mac", "connected"),
    makeEnvironment(ENV_2, "Remote Linux", "connected"),
    makeEnvironment(ENV_OFFLINE, "Offline Box", "disconnected"),
  ];
  fixture.primaryEnvironmentId = ENV_1;
  fixture.isReady = true;
  fixture.canManage = true;
  fixture.command
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { connectionId: "c-1" } });

  const expert1: LinxExpertDefinitionSummary = {
    expertId: "exp-1",
    title: "Security Auditor",
    currentRevision: 2,
    snapshotId: "snap-1",
    updatedAt: UPDATED_AT,
    archived: false,
    contentHash: "a".repeat(64),
    metadataRevision: 1,
    preferredModel: null,
  };
  fixture.expertsByEnv = {
    [ENV_1]: [expert1],
    [ENV_2]: [
      {
        expertId: "exp-2",
        title: "Remote Reviewer",
        currentRevision: 1,
        snapshotId: "snap-2",
        updatedAt: UPDATED_AT,
        archived: false,
        contentHash: "b".repeat(64),
        metadataRevision: 1,
        preferredModel: null,
      },
    ],
  };
  fixture.expertDetailByKey = {
    [`${ENV_1}:exp-1`]: {
      ...expert1,
      persona: "Audit every pull request.",
      references: [],
      createdAt: UPDATED_AT,
      skillSelection: [
        {
          packageId: "skill-1",
          revision: 1,
          contentHash: "c".repeat(64),
        },
      ],
      mcpGrants: [],
    },
    [`${ENV_2}:exp-2`]: {
      expertId: "exp-2",
      title: "Remote Reviewer",
      currentRevision: 1,
      snapshotId: "snap-2",
      updatedAt: UPDATED_AT,
      createdAt: UPDATED_AT,
      archived: false,
      contentHash: "b".repeat(64),
      metadataRevision: 1,
      preferredModel: null,
      persona: "Review remote code.",
      references: [],
      skillSelection: [],
      mcpGrants: [],
    },
  };
  fixture.skillsByEnv = {
    [ENV_1]: [
      {
        packageId: "skill-1",
        name: "OWASP Checklist",
        currentRevision: 2,
        archived: false,
        contentHash: "d".repeat(64),
        updatedAt: UPDATED_AT,
      },
    ],
    [ENV_2]: [],
  };
  fixture.mcpByEnv = {
    [ENV_1]: [
      {
        connectionId: "mcp-1",
        name: "GitHub Tools",
        endpoint: "http://127.0.0.1:4100/mcp",
        authKind: "bearer",
        currentRevision: 1,
        toolCount: 2,
        disabled: false,
        updatedAt: UPDATED_AT,
      },
    ],
    [ENV_2]: [],
  };
  fixture.suitesByEnv = {
    [ENV_1]: [],
    [ENV_2]: [],
  };
}

function setupShellState() {
  const keys = ["chat_thread_sidebar_open", "chat_thread_sidebar_width"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, JSON.stringify(true));
  localStorage.removeItem(keys[1]!);
  domainRouteMemory.clear();
  resetFixtures();
  return {
    [Symbol.dispose]() {
      keys.forEach((key, index) => {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      });
      domainRouteMemory.clear();
    },
  };
}

function createStudioRouter(initialEntry: string) {
  const root = createRootRoute({
    component: () => (
      <AppSidebarLayout>
        <Outlet />
      </AppSidebarLayout>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const studio = createRoute({
    getParentRoute: () => chat,
    path: "studio",
    validateSearch: StudioRoute.options.validateSearch,
    component: StudioRoute.options.component!,
  });
  const studioIndex = createRoute({
    getParentRoute: () => studio,
    path: "/",
    beforeLoad: (ctx) => {
      (StudioIndexRoute.options.beforeLoad as (input: unknown) => void)(ctx);
    },
  });
  const studioExperts = createRoute({
    getParentRoute: () => studio,
    path: "experts",
    component: StudioExpertsRoute.options.component!,
  });
  const studioSuites = createRoute({
    getParentRoute: () => studio,
    path: "suites",
    component: StudioSuitesRoute.options.component!,
  });
  const studioSkills = createRoute({
    getParentRoute: () => studio,
    path: "skills",
    component: StudioSkillsRoute.options.component!,
  });
  const studioMcp = createRoute({
    getParentRoute: () => studio,
    path: "mcp",
    component: StudioMcpRoute.options.component!,
  });
  const settings = createRoute({
    getParentRoute: () => chat,
    path: "settings",
    validateSearch: (raw: Record<string, unknown>) =>
      typeof raw.machine === "string" && raw.machine.trim().length > 0
        ? { machine: raw.machine.trim() }
        : {},
    component: () => <Outlet />,
  });
  const settingsExperts = createRoute({
    getParentRoute: () => settings,
    path: "experts",
    validateSearch: SettingsExpertsRoute.options.validateSearch,
    beforeLoad: (ctx) => {
      (SettingsExpertsRoute.options.beforeLoad as (input: unknown) => void)(ctx);
    },
  });
  const settingsConnections = createRoute({
    getParentRoute: () => settings,
    path: "connections",
    component: () => <div>Connections page</div>,
  });

  return createRouter({
    routeTree: root.addChildren([
      chat.addChildren([
        studio.addChildren([studioIndex, studioExperts, studioSuites, studioSkills, studioMcp]),
        settings.addChildren([settingsExperts, settingsConnections]),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    disableGlobalCatchBoundary: true,
  });
}

describe("AI Studio domain", () => {
  it("keeps separate inline drafts across the shared Expert and Suite directory", async () => {
    using _state = setupShellState();
    fixture.studioV2 = true;
    fixture.expertsByEnv = {};
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/experts");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const sidebar = screen.getByRole("navigation", { name: "AI Studio" });
    await sidebar.getByRole("button", { name: "New expert" }).click();
    const title = screen.getByRole("textbox", { name: "Title", exact: true });
    await title.fill("UX reviewer");
    await expect
      .element(screen.getByRole("heading", { name: "Persona and instructions" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "Model and capabilities" }))
      .toBeVisible();
    expect(screen.container.querySelector("[data-studio-index]")).toBeNull();
    await sidebar.getByRole("button", { name: "New suite" }).click();
    const suite = screen.getByRole("textbox", { name: "Suite name" });
    await suite.fill("Design review");
    const search = sidebar.getByRole("searchbox", { name: "Search experts and suites" });
    await search.fill("UX");
    await expect
      .element(sidebar.getByRole("button", { name: /Design review/ }))
      .not.toBeInTheDocument();
    await sidebar.getByRole("button", { name: /UX reviewer/ }).click();
    await search.fill("");
    await expect.element(title).toHaveValue("UX reviewer");
    await screen.getByRole("button", { name: "Manage UX reviewer" }).click();
    await page.getByRole("menuitem", { name: "Edit details" }).click();
    await expect.element(title).toHaveFocus();
    await sidebar.getByRole("button", { name: /Design review/ }).click();
    await expect.element(suite).toHaveValue("Design review");
    await page.viewport(430, 820);
    await expect
      .element(screen.getByRole("button", { name: /Design review Unsaved draft/ }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Preview team configuration", exact: true }))
      .toBeVisible();
    expect(screen.container.scrollWidth).toBeLessThanOrEqual(430);
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("redirects /studio and legacy /settings/experts with replace and preserves environment across 2-group sidebar", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);

    const legacyRouter = createStudioRouter("/settings/experts?machine=env-2");
    await using legacyScreen = await render(<RouterProvider router={legacyRouter} />, {
      router: false,
    });
    await vi.waitFor(() => {
      expect(legacyRouter.state.location.pathname).toBe("/studio/experts");
      expect(legacyRouter.state.location.search).toEqual({ environment: "env-2" });
    });

    const studioNav = legacyScreen.getByRole("navigation", { name: "AI Studio" });
    await expect.element(studioNav).toBeVisible();
    expect(studioNav.element().textContent).toContain("Roles");
    expect(studioNav.element().textContent).toContain("Capabilities");
    await expect
      .element(legacyScreen.getByRole("heading", { name: "Remote Reviewer" }))
      .toBeVisible();

    for (const [label, expectedPath] of [
      ["Suites", "/studio/suites"],
      ["Skills", "/studio/skills"],
      ["MCP connections", "/studio/mcp"],
      ["Experts", "/studio/experts"],
    ] as const) {
      await userEvent.click(legacyScreen.getByRole("link", { name: label, exact: true }));
      await vi.waitFor(() => {
        expect(legacyRouter.state.location.pathname).toBe(expectedPath);
        expect(legacyRouter.state.location.search).toEqual({ environment: "env-2" });
      });
    }
  });

  it("updates an Expert icon using only the metadata revision", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    fixture.studioV2 = true;
    fixture.command.mockResolvedValue({ _tag: "Success", value: { expertId: "exp-1" } });
    const router = createStudioRouter("/studio/experts");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect
      .element(screen.getByRole("textbox", { name: "Title", exact: true }))
      .toHaveValue("Security Auditor");
    await userEvent.click(screen.getByRole("button", { name: "Change icon" }));
    await userEvent.click(screen.getByRole("button", { name: "Emoji" }));
    await userEvent.click(screen.getByRole("button", { name: "Idea" }));
    await userEvent.click(screen.getByRole("button", { name: "Save icon" }));
    await userEvent.click(screen.getByRole("button", { name: "Apply", exact: true }));
    await vi.waitFor(() => expect(fixture.command).toHaveBeenCalled());
    expect(fixture.command.mock.calls[0]?.[0].input).not.toHaveProperty("configuration");
    expect(fixture.command.mock.calls[0]?.[0]).toMatchObject({
      environmentId: ENV_1,
      input: {
        expertId: "exp-1",
        expectedMetadataRevision: 7,
        icon: { kind: "emoji", emoji: "💡" },
      },
    });
  });

  it("restores an archived Expert against the observed timestamp and revision", async () => {
    using _state = setupShellState();
    fixture.studioV2 = true;
    fixture.expertsByEnv[ENV_1] = fixture.expertsByEnv[ENV_1]!.map((item) => ({
      ...item,
      roleType: "specialist" as const,
      archived: true,
      archivedAt: UPDATED_AT,
    }));
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/experts");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await screen
      .getByRole("navigation", { name: "AI Studio" })
      .getByRole("button", { name: "Manage Security Auditor" })
      .click();
    await page.getByRole("menuitem", { name: "Restore" }).click();
    await vi.waitFor(() =>
      expect(fixture.command).toHaveBeenCalledWith({
        environmentId: ENV_1,
        input: {
          expertId: "exp-1",
          expectedRevision: 2,
          expectedArchivedAt: UPDATED_AT,
          archived: false,
        },
      }),
    );
  });

  it("loads historical configuration without its obsolete model", async () => {
    using _state = setupShellState();
    fixture.studioV2 = true;
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/experts");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await screen.getByRole("button", { name: "Version history" }).click();
    await screen.getByRole("button", { name: "Older" }).click();
    await screen.getByRole("button", { name: "Load as draft" }).click();
    await expect
      .element(screen.getByRole("textbox", { name: "Title", exact: true }))
      .toHaveValue("Earlier title");
    await expect
      .element(screen.getByText(/The saved model is unavailable/))
      .not.toBeInTheDocument();
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("does not offer writes to a read-only Studio user", async () => {
    using _state = setupShellState();
    fixture.studioV2 = true;
    fixture.canManage = false;
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/experts");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect
      .element(screen.getByRole("textbox", { name: "Title", exact: true }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Publish" })).not.toBeInTheDocument();
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("keeps Experts skill selection free of Archive skill actions while Skills owns archival", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/studio/experts"));
    await expect.element(screen.getByText("OWASP Checklist")).toBeVisible();
    await expect.element(screen.getByText("frozen at v1")).toBeVisible();
    // Only Expert archival is present on Experts; no Skill Archive button exists here.
    expect(screen.container.querySelectorAll("button")).not.toHaveLength(0);
    const archiveButtons = [...screen.container.querySelectorAll("button")].filter(
      (button) => button.textContent?.trim() === "Archive",
    );
    expect(archiveButtons).toHaveLength(0);

    await userEvent.click(screen.getByRole("link", { name: "Skills", exact: true }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/studio/skills"));
    await expect.element(screen.getByText("OWASP Checklist")).toBeVisible();
    const actions = screen.getByRole("combobox", { name: "Actions OWASP Checklist" });
    await expect.element(actions).toBeVisible();
    await actions.selectOptions("archive");
    await expect
      .element(page.getByRole("button", { name: "Remove projections and archive" }))
      .toBeVisible();
  });

  it("keeps imports in New skill and excludes active packages from history", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/skills");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByRole("button", { name: "OWASP Checklist" })).toBeVisible();
    const heading = screen.getByRole("heading", { name: "Skills", exact: true }).element();
    const header = heading.closest("main header");
    expect(header).not.toBeNull();
    expect(header?.contains(screen.getByRole("button", { name: "Add skill" }).element())).toBe(
      true,
    );
    const installed = screen.getByRole("button", { name: /Installed/ }).element();
    expect(header?.parentElement?.contains(installed)).toBe(true);
    expect(heading.getBoundingClientRect().bottom).toBeLessThan(
      installed.getBoundingClientRect().top,
    );
    expect(screen.container.querySelectorAll("table")).toHaveLength(1);
    expect(screen.container.querySelectorAll('input[type="file"]')).toHaveLength(0);
    await screen.getByRole("button", { name: "Add skill" }).click();
    await page.getByRole("menuitem", { name: "Portable skill bundle" }).click();
    await expect.element(page.getByLabelText("Linx skill bundle")).toBeVisible();
    await page.getByRole("button", { name: "Local directory" }).click();
    fixture.command.mockImplementationOnce(async () => {
      const existing = fixture.skillsByEnv[ENV_1]![0]!;
      fixture.skillsByEnv[ENV_1] = [
        existing,
        { ...existing, packageId: "skill-2", name: "Imported fixture" },
      ];
      return { _tag: "Success", value: {} };
    });
    await page.getByLabelText("Skill package directory").fill(" /fixture/skill ");
    await page.getByRole("button", { name: "Import", exact: true }).click();
    expect(fixture.command).toHaveBeenCalledWith({
      environmentId: ENV_1,
      input: { path: "/fixture/skill" },
    });
    await expect.element(screen.getByRole("button", { name: "Imported fixture" })).toBeVisible();
    await screen.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Package history" }).click();
    await expect.element(page.getByText("No matching skill packages.")).toBeVisible();
  });

  it("shows archived V2 packages only in history and keeps active rows out", async () => {
    using _state = setupShellState();
    fixture.studioV2 = true;
    const current = fixture.skillsByEnv[ENV_1]![0]!;
    fixture.skillsByEnv[ENV_1] = [
      current,
      { ...current, name: "Previous checklist", packageId: "previous", archived: true },
    ];
    const router = createStudioRouter("/studio/skills");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByRole("button", { name: current.name })).toBeVisible();
    await expect.element(screen.getByText("Previous checklist")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Package history" }).click();
    const history = page.getByRole("dialog");
    await expect.element(history.getByText("Previous checklist")).toBeVisible();
    await expect.element(history.getByText(current.name)).not.toBeInTheDocument();
    await expect.element(history.getByText("Archived")).toBeVisible();
  });

  it("remounts and wipes in-flight MCP bearer secret when switching Studio environments", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/mcp?environment=env-1");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await userEvent.click(screen.getByRole("button", { name: "New connection", exact: true }));
    await userEvent.click(screen.getByRole("combobox", { name: "Authentication" }));
    await userEvent.click(page.getByRole("option", { name: "Bearer token" }));
    const tokenInput = screen.getByLabelText("Bearer token");
    await tokenInput.fill("sk-secret-env-1");
    await expect.element(tokenInput).toHaveValue("sk-secret-env-1");

    await userEvent.click(screen.getByRole("combobox", { name: "AI Studio environment" }));
    await userEvent.click(page.getByRole("option", { name: "Remote Linux" }));
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/studio/mcp");
      expect(router.state.location.search).toEqual({ environment: "env-2" });
    });

    // Remounted subtree clears both the draft creation state and the unsaved secret.
    await expect.element(screen.getByText("No MCP connections yet")).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "New connection", exact: true }).first(),
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Authentication" }));
    await userEvent.click(page.getByRole("option", { name: "Bearer token" }));
    await expect.element(screen.getByLabelText("Bearer token")).toHaveValue("");
  });

  it("tests a saved MCP connection with its current authentication", async () => {
    using _state = setupShellState();
    fixture.studioV2 = true;
    using _restoreCapability = {
      [Symbol.dispose]: () => {
        fixture.studioV2 = false;
      },
    };
    await page.viewport(1280, 800);
    const endpoint = "http://127.0.0.1:4100/mcp";
    fixture.command.mockResolvedValue({ _tag: "Success", value: { endpoint, tools: [] } });
    const router = createStudioRouter("/studio/mcp");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect
      .element(screen.getByRole("combobox", { name: "Authentication" }))
      .toHaveTextContent("Keep current token");
    await expect.element(screen.getByLabelText("Bearer token")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Test", exact: true }));

    expect(fixture.command).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_1,
      input: { endpoint, authMode: "keep", connectionId: "mcp-1" },
    });
  });

  it("leaves a saved MCP token in place on servers that require a new token for testing", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/mcp");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect
      .element(screen.getByRole("combobox", { name: "Authentication" }))
      .toHaveTextContent("Keep current token");
    await screen.getByRole("button", { name: "Test", exact: true }).click();
    await expect
      .element(
        screen.getByText("This server requires an entered bearer token to test the connection."),
      )
      .toBeVisible();
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("keeps legacy Suite definitions read-only without management negotiation", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/suites");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect
      .element(screen.getByRole("button", { name: "New suite", exact: true }).first())
      .toBeDisabled();
    expect(fixture.command).not.toHaveBeenCalled();
  });

  it("blocks silent fallback on an offline target environment until the user explicitly switches", async () => {
    using _state = setupShellState();
    await page.viewport(1280, 800);
    const router = createStudioRouter("/studio/experts?environment=env-offline");
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByText("Environment disconnected")).toBeVisible();
    expect(router.state.location.search).toEqual({ environment: "env-offline" });
    await expect
      .element(screen.getByRole("button", { name: "New expert" }))
      .not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Switch to Primary Mac" }));
    await vi.waitFor(() => {
      expect(router.state.location.search).toEqual({ environment: "env-1" });
    });
    await expect.element(screen.getByRole("heading", { name: "Security Auditor" })).toBeVisible();
  });

  it("stacks Master-Detail vertically below 700px container width and side-by-side above 700px", async () => {
    using _state = setupShellState();
    const router = createStudioRouter("/studio/experts?environment=env-1");
    await page.viewport(1280, 800);
    await using screen = await render(<RouterProvider router={router} />, { router: false });

    await expect.element(screen.getByRole("heading", { name: "Experts" })).toBeVisible();
    await vi.waitFor(() => {
      const indexEl = screen.container.querySelector<HTMLElement>("[data-studio-index]");
      const editorEl = screen.container.querySelector<HTMLElement>("[data-studio-editor]");
      expect(indexEl).not.toBeNull();
      expect(editorEl).not.toBeNull();
      const indexRect = indexEl!.getBoundingClientRect();
      const editorRect = editorEl!.getBoundingClientRect();
      expect(editorRect.left).toBeGreaterThanOrEqual(indexRect.right - 1);
      expect(Math.abs(indexRect.top - editorRect.top)).toBeLessThan(2);
    });

    await page.viewport(840, 800);
    await vi.waitFor(() => {
      const indexEl = screen.container.querySelector<HTMLElement>("[data-studio-index]")!;
      const editorEl = screen.container.querySelector<HTMLElement>("[data-studio-editor]")!;
      const indexRect = indexEl.getBoundingClientRect();
      const editorRect = editorEl.getBoundingClientRect();
      expect(editorRect.top).toBeGreaterThanOrEqual(indexRect.bottom - 1);
      expect(Math.abs(indexRect.left - editorRect.left)).toBeLessThan(2);
    });
  });
});
