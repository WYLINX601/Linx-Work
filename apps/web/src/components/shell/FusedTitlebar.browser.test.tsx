import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { Context } from "effect";
import { useId } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { RightPanelTabs } from "~/components/RightPanelTabs";
import { TitlebarSlotProvider, useTitlebarSlotHost } from "~/components/shell/TitlebarSlotContext";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import type { ShortcutMatchContext } from "~/keybindings";
import { isPreviewFocused } from "~/lib/previewFocus";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import { act, render } from "../../../test/render";
import {
  ENVIRONMENT_ID,
  type FakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const noop = () => {};

function setupClientDefaults() {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    [Symbol.dispose]() {
      document.documentElement.classList.remove("wco");
      document.documentElement.style.removeProperty("--workspace-native-controls-inset");
      localStorage.clear();
    },
  };
}

function collectStyleRules(ruleList: CSSRuleList): CSSStyleRule[] {
  const result: CSSStyleRule[] = [];
  for (const rule of ruleList) {
    if ("selectorText" in rule && typeof rule.selectorText === "string") {
      result.push(rule as CSSStyleRule);
    }
    if ("cssRules" in rule && rule.cssRules) {
      result.push(...collectStyleRules(rule.cssRules as CSSRuleList));
    }
  }
  return result;
}

function TitlebarRightSlotProbe() {
  const slotHost = useTitlebarSlotHost();
  return <div ref={slotHost?.slotRefs.right} data-testid="titlebar-right-probe" />;
}

function InlineFallbackInsideProvider(props: { shortcutCtx: ShortcutMatchContext }) {
  const ownerId = useId();
  return (
    <TitlebarSlotProvider>
      <TitlebarRightSlotProbe />
      <RightPanelTabs
        mode="inline"
        geometryOwnerId={ownerId}
        open
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        getShortcutContext={() => props.shortcutCtx}
        surfaces={[{ id: "files", kind: "files" }]}
        environmentId={null}
        activeSurfaceId="files"
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        desktopByTabId={{}}
        terminalLabelsById={new Map()}
        onActivate={noop}
        onCloseSurface={noop}
        onCloseOtherSurfaces={noop}
        onCloseSurfacesToRight={noop}
        onCloseAllSurfaces={noop}
        onCloseSelectedSurfaces={noop}
        onCopyFilePath={noop}
        onAddBrowser={noop}
        onAddBrowserInProfile={noop}
        onAddTerminal={noop}
        onAddDiff={noop}
        onAddFiles={noop}
        onAddPullRequest={noop}
        onAddPullRequests={noop}
        onAddDevice={noop}
        browserAvailable={false}
        terminalAvailable={false}
        diffAvailable={false}
        filesAvailable
        pullRequestAvailable={false}
        pullRequestsAvailable={false}
        deviceAvailable={false}
      >
        <div>Provider inline surface</div>
      </RightPanelTabs>
    </TitlebarSlotProvider>
  );
}

function getAppRegion(element: Element): string {
  const computed = getComputedStyle(element);
  return (
    computed.getPropertyValue("-webkit-app-region") ||
    computed.getPropertyValue("app-region") ||
    ""
  ).trim();
}

function supportsAppRegionStyle(): boolean {
  const probe = document.createElement("div");
  probe.style.setProperty("-webkit-app-region", "drag");
  document.body.append(probe);
  try {
    return getAppRegion(probe) === "drag";
  } finally {
    probe.remove();
  }
}

function expectDividerAlignedWithPanel(tolerancePx = 1) {
  const divider = document.querySelector<HTMLElement>('[data-slot="titlebar-split-divider"]');
  const panel = document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]');
  expect(divider).not.toBeNull();
  expect(panel).not.toBeNull();
  const dividerRect = divider!.getBoundingClientRect();
  const panelRect = panel!.getBoundingClientRect();
  expect(Math.abs(dividerRect.left - panelRect.left)).toBeLessThanOrEqual(tolerancePx);
}

describe("Fused titlebar portal slot", () => {
  it("TB-01: fuses desktop titlebar at 40px, aligns split divider, and keeps popover anchor valid when closed or maximized", async () => {
    const thread = threadWithHistory("fused-tb01", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().open(ref, "files");

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
    await expect.element(editor).toBeVisible();

    const titlebar = document.querySelector<HTMLElement>('[data-slot="window-titlebar"]');
    expect(titlebar).not.toBeNull();
    expect(titlebar!.getBoundingClientRect().height).toBe(40);
    expect(document.querySelector("[data-chat-header]")).toBeNull();

    const topFade = document.querySelector<HTMLElement>("[data-fused-chat-top-fade]");
    expect(topFade).not.toBeNull();
    expect(topFade!.getBoundingClientRect().height).toBe(18);

    const rightSlot = document.querySelector<HTMLElement>('[data-slot="titlebar-right-slot"]');
    expect(rightSlot).not.toBeNull();
    expect(rightSlot!.hasAttribute("inert")).toBe(false);
    expect(rightSlot!.querySelector("[data-right-panel-tabbar-fused]")).not.toBeNull();
    const pillTab = rightSlot!.querySelector<HTMLElement>(
      '[data-pill-tab][data-active-tab="true"]',
    );
    expect(pillTab).not.toBeNull();
    expect(pillTab!.getBoundingClientRect().height).toBe(28);
    expect(rightSlot!.querySelector('[role="tab"]')).toBeNull();
    expect(rightSlot!.querySelector('[role="tablist"]')).toBeNull();

    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });

    const mainSlot = document.querySelector<HTMLElement>('[data-slot="titlebar-main-slot"]');
    expect(mainSlot).not.toBeNull();
    const threadDetailsToggle = mainSlot!.querySelector<HTMLButtonElement>(
      "[data-thread-panel-toggle] button",
    );
    expect(threadDetailsToggle).not.toBeNull();
    await userEvent.click(threadDetailsToggle!);
    const popoverOpenSplit = document.querySelector<HTMLElement>(
      '[data-thread-details-panel="popover"]',
    );
    expect(popoverOpenSplit).not.toBeNull();
    expect(popoverOpenSplit!.getBoundingClientRect().top).toBeGreaterThanOrEqual(40);
    await act(() => {
      useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", false);
    });

    // Closing the right panel removes the divider while retaining controls in controlsSlot.
    const panelToggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
    await panelToggle.click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="titlebar-split-divider"]')).toBeNull();
    });
    expect(rightSlot!.hasAttribute("inert")).toBe(true);
    const controlsSlot = document.querySelector<HTMLElement>(
      '[data-slot="titlebar-controls-slot"]',
    );
    expect(controlsSlot?.querySelector("[data-right-panel-toggle]")).not.toBeNull();
    expect(mainSlot!.querySelector("[data-thread-panel-toggle]")).toBeNull();

    const closedDetailsToggle = controlsSlot?.querySelector<HTMLButtonElement>(
      "[data-thread-panel-toggle] button",
    );
    expect(closedDetailsToggle).not.toBeNull();
    // With the right panel closed at desktop width, Thread Details shows inline below the titlebar.
    const detailsWhenClosed = document.querySelector<HTMLElement>(
      '[data-thread-details-panel="inline"]',
    );
    expect(detailsWhenClosed).not.toBeNull();
    expect(detailsWhenClosed!.getBoundingClientRect().top).toBeGreaterThanOrEqual(40);
    await userEvent.click(closedDetailsToggle!);
    expect(document.querySelector("[data-thread-details-panel]")).toBeNull();
    await userEvent.click(closedDetailsToggle!);
    expect(document.querySelector('[data-thread-details-panel="inline"]')).not.toBeNull();

    // Maximizing hides + inerts mainSlot, expands rightSlotTrack, and rebinds popover anchor.
    await panelToggle.click();
    const maximizeButton = page.getByRole("button", { name: "Maximize panel", exact: true });
    await expect.element(maximizeButton).toBeVisible();
    await maximizeButton.click();

    await vi.waitFor(() => {
      expect(mainSlot!.hasAttribute("inert")).toBe(true);
      expect(getComputedStyle(mainSlot!).display).toBe("none");
    });
    expect(document.querySelector('[data-slot="titlebar-split-divider"]')).toBeNull();
    const rightTrack = document.querySelector<HTMLElement>('[data-slot="titlebar-right-track"]');
    expect(rightTrack).not.toBeNull();
    expect(rightTrack!.getBoundingClientRect().width).toBeGreaterThan(
      document
        .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
        .getBoundingClientRect().width / 2,
    );
    expect(controlsSlot?.getBoundingClientRect().right).toBeLessThanOrEqual(
      titlebar!.getBoundingClientRect().right + 1,
    );

    await act(() => {
      useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", true);
    });
    await vi.waitFor(() => {
      const popoverMax = document.querySelector<HTMLElement>(
        '[data-thread-details-panel="popover"]',
      );
      expect(popoverMax).not.toBeNull();
      expect(popoverMax!.getBoundingClientRect().top).toBeGreaterThanOrEqual(40);
    });
  });

  it("TB-02: syncs divider geometry across live drag, cancelled drag, sidebar collapse/expand, and WCO inset", async () => {
    const thread = threadWithHistory("fused-tb02", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().open(ref, "files");

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
    await expect.element(editor).toBeVisible();
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });

    // Leaf-only geometry contract: SidebarProvider never carries --right-panel-width.
    const sidebarWrapper = document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]');
    expect(sidebarWrapper?.style.getPropertyValue("--right-panel-width")).toBe("");

    const handle = document.querySelector<HTMLElement>(
      '[data-preview-panel-mode="inline"] [role="separator"]',
    );
    expect(handle).not.toBeNull();
    // Synthetic PointerEvents have no active browser pointer to capture.
    using _capture = vi
      .spyOn(HTMLElement.prototype, "setPointerCapture")
      .mockImplementation(() => {});
    const rail = document.querySelector<HTMLElement>('[data-slot="sidebar-rail"]')!;
    const gap = document.querySelector<HTMLElement>('[data-slot="sidebar-gap"]')!;
    const main = document.querySelector<HTMLElement>('[data-slot="titlebar-main-slot"]')!;
    const edge = () => gap.getBoundingClientRect().right;
    const expectAligned = () =>
      expect(Math.abs(main.getBoundingClientRect().left - edge())).toBeLessThan(1);
    const originalEdge = edge();
    expectAligned();
    const dragSidebar = (type: string, clientX: number) =>
      rail.dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 8, clientX }),
      );
    dragSidebar("pointerdown", originalEdge);
    dragSidebar("pointermove", originalEdge + 36);
    await vi.waitFor(() => {
      expect(edge()).toBeGreaterThan(originalEdge + 20);
      expectAligned();
    });
    dragSidebar("pointerup", originalEdge + 36);
    await vi.waitFor(() => {
      expect(edge()).toBeCloseTo(originalEdge + 36);
      expectAligned();
    });
    dragSidebar("pointerdown", edge());
    dragSidebar("pointermove", originalEdge);
    dragSidebar("pointerup", originalEdge);
    await vi.waitFor(() => {
      expect(edge()).toBeCloseTo(originalEdge);
      expectAligned();
    });

    const initialPanelLeft = document
      .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
      .getBoundingClientRect().left;
    const startX = handle!.getBoundingClientRect().left + 2;

    handle!.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: startX,
      }),
    );
    handle!.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: startX - 90,
      }),
    );

    await vi.waitFor(() => {
      const currentLeft = document
        .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
        .getBoundingClientRect().left;
      expect(currentLeft).toBeLessThan(initialPanelLeft - 40);
      expectDividerAlignedWithPanel(1);
    });

    handle!.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: startX - 90,
      }),
    );
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });

    // Cancelled drag genuinely moves during pointermove, then rolls back width & skips persistence on pointercancel.
    const committedLeft = document
      .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
      .getBoundingClientRect().left;
    const storedBeforeCancel = localStorage.getItem("t3code:preview-panel-width");
    const handleAfter = document.querySelector<HTMLElement>(
      '[data-preview-panel-mode="inline"] [role="separator"]',
    )!;
    const restartX = handleAfter.getBoundingClientRect().left + 2;
    handleAfter.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        clientX: restartX,
      }),
    );
    handleAfter.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        clientX: restartX + 80,
      }),
    );
    await vi.waitFor(() => {
      const movedLeft = document
        .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
        .getBoundingClientRect().left;
      expect(movedLeft).toBeGreaterThan(committedLeft + 30);
      expectDividerAlignedWithPanel(1);
    });
    handleAfter.dispatchEvent(
      new PointerEvent("pointercancel", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 2,
        clientX: restartX + 80,
      }),
    );
    await vi.waitFor(() => {
      const restoredLeft = document
        .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
        .getBoundingClientRect().left;
      expect(Math.abs(restoredLeft - committedLeft)).toBeLessThanOrEqual(1);
      expectDividerAlignedWithPanel(1);
    });
    expect(localStorage.getItem("t3code:preview-panel-width")).toBe(storedBeforeCancel);

    // Left sidebar collapse & expand keeps right-side divider alignment unaffected.
    const sidebarToggle = page.getByRole("button", { name: "Toggle main sidebar", exact: true });
    await sidebarToggle.click();
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });
    await sidebarToggle.click();
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });

    // Widening the left sidebar clamps the right panel narrower and keeps the split divider aligned <= 1px.
    const preClampWidth = document
      .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
      .getBoundingClientRect().width;
    const sidebarRail = document.querySelector<HTMLElement>('[data-sidebar="rail"]');
    expect(sidebarRail).not.toBeNull();
    const railX = sidebarRail!.getBoundingClientRect().left;
    const railY = sidebarRail!.getBoundingClientRect().top + 20;
    sidebarRail!.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 3,
        clientX: railX,
        clientY: railY,
      }),
    );
    sidebarRail!.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 3,
        clientX: railX + 240,
        clientY: railY,
      }),
    );
    sidebarRail!.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 3,
        clientX: railX + 240,
        clientY: railY,
      }),
    );
    await vi.waitFor(() => {
      const clampedWidth = document
        .querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!
        .getBoundingClientRect().width;
      expect(clampedWidth).toBeLessThan(preClampWidth - 10);
      expectDividerAlignedWithPanel(1);
    });

    // Windows Controls Overlay inset shifts controlsSlot while divider stays aligned with panel border.
    const controlsBefore = document
      .querySelector<HTMLElement>('[data-slot="titlebar-controls-slot"]')!
      .getBoundingClientRect().width;
    document.documentElement.classList.add("wco");
    document.documentElement.style.setProperty("--workspace-native-controls-inset", "144px");
    await vi.waitFor(() => {
      const controlsAfter = document
        .querySelector<HTMLElement>('[data-slot="titlebar-controls-slot"]')!
        .getBoundingClientRect().width;
      expect(controlsAfter).toBeGreaterThan(controlsBefore + 40);
      expectDividerAlignedWithPanel(1);
    });
  });

  it("TB-03: releases LIFO slot and geometry ownership in background/hidden views and embedded side chats", async () => {
    const mainThread = threadWithHistory("fused-tb03-main", 2);
    const sideThread = {
      ...threadWithHistory("fused-tb03-side", 1),
      sideChatOf: mainThread.id,
      olderSettled: true as const,
    };
    const mainRef = scopeThreadRef(ENVIRONMENT_ID, mainThread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([mainThread, sideThread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().openThread(mainRef, sideThread.id);

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${mainThread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const sideEditor = screen.getByRole("textbox", {
      name: `Message ${sideThread.title}`,
      exact: true,
    });
    await expect.element(sideEditor).toBeVisible();

    const mainSlot = document.querySelector<HTMLElement>('[data-slot="titlebar-main-slot"]')!;
    const rightSlot = document.querySelector<HTMLElement>('[data-slot="titlebar-right-slot"]')!;
    expect(mainSlot.textContent).toContain(mainThread.title);
    expect(mainSlot.textContent).not.toContain(sideThread.title);
    expect(rightSlot.querySelectorAll("[data-right-panel-tabbar-fused]")).toHaveLength(1);
    expect(document.querySelectorAll('[data-slot="titlebar-split-divider"]')).toHaveLength(1);

    // Navigating to Settings puts the thread route into background/hidden state and releases
    // the chat's slots cleanly; Settings' own header then fuses into the same main slot.
    await act(() => router.navigate({ to: "/settings/general" }));
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="titlebar-split-divider"]')).toBeNull();
      expect(document.querySelector("[data-right-panel-tabbar-fused]")).toBeNull();
    });
    const rightTrack = document.querySelector<HTMLElement>('[data-slot="titlebar-right-track"]')!;
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("0px");
    expect(mainSlot.querySelector("[data-chat-header]")).toBeNull();
    expect(mainSlot.textContent).not.toContain(mainThread.title);
    expect(mainSlot.children).toHaveLength(1);

    // Returning to the active thread restores single-owner fused titlebar without duplicates.
    await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${mainThread.id}` }));
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-slot="titlebar-split-divider"]')).toHaveLength(1);
      expect(rightSlot.querySelectorAll("[data-right-panel-tabbar-fused]")).toHaveLength(1);
    });
    expect(mainSlot.textContent).toContain(mainThread.title);
  });

  it("TB-04: preserves non-fused mobile/sheet breakpoints, standalone PR/Issues pages, and shell-less RightPanelTabs", async () => {
    const thread = threadWithHistory("fused-tb04", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(390, 844);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().close(ref);

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const expandComposer = screen.getByRole("button", { name: "Expand composer", exact: true });
    await expect.element(expandComposer).toBeVisible();

    expect(document.querySelector('[data-slot="window-titlebar"]')).toBeNull();
    expect(document.querySelector("[data-chat-header]")).not.toBeNull();

    // Sheet breakpoint (768..980px): WindowTitlebar fuses ChatHeader; closed keeps 1 controls group in titlebar, open moves toggle into sheet.
    await page.viewport(850, 800);
    await vi.waitFor(() => {
      const titlebar = document.querySelector<HTMLElement>('[data-slot="window-titlebar"]');
      expect(titlebar).not.toBeNull();
      expect(getComputedStyle(titlebar!).display).toBe("flex");
      expect(document.querySelectorAll("[data-workspace-titlebar-controls]")).toHaveLength(1);
    });
    await act(() => {
      useRightPanelStore.getState().open(ref, "files");
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-preview-panel-mode="sheet"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="titlebar-controls-slot"]')?.children.length).toBe(
        0,
      );
    });
    expect(document.querySelector('[data-slot="titlebar-split-divider"]')).toBeNull();
    expect(document.querySelector("[data-right-panel-tabbar-fused]")).toBeNull();
    expect(document.querySelector("[data-right-panel-tabbar]")).not.toBeNull();
    expect(document.querySelectorAll("[data-workspace-titlebar-controls]")).toHaveLength(0);
    expect(document.querySelectorAll("[data-right-panel-toggle]")).toHaveLength(1);

    // Standalone non-thread pages (/pull-requests) fuse into the one 40px bar on desktop.
    await page.viewport(1400, 900);
    await act(() =>
      router.navigate({ to: "/pull-requests", search: { involvement: "all", state: "open" } }),
    );
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="titlebar-main-slot"]')?.children.length).toBe(1);
    });
    expect(document.querySelectorAll("[data-workspace-area='pull-requests']")).toHaveLength(1);
    expect(document.querySelector('[data-slot="titlebar-main-slot"]')?.textContent).toContain(
      "Pull requests",
    );
    // No 52px page header survives underneath the fused one.
    expect(document.querySelectorAll("[data-workspace-area='pull-requests'] header")).toHaveLength(
      0,
    );

    // RightPanelTabs without titlebarMode="fused" inside TitlebarSlotProvider falls back inline and leaves rightSlot empty.
    const shortcutCtx: ShortcutMatchContext = {
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    };
    await using insideProvider = await render(
      <InlineFallbackInsideProvider shortcutCtx={shortcutCtx} />,
    );
    await expect.element(insideProvider.getByText("Provider inline surface")).toBeVisible();
    expect(insideProvider.container.querySelector("[data-right-panel-tabbar]")).not.toBeNull();
    expect(insideProvider.container.querySelector("[data-right-panel-tabbar-fused]")).toBeNull();
    expect(insideProvider.getByTestId("titlebar-right-probe").element().children.length).toBe(0);

    // Standalone RightPanelTabs outside SidebarProvider & TitlebarSlotProvider falls back inline safely.
    await using standalone = await render(
      <RightPanelTabs
        mode="inline"
        titlebarMode="fused"
        open
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        getShortcutContext={() => shortcutCtx}
        surfaces={[{ id: "files", kind: "files" }]}
        environmentId={null}
        activeSurfaceId="files"
        pendingSurfaceIds={new Set()}
        previewSessions={{}}
        desktopByTabId={{}}
        terminalLabelsById={new Map()}
        onActivate={noop}
        onCloseSurface={noop}
        onCloseOtherSurfaces={noop}
        onCloseSurfacesToRight={noop}
        onCloseAllSurfaces={noop}
        onCloseSelectedSurfaces={noop}
        onCopyFilePath={noop}
        onAddBrowser={noop}
        onAddBrowserInProfile={noop}
        onAddTerminal={noop}
        onAddDiff={noop}
        onAddFiles={noop}
        onAddPullRequest={noop}
        onAddPullRequests={noop}
        onAddDevice={noop}
        browserAvailable={false}
        terminalAvailable={false}
        diffAvailable={false}
        filesAvailable
        pullRequestAvailable={false}
        pullRequestsAvailable={false}
        deviceAvailable={false}
      >
        <div>Standalone surface</div>
      </RightPanelTabs>,
    );
    await expect.element(standalone.getByText("Standalone surface")).toBeVisible();
    expect(standalone.container.querySelector("[data-right-panel-tabbar]")).not.toBeNull();
    expect(standalone.container.querySelector("[data-right-panel-tabbar-fused]")).toBeNull();
  });

  it("TB-05: supports cross-tree focus return and F6 cycling across mainSlot and rightSlot proxies", async () => {
    const thread = threadWithHistory("fused-tb05", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().close(ref);

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };

    const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
    await expect.element(editor).toBeVisible();
    await userEvent.click(editor);
    await expect.element(editor).toHaveFocus();

    // Direct composer -> PillTab -> close (without ever focusing panelHost) preserves composer as origin.
    await userEvent.click(editor);
    await expect.element(editor).toHaveFocus();
    await act(() => {
      useRightPanelStore.getState().open(ref, "files");
    });
    const directTabButton = await vi.waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        '[data-slot="titlebar-right-slot"] [data-pill-tab] button:not([aria-label^="Close"])',
      );
      expect(btn).not.toBeNull();
      return btn!;
    });
    await userEvent.click(directTabButton);
    await expect.element(directTabButton).toHaveFocus();
    expect(isPreviewFocused()).toBe(true);

    await act(() => {
      useRightPanelStore.getState().close(ref);
    });
    await expect.element(editor).toHaveFocus();

    // Opening panel, moving focus to PillTab -> panel content -> close returns focus to composer.
    await act(() => {
      useRightPanelStore.getState().open(ref, "files");
    });
    const pillTab = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-slot="titlebar-right-slot"] [data-pill-tab]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    const panelHost = document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!;
    panelHost.tabIndex = -1;
    await act(() => panelHost.focus());
    const tabButton = pillTab.querySelector<HTMLButtonElement>("button:not([aria-label^='Close'])");
    expect(tabButton).not.toBeNull();
    await userEvent.click(tabButton!);
    await expect.element(tabButton!).toHaveFocus();
    expect(isPreviewFocused()).toBe(true);

    await act(() => panelHost.focus());
    await expect.element(panelHost).toHaveFocus();

    await act(() => {
      useRightPanelStore.getState().close(ref);
    });
    await expect.element(editor).toHaveFocus();

    // Controls slot proxy when panel is CLOSED (`conversation` proxy): F6 -> composer, Shift+F6 -> sidebar.
    const controlsToggleClosed = document.querySelector<HTMLButtonElement>(
      '[data-slot="titlebar-controls-slot"] [data-right-panel-toggle]',
    )!;
    await act(() => controlsToggleClosed.focus());
    await userEvent.keyboard("{F6}");
    await vi.waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.closest('[data-workspace-area="composer"]')).not.toBeNull();
    });
    await act(() => controlsToggleClosed.focus());
    await userEvent.keyboard("{Shift>}{F6}{/Shift}");
    await vi.waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.closest('[data-workspace-area="sidebar"]')).not.toBeNull();
    });

    // Re-open panel: F6 / Shift+F6 from PillTab, ThreadDetailsToggle, and controlsSlot (`panel` proxy) cycle cleanly.
    await act(() => {
      useRightPanelStore.getState().open(ref, "files");
    });
    const reopenedTabBtn = await vi.waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        '[data-slot="titlebar-right-slot"] [data-pill-tab] button:not([aria-label^="Close"])',
      );
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(() => reopenedTabBtn.focus());
    await userEvent.keyboard("{Shift>}{F6}{/Shift}");
    await vi.waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.closest('[data-workspace-area="composer"]')).not.toBeNull();
    });

    const controlsToggleOpen = document.querySelector<HTMLButtonElement>(
      '[data-slot="titlebar-controls-slot"] [data-right-panel-toggle]',
    )!;
    await act(() => controlsToggleOpen.focus());
    await userEvent.keyboard("{Shift>}{F6}{/Shift}");
    await vi.waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.closest('[data-workspace-area="composer"]')).not.toBeNull();
    });
    await act(() => controlsToggleOpen.focus());
    await userEvent.keyboard("{F6}");
    await vi.waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.closest('[data-workspace-area="global-nav-rail"]')).not.toBeNull();
    });

    const headerButton = document.querySelector<HTMLButtonElement>(
      '[data-slot="titlebar-main-slot"] [data-thread-panel-toggle] button',
    );
    expect(headerButton).not.toBeNull();
    await act(() => headerButton!.focus());
    await userEvent.keyboard("{F6}");
    await vi.waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      // Moving forward from conversation area lands in composer (order 3), not wrapping back to sidebar (order 0).
      expect(active?.closest('[data-workspace-area="composer"]')).not.toBeNull();
    });
  });

  it("keeps fused tabbar absent on exit and divider aligned <= 1px during animated open when panelAnimationDurationMs is 200", async () => {
    const thread = threadWithHistory("fused-exit-transition", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      panelAnimationDurationMs: 200,
    });
    useRightPanelStore.getState().open(ref, "files");

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
    await expect.element(editor).toBeVisible();
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });

    const panelToggle = page.getByRole("button", { name: "Toggle right panel", exact: true });
    await panelToggle.click();

    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="titlebar-split-divider"]')).toBeNull();
    });
    // Inline panel shell keeps exiting in the DOM during the 200ms transition, while tabbars stay absent.
    expect(document.querySelector('[data-preview-panel-mode="inline"]')).not.toBeNull();
    expect(document.querySelector("[data-right-panel-tabbar]")).toBeNull();
    expect(document.querySelector("[data-right-panel-tabbar-fused]")).toBeNull();
    expect(document.querySelector('[data-slot="titlebar-split-divider"]')).toBeNull();

    // Wait for close transition to finish (panel unmounts after exit) & route navigation suppression to clear, then sample animated open frames.
    await vi.waitFor(() => {
      const panel = document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]');
      const animHost = document.querySelector<HTMLElement>("[data-panel-animations]");
      expect(panel).toBeNull();
      expect(animHost?.getAttribute("data-panel-animations")).toBe("true");
    });

    const sampledWidths: number[] = [];
    const maxVisibleFrameDeltas: number[] = [];
    let hiddenBelowControlsSeen = false;
    let intermediateVisibleSeen = false;

    await panelToggle.click();
    await vi.waitFor(
      () => {
        const panel = document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]');
        const divider = document.querySelector<HTMLElement>('[data-slot="titlebar-split-divider"]');
        const controls = document.querySelector<HTMLElement>(
          '[data-slot="titlebar-controls-slot"]',
        );
        expect(panel).not.toBeNull();
        expect(controls).not.toBeNull();
        const panelRect = panel!.getBoundingClientRect();
        const controlsWidth = controls!.getBoundingClientRect().width;
        sampledWidths.push(panelRect.width);
        if (panelRect.width <= controlsWidth && divider) {
          if (getComputedStyle(divider).display === "none") {
            hiddenBelowControlsSeen = true;
          }
        } else if (divider && getComputedStyle(divider).display !== "none") {
          const dividerRect = divider.getBoundingClientRect();
          const delta = Math.abs(dividerRect.left - panelRect.left);
          maxVisibleFrameDeltas.push(delta);
          if (panelRect.width > controlsWidth + 20 && panelRect.width < 520) {
            intermediateVisibleSeen = true;
          }
        }
        expect(panelRect.width).toBeGreaterThanOrEqual(539);
        expectDividerAlignedWithPanel(1);
      },
      { interval: 16, timeout: 2000 },
    );

    expect(Math.max(...maxVisibleFrameDeltas, 0)).toBeLessThanOrEqual(1);
    expect(hiddenBelowControlsSeen || intermediateVisibleSeen).toBe(true);
    expect(Math.min(...sampledWidths)).toBeLessThan(400);
  });

  it("TB-06: sets Electron 44 app-region isolation and overflow-y-visible focus ring geometry", async () => {
    const thread = threadWithHistory("fused-tb06", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().open(ref, "files");

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    const editor = screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
    await expect.element(editor).toBeVisible();

    const titlebar = document.querySelector<HTMLElement>('[data-slot="window-titlebar"]')!;
    const mainSlot = document.querySelector<HTMLElement>('[data-slot="titlebar-main-slot"]')!;
    const rightTrack = document.querySelector<HTMLElement>('[data-slot="titlebar-right-track"]')!;
    const rightSlot = document.querySelector<HTMLElement>('[data-slot="titlebar-right-slot"]')!;
    const controlsSlot = document.querySelector<HTMLElement>(
      '[data-slot="titlebar-controls-slot"]',
    )!;
    const tabList = document.querySelector<HTMLElement>("[data-right-panel-tab-list]")!;
    const pillTab = rightSlot.querySelector<HTMLElement>("[data-pill-tab]")!;

    expect(getComputedStyle(titlebar).overflowY).toBe("visible");
    expect(titlebar.className).toContain("drag-region");

    const appRegionSupported = supportsAppRegionStyle();
    if (appRegionSupported) {
      expect(getAppRegion(titlebar)).toBe("drag");
      expect(getAppRegion(mainSlot)).toBe("none");
      expect(getAppRegion(rightTrack)).toBe("none");
      expect(getAppRegion(rightSlot)).toBe("none");
      expect(getAppRegion(controlsSlot)).toBe("no-drag");
      expect(getAppRegion(pillTab)).toBe("no-drag");
      expect(getAppRegion(tabList)).not.toBe("no-drag");
    }

    // Confirm index.css rules declare `initial` (never `none`) on slot containers and scope controls `:not(:empty)`.
    const styleRules = [...document.styleSheets].flatMap((sheet) => {
      try {
        return collectStyleRules(sheet.cssRules);
      } catch {
        return [];
      }
    });
    for (const slotAttr of ["titlebar-main-slot", "titlebar-right-track", "titlebar-right-slot"]) {
      const matching = styleRules.filter((rule) => rule.selectorText.includes(slotAttr));
      expect(matching.length).toBeGreaterThan(0);
      for (const rule of matching) {
        const declared =
          rule.style.getPropertyValue("-webkit-app-region") ||
          rule.style.getPropertyValue("app-region");
        expect(declared.trim()).toBe("initial");
        expect(declared.trim()).not.toBe("none");
      }
    }
    expect(
      styleRules.some(
        (rule) =>
          rule.selectorText.includes("titlebar-controls-slot") &&
          rule.selectorText.includes(":not(:empty)"),
      ),
    ).toBe(true);

    // Adding enough tabs to overflow applies no-drag to ScrollArea only when overflowing.
    await act(() => {
      for (let i = 0; i < 8; i += 1) {
        useRightPanelStore.getState().openFile(ref, `src/very-long-component-name-for-tab-${i}.ts`);
      }
    });
    await vi.waitFor(() => {
      const viewport = tabList.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
      expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
      expect(tabList.className).toContain("[-webkit-app-region:no-drag]");
    });
    if (appRegionSupported) {
      expect(getAppRegion(tabList)).toBe("no-drag");
    }

    // Empty controlsSlot on non-thread route drops no-drag.
    await act(() => router.navigate({ to: "/settings/general" }));
    await vi.waitFor(() => {
      expect(controlsSlot.children).toHaveLength(0);
    });
    if (appRegionSupported) {
      expect(getAppRegion(controlsSlot)).not.toBe("no-drag");
    }
  });

  it("resizes the workspace panel directly from the titlebar split divider", async () => {
    const thread = threadWithHistory("fused-tb-divider-drag", 2);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    await page.viewport(1400, 900);
    using _env = installFakeEnvironment([thread]);
    using _client = setupClientDefaults();
    useRightPanelStore.getState().open(ref, "files");

    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect
      .element(screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true }))
      .toBeVisible();
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
    });

    const divider = document.querySelector<HTMLElement>('[data-slot="titlebar-split-divider"]');
    const panel = document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]');
    expect(divider).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(divider!.getAttribute("role")).toBe("separator");
    expect(divider!.getAttribute("aria-orientation")).toBe("vertical");
    expect(divider!.className).toContain("[-webkit-app-region:no-drag]");

    using _capture = vi
      .spyOn(HTMLElement.prototype, "setPointerCapture")
      .mockImplementation(() => {});
    const initialPanelLeft = panel!.getBoundingClientRect().left;
    const startX = divider!.getBoundingClientRect().left;

    divider!.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 11,
        clientX: startX,
      }),
    );
    divider!.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 11,
        clientX: startX - 100,
      }),
    );

    await vi.waitFor(() => {
      const currentLeft = panel!.getBoundingClientRect().left;
      expect(currentLeft).toBeLessThan(initialPanelLeft - 50);
      expectDividerAlignedWithPanel(1);
    });

    divider!.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 11,
        clientX: startX - 100,
      }),
    );
    await vi.waitFor(() => {
      expectDividerAlignedWithPanel(1);
      expect(panel!.getBoundingClientRect().left).toBeLessThan(initialPanelLeft - 50);
    });
  });
});
