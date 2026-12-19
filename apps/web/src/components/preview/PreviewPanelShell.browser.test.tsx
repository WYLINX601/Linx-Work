import { type ReactNode, use, useId } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { act, render, type Screen, stubGlobal } from "../../../test/render";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import {
  TitlebarSlotProvider,
  useTitlebarSlotHost,
  useTitlebarSlotPortalTarget,
} from "../shell/TitlebarSlotContext";
import { PreviewPanelShell } from "./PreviewPanelShell";

function Workspace(props: { open: boolean; present?: boolean; children?: ReactNode }) {
  return (
    <div>
      <div data-workspace-area="composer">
        <input aria-label="Message New thread" />
      </div>
      <button type="button" aria-label="Toggle right panel" data-right-panel-toggle />
      {(props.present ?? true) ? (
        <PreviewPanelShell mode="inline" open={props.open}>
          {props.children ?? <div role="region" aria-label="Open a surface" tabIndex={-1} />}
        </PreviewPanelShell>
      ) : null}
    </div>
  );
}

// Mirrors rightPanel.toggle from the composer: the panel opens and the shortcut focuses its content.
async function openPanelFromComposer(screen: Screen) {
  await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
  await screen.rerender(<Workspace open />);
  await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
}

describe("PreviewPanelShell focus", () => {
  it("returns focus to the composer when a panel opened from it collapses", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);

    await screen.rerender(<Workspace open={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("returns focus to the composer when a panel opened from it unmounts", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);

    await screen.rerender(<Workspace open={false} present={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("returns focus to the composer when the panel's content takes focus as it mounts", async () => {
    // A terminal surface focuses itself from its ref callback, before the shell's own ref attaches.
    const focusOnMount = (element: HTMLElement | null) => element?.focus();
    const panel = (present: boolean) => (
      <Workspace open present={present}>
        <div role="region" aria-label="Terminal" tabIndex={-1} ref={focusOnMount} />
      </Workspace>
    );
    await using screen = await render(panel(false));
    await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
    await screen.rerender(panel(true));
    await expect.element(screen.getByRole("region", { name: "Terminal" })).toHaveFocus();

    await screen.rerender(panel(false));

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("keeps the composer as the origin after focus visits a menu portalled from the panel", async () => {
    const panel = (open: boolean) => (
      <Workspace open={open}>
        <div role="region" aria-label="Open a surface" tabIndex={-1} />
        {createPortal(<button type="button">Add panel surface</button>, document.body)}
      </Workspace>
    );
    await using screen = await render(panel(false));
    await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
    await screen.rerender(panel(true));
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
    await act(() => page.getByRole("button", { name: "Add panel surface" }).element().focus());
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());

    await screen.rerender(panel(false));

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("falls back to the toggle without scrolling when the origin has scrolled out of view", async () => {
    const layout = (open: boolean) => (
      <div>
        <div
          data-testid="timeline"
          data-workspace-area="conversation"
          style={{ height: 100, overflowY: "auto" }}
        >
          <button type="button">Copy message</button>
          <div style={{ height: 2000 }} />
        </div>
        <button type="button" aria-label="Toggle right panel" data-right-panel-toggle />
        <PreviewPanelShell mode="inline" open={open}>
          <div role="region" aria-label="Open a surface" tabIndex={-1} />
        </PreviewPanelShell>
      </div>
    );
    await using screen = await render(layout(false));
    await userEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await screen.rerender(layout(true));
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
    const timeline = screen.getByTestId("timeline").element();
    timeline.scrollTop = 1500;

    await screen.rerender(layout(false));

    await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toHaveFocus();
    expect(timeline.scrollTop).toBe(1500);
  });

  it("falls back to the toggle when the origin's drawer is closing", async () => {
    // A closing drawer stays mounted for its exit animation but is no longer a workspace area.
    const layout = (open: boolean, drawerOpen: boolean) => (
      <div>
        <div data-workspace-area={drawerOpen ? "terminal" : undefined}>
          <input aria-label="Terminal input" />
        </div>
        <button type="button" aria-label="Toggle right panel" data-right-panel-toggle />
        <PreviewPanelShell mode="inline" open={open}>
          <div role="region" aria-label="Open a surface" tabIndex={-1} />
        </PreviewPanelShell>
      </div>
    );
    await using screen = await render(layout(false, true));
    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await screen.rerender(layout(true, true));
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
    await screen.rerender(layout(true, false));

    await screen.rerender(layout(false, false));

    await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toHaveFocus();
  });

  it("does not return focus to the origin of an earlier open", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);
    await screen.rerender(<Workspace open={false} />);
    const composer = screen.getByRole("textbox", { name: "Message New thread" });
    await expect.element(composer).toHaveFocus();
    await act(() => composer.element().blur());
    await screen.rerender(<Workspace open />);
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());

    await screen.rerender(<Workspace open={false} />);

    await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toHaveFocus();
  });

  it("returns focus to the toggle when a panel opened from it collapses", async () => {
    await using screen = await render(<Workspace open={false} />);
    await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
    await userEvent.click(screen.getByRole("button", { name: "Toggle right panel" }));
    await screen.rerender(<Workspace open />);
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());

    await screen.rerender(<Workspace open={false} />);

    await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toHaveFocus();
  });
});

describe("PreviewPanelShell resize", () => {
  it("resizes the clipped content without changing the width property on its descendants", async () => {
    const storageKey = "test:preview-panel-live-width";
    const styles = document.createElement("style");
    styles.textContent = stylesheet;
    document.head.append(styles);
    const panel = (open: boolean) => (
      <div style={{ width: 1000 }}>
        <PreviewPanelShell
          mode="inline"
          defaultWidth={400}
          widthStorageKey={storageKey}
          open={open}
        >
          <div role="region" aria-label="Panel content" />
        </PreviewPanelShell>
      </div>
    );
    try {
      using _width = stubGlobal("innerWidth", 1000);
      await using screen = await render(panel(true));
      const handle = screen.getByRole("separator").element();
      const host = handle.parentElement!;
      const content = screen.getByRole("region", { name: "Panel content" }).element();
      const inheritedWidth = () => getComputedStyle(content).getPropertyValue("--resizable-width");
      const before = inheritedWidth();
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      // Synthetic events have no active browser pointer to capture.
      using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 460 }));
      });

      await vi.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(440);
        expect(content.getBoundingClientRect().width).toBe(439);
      });
      expect(inheritedWidth()).toBe(before);

      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 460 }));
      });
      await screen.rerender(panel(false));
      expect(content.getBoundingClientRect().width).toBe(439);
    } finally {
      styles.remove();
      localStorage.removeItem(storageKey);
    }
  });
});

function FusedTitlebarHarness() {
  const slotHost = useTitlebarSlotHost();
  return (
    <div
      ref={slotHost?.slotRefs.rightTrack}
      data-testid="right-track"
      data-has-owner={String(Boolean(slotHost?.trackView.hasActiveOwner))}
      data-open={String(Boolean(slotHost?.trackView.open))}
      data-maximized={String(Boolean(slotHost?.trackView.maximized))}
    >
      <div ref={slotHost?.slotRefs.right} data-testid="right-slot" />
    </div>
  );
}

function FusedPanelBody(props: {
  open: boolean;
  ownerId: string;
  present?: boolean | undefined;
  menuOpen?: boolean | undefined;
  defaultWidth?: number | undefined;
  tabLabel?: string | undefined;
  surfaceLabel?: string | undefined;
}) {
  const isBackground = use(BackgroundThreadContext);
  const rightSlotTarget = useTitlebarSlotPortalTarget("right", {
    enabled: !isBackground && props.open && (props.present ?? true),
    ownerId: props.ownerId,
  });
  return (
    <>
      {rightSlotTarget
        ? createPortal(
            <button type="button">{props.tabLabel ?? "Panel Tab"}</button>,
            rightSlotTarget,
          )
        : null}
      {props.open && props.menuOpen
        ? createPortal(
            <div data-slot="menu-popup">
              <button type="button">Add File Surface</button>
            </div>,
            document.body,
          )
        : null}
      {(props.present ?? true) ? (
        <PreviewPanelShell
          mode="inline"
          open={props.open}
          syncTitlebarGeometry
          geometryOwnerId={props.ownerId}
          {...(props.defaultWidth !== undefined ? { defaultWidth: props.defaultWidth } : {})}
        >
          <div role="region" aria-label={props.surfaceLabel ?? "Open a surface"} tabIndex={-1} />
        </PreviewPanelShell>
      ) : null}
    </>
  );
}

function DualFusedWorkspace(props: {
  aOpen: boolean;
  aWidth: number;
  bOpen: boolean;
  bWidth: number;
}) {
  return (
    <TitlebarSlotProvider>
      <FusedTitlebarHarness />
      <div style={{ width: 1200 }}>
        <FusedPanelBody
          open={props.aOpen}
          ownerId="owner-a"
          defaultWidth={props.aWidth}
          tabLabel="Panel A Tab"
          surfaceLabel="Surface A"
        />
        <FusedPanelBody
          open={props.bOpen}
          ownerId="owner-b"
          defaultWidth={props.bWidth}
          tabLabel="Panel B Tab"
          surfaceLabel="Surface B"
        />
      </div>
    </TitlebarSlotProvider>
  );
}

function FusedWorkspace(props: {
  open: boolean;
  present?: boolean | undefined;
  background?: boolean | undefined;
  menuOpen?: boolean | undefined;
}) {
  const ownerId = useId();
  return (
    <TitlebarSlotProvider>
      <FusedTitlebarHarness />
      <div data-workspace-area="conversation">
        <button type="button">Copy message</button>
      </div>
      <div data-workspace-area="composer">
        <input aria-label="Message New thread" />
      </div>
      <button type="button" aria-label="Toggle right panel" data-right-panel-toggle />
      <BackgroundThreadContext value={props.background ?? false}>
        <FusedPanelBody
          open={props.open}
          present={props.present}
          menuOpen={props.menuOpen}
          ownerId={ownerId}
        />
      </BackgroundThreadContext>
    </TitlebarSlotProvider>
  );
}

describe("PreviewPanelShell cross-tree titlebar integration", () => {
  it("keeps composer as focus origin after focus moves between panel content and portalled PillTab", async () => {
    await using screen = await render(<FusedWorkspace open={false} />);
    await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
    await screen.rerender(<FusedWorkspace open />);
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());

    await userEvent.click(screen.getByRole("button", { name: "Panel Tab" }));
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
    await screen.rerender(<FusedWorkspace open={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("returns focus to composer when collapsing while focus is directly on a portalled PillTab", async () => {
    await using screen = await render(<FusedWorkspace open={false} />);
    await userEvent.click(screen.getByRole("textbox", { name: "Message New thread" }));
    await screen.rerender(<FusedWorkspace open />);
    await act(() => screen.getByRole("region", { name: "Open a surface" }).element().focus());
    await userEvent.click(screen.getByRole("button", { name: "Panel Tab" }));
    await expect.element(screen.getByRole("button", { name: "Panel Tab" })).toHaveFocus();

    await screen.rerender(<FusedWorkspace open={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toHaveFocus();
  });

  it("resets --titlebar-right-width to 0px and clears ownership on background or unmount", async () => {
    await using screen = await render(<FusedWorkspace open />);
    const rightTrack = screen.getByTestId("right-track").element() as HTMLElement;
    expect(rightTrack.dataset.hasOwner).toBe("true");
    expect(rightTrack.dataset.open).toBe("true");
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).not.toBe("0px");

    await screen.rerender(<FusedWorkspace open background />);
    expect(rightTrack.dataset.hasOwner).toBe("false");
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("0px");

    await screen.rerender(<FusedWorkspace open background={false} />);
    expect(rightTrack.dataset.hasOwner).toBe("true");

    await screen.rerender(<FusedWorkspace open present={false} />);
    expect(rightTrack.dataset.hasOwner).toBe("false");
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("0px");
  });

  it("restores focus to a non-composer origin on unmount while focused on a portalled PillTab", async () => {
    await using screen = await render(<FusedWorkspace open={false} />);
    await userEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await screen.rerender(<FusedWorkspace open />);
    await userEvent.click(screen.getByRole("button", { name: "Panel Tab" }));
    await expect.element(screen.getByRole("button", { name: "Panel Tab" })).toHaveFocus();

    await screen.rerender(<FusedWorkspace open present={false} />);

    await expect.element(screen.getByRole("button", { name: "Copy message" })).toHaveFocus();
  });

  it("does not trigger unmount focus restoration when backgrounded while focused inside panel", async () => {
    await using screen = await render(<FusedWorkspace open={false} />);
    await userEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await screen.rerender(<FusedWorkspace open />);
    await userEvent.click(screen.getByRole("button", { name: "Panel Tab" }));
    await expect.element(screen.getByRole("button", { name: "Panel Tab" })).toHaveFocus();

    await screen.rerender(<FusedWorkspace open background />);

    await expect.element(screen.getByRole("button", { name: "Copy message" })).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("returns focus to origin when collapsing while focus is in a menu-popup opened from rightSlot", async () => {
    await using screen = await render(<FusedWorkspace open={false} />);
    await userEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await screen.rerender(<FusedWorkspace open />);
    await userEvent.click(screen.getByRole("button", { name: "Panel Tab" }));
    await expect.element(screen.getByRole("button", { name: "Panel Tab" })).toHaveFocus();

    await screen.rerender(<FusedWorkspace open menuOpen />);
    await userEvent.click(screen.getByRole("button", { name: "Add File Surface" }));
    await expect.element(screen.getByRole("button", { name: "Add File Surface" })).toHaveFocus();

    await screen.rerender(<FusedWorkspace open={false} menuOpen={false} />);

    await expect.element(screen.getByRole("button", { name: "Copy message" })).toHaveFocus();
  });

  it("clears rightSlot focus tracking after programmatic blur so later collapse does not steal focus", async () => {
    await using screen = await render(<FusedWorkspace open={false} />);
    await userEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await screen.rerender(<FusedWorkspace open />);
    await userEvent.click(screen.getByRole("button", { name: "Panel Tab" }));
    await expect.element(screen.getByRole("button", { name: "Panel Tab" })).toHaveFocus();

    await act(() => screen.getByRole("button", { name: "Panel Tab" }).element().blur());
    expect(document.activeElement).toBe(document.body);

    await screen.rerender(<FusedWorkspace open={false} />);

    await expect.element(screen.getByRole("button", { name: "Copy message" })).not.toHaveFocus();
  });

  it("unifies right slot ownership, track geometry, and focus boundaries across two active owners", async () => {
    await page.viewport(1400, 900);
    await using screen = await render(<DualFusedWorkspace aOpen aWidth={410} bOpen bWidth={520} />);
    const rightTrack = screen.getByTestId("right-track").element() as HTMLElement;
    const rightSlot = screen.getByTestId("right-slot").element() as HTMLElement;
    expect(rightTrack.dataset.open).toBe("true");
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("520px");
    await expect.element(screen.getByRole("button", { name: "Panel B Tab" })).toBeVisible();

    // Inactive owner A updating its width must not override active owner B's track width.
    await screen.rerender(<DualFusedWorkspace aOpen aWidth={440} bOpen bWidth={520} />);
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("520px");
    expect(rightSlot.textContent).toBe("Panel B Tab");

    // Closing active owner B returns both slot and geometry cleanly to A without inert/stale open:false.
    await screen.rerender(<DualFusedWorkspace aOpen aWidth={440} bOpen={false} bWidth={520} />);
    expect(rightTrack.dataset.open).toBe("true");
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("440px");
    expect(rightSlot.textContent).toBe("Panel A Tab");

    // Re-opening B pushes it on top; closing A while B's tab holds focus must not steal B's focus.
    await screen.rerender(<DualFusedWorkspace aOpen aWidth={440} bOpen bWidth={520} />);
    await userEvent.click(screen.getByRole("button", { name: "Panel B Tab" }));
    await expect.element(screen.getByRole("button", { name: "Panel B Tab" })).toHaveFocus();

    await screen.rerender(<DualFusedWorkspace aOpen={false} aWidth={440} bOpen bWidth={520} />);
    await expect.element(screen.getByRole("button", { name: "Panel B Tab" })).toHaveFocus();
    expect(rightTrack.dataset.open).toBe("true");
    expect(rightTrack.style.getPropertyValue("--titlebar-right-width")).toBe("520px");
  });
});
