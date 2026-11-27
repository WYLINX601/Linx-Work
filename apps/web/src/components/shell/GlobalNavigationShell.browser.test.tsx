import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useCommitOnBlur } from "../../hooks/useCommitOnBlur";
import { startWorkspaceFocus, workspaceAreaProps } from "../../lib/workspaceFocus";
import { Route as SettingsRoute } from "../../routes/_chat.settings";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { UsagePage } from "../usage/UsagePage";
import { domainRouteMemory } from "./domainRouteMemory";

// Thread data requires live environments; the shell, rail and Settings/Usage hosts stay real.
vi.mock(import("../Sidebar"), () => ({
  default: (() => <button type="button">Thread row</button>) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
        { key: "f6", command: "workspace.focusNext" },
        { key: "shift+f6", command: "workspace.focusPrevious" },
      ]),
    ),
  };
});

function setup(open = true) {
  const keys = ["chat_thread_sidebar_open", "chat_thread_sidebar_width"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, JSON.stringify(open));
  localStorage.removeItem(keys[1]!);
  domainRouteMemory.clear();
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

function FixturePage() {
  const pathname = useLocation({ select: (location) => location.pathname });
  return (
    <main {...workspaceAreaProps("conversation", 1, "Conversation")} className="min-h-0 flex-1">
      <button type="button">Main content</button>
      <output aria-label="Current route">{pathname}</output>
    </main>
  );
}

function shellRouter(path = "/", onCommit: (value: string) => void = () => {}) {
  const root = createRootRoute({
    component: () => (
      <AppSidebarLayout>
        <Outlet />
      </AppSidebarLayout>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const settings = createRoute({
    getParentRoute: () => chat,
    path: "settings",
    component: SettingsRoute.options.component!,
    validateSearch: SettingsRoute.options.validateSearch,
  });
  function SettingsField() {
    return <input aria-label="Instructions" {...useCommitOnBlur("", onCommit)} />;
  }
  const general = createRoute({
    getParentRoute: () => settings,
    path: "general",
    component: SettingsField,
  });
  return createRouter({
    routeTree: root.addChildren([
      chat.addChildren([
        ...[
          "/",
          "projects",
          "pull-requests",
          "issues",
          "workflows",
          "studio/experts",
          "studio/skills",
        ].map((path) => createRoute({ getParentRoute: () => chat, path, component: FixturePage })),
        settings.addChildren([general]),
        createRoute({ getParentRoute: () => chat, path: "usage", component: UsagePage }),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
    disableGlobalCatchBoundary: true,
  });
}

describe("global navigation shell", () => {
  it.each([1280, 768])(
    "fits the %i × 800 desktop viewport without document overflow",
    async (width) => {
      using _state = setup();
      await page.viewport(width, 800);
      await using screen = await render(
        <AppSidebarLayout>
          <FixturePage />
        </AppSidebarLayout>,
      );
      const titlebar = screen.container.querySelector<HTMLElement>(
        '[data-slot="window-titlebar"]',
      )!;
      const rail = screen.getByRole("navigation", { name: "Primary navigation" }).element();
      const sidebar = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-gap"]')!;
      const stage = screen.container.querySelector<HTMLElement>('[data-slot="main-stage"]')!;

      await vi.waitFor(() => {
        expect(titlebar.getBoundingClientRect().height).toBe(40);
        expect(rail.getBoundingClientRect().width).toBe(48);
        expect(stage.getBoundingClientRect().top).toBe(40);
        expect(stage.getBoundingClientRect().bottom).toBe(800);
        expect(stage.getBoundingClientRect().right).toBe(width);
        const widthLoss = width - sidebar.getBoundingClientRect().width - stage.clientWidth;
        expect(widthLoss).toBeGreaterThanOrEqual(48);
        expect(widthLoss).toBeLessThanOrEqual(56);
        expect(document.documentElement.scrollWidth).toBe(width);
        expect(document.documentElement.scrollHeight).toBe(800);
      });
      await userEvent.click(screen.getByRole("button", { name: "Toggle main sidebar" }));
      await vi.waitFor(() => expect(stage.getBoundingClientRect().left).toBe(48));
      expect(getComputedStyle(stage).borderTopLeftRadius).not.toBe("0px");
    },
  );

  it.each([true, false])(
    "hides Usage transiently and restores the %s sidebar preference",
    async (open) => {
      using _state = setup(open);
      using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      await page.viewport(1280, 800);
      await using screen = await render(
        <AppSidebarLayout>
          <FixturePage />
        </AppSidebarLayout>,
      );
      const persisted = localStorage.getItem("chat_thread_sidebar_open");
      await screen.router!.navigate({ href: "/usage" });
      await expect
        .element(screen.getByRole("button", { name: "Sidebar is unavailable in Usage" }))
        .toBeDisabled();
      expect(screen.container.querySelector('[data-slot="sidebar"]')).toBeNull();
      await userEvent.keyboard("{Control>}b{/Control}");
      expect(localStorage.getItem("chat_thread_sidebar_open")).toBe(persisted);
      await screen.router!.navigate({ href: "/" });
      await expect
        .element(screen.getByRole("button", { name: "Toggle main sidebar" }))
        .toBeEnabled();
      expect(screen.container.querySelector('[data-slot="sidebar-wrapper"]')).toHaveAttribute(
        "data-sidebar-state",
        open ? "expanded" : "collapsed",
      );
    },
  );

  it("cycles F6 through rail, context sidebar and content once and leaves Tasks open on Escape", async () => {
    using _state = setup();
    await page.viewport(1280, 800);
    await using screen = await render(
      <AppSidebarLayout>
        <FixturePage />
      </AppSidebarLayout>,
      { router: "/pull-requests" },
    );
    using _focus = { [Symbol.dispose]: startWorkspaceFocus(screen.router!) };
    await userEvent.click(screen.getByRole("button", { name: "Main content" }));
    const focusedArea = () =>
      document.activeElement?.closest("[data-workspace-area]")?.getAttribute("data-workspace-area");
    await userEvent.keyboard("{F6}");
    expect(focusedArea()).toBe("global-nav-rail");
    await userEvent.keyboard("{F6}");
    expect(focusedArea()).toBe("sidebar");
    await userEvent.keyboard("{F6}");
    expect(focusedArea()).toBe("conversation");
    await userEvent.keyboard("{Shift>}{F6}{/Shift}");
    expect(focusedArea()).toBe("sidebar");
    await userEvent.keyboard("{Escape}");
    expect(screen.router!.state.location.pathname).toBe("/pull-requests");
  });

  it("switches domains with one active rail item and restores a visited Studio page", async () => {
    using _state = setup();
    await page.viewport(1280, 800);
    const router = shellRouter();
    // The fixture route tree registers future domain routes and the real Settings/Usage hosts.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    const rail = screen.getByRole("navigation", { name: "Primary navigation" });
    for (const [name, path] of [
      ["Projects", "/projects"],
      ["Tasks", "/pull-requests"],
      ["AI Studio", "/studio/experts"],
      ["Usage", "/usage"],
      ["Settings", "/settings/general"],
      ["Home", "/"],
    ] as const) {
      await userEvent.click(rail.getByRole("button", { name: new RegExp(name) }));
      await vi.waitFor(() => expect(router.state.location.pathname).toBe(path));
      expect(rail.element().querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    }
    await router.navigate({ href: "/studio/skills" });
    await vi.waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe("/studio/skills"));
    await userEvent.click(rail.getByRole("button", { name: "Projects", exact: true }));
    await userEvent.click(rail.getByRole("button", { name: "AI Studio", exact: true }));
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/studio/skills"));
    await router.navigate({ href: "/workflows" });
    await vi.waitFor(() =>
      expect(rail.element().querySelectorAll('[aria-current="page"]')).toHaveLength(0),
    );
  });

  it.each([1280, 767])("uses inline desktop hosts and mobile modals at %i px", async (width) => {
    using _state = setup();
    await page.viewport(width, 800);
    const onCommit = vi.fn();
    const router = shellRouter("/settings/general", onCommit);
    // Route.useSearch requires the actual Settings route ID in this fixture tree.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(page.getByRole("textbox", { name: "Instructions" })).toBeVisible();
    if (width >= 768) {
      expect(document.querySelector("[data-app-modal]")).toBeNull();
      expect(screen.container.querySelectorAll('[data-workspace-area="sidebar"]')).toHaveLength(1);
      expect(screen.container.querySelector('[data-workspace-area="settings-nav"]')).toBeNull();
    } else {
      await expect
        .element(page.getByRole("dialog", { name: "Settings", exact: true }))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: /Close/ })).toBeVisible();
      expect(screen.container.querySelector('[data-slot="window-titlebar"]')).toBeNull();
    }
    await page.getByRole("textbox", { name: "Instructions" }).fill("Keep titles short");
    await router.navigate({ href: "/usage" });
    expect(onCommit).toHaveBeenCalledWith("Keep titles short");
    if (width >= 768) {
      expect(document.querySelector("[data-app-modal]")).toBeNull();
      await expect
        .element(screen.getByRole("region", { name: "Usage", exact: true }))
        .toBeVisible();
    } else {
      await expect.element(page.getByRole("dialog", { name: "Usage", exact: true })).toBeVisible();
      await expect.element(page.getByRole("button", { name: /Close/ })).toBeVisible();
    }
  });

  it("leaves welcome without desktop chrome", async () => {
    using _state = setup();
    await page.viewport(1280, 800);
    await using screen = await render(
      <AppSidebarLayout showSidebar={false}>
        <FixturePage />
      </AppSidebarLayout>,
      { router: "/welcome" },
    );
    expect(screen.container.querySelector('[data-shell-chrome="none"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-slot="window-titlebar"]')).toBeNull();
    await expect
      .element(screen.getByRole("navigation", { name: "Primary navigation" }))
      .not.toBeInTheDocument();
  });
});
