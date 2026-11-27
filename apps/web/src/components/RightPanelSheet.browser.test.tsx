import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { HiddenThreadContext } from "./chat/backgroundThread";
import { RightPanelSheet } from "./RightPanelSheet";

it("names the open right-panel dialog", async () => {
  await using _screen = await render(
    <RightPanelSheet open animationDurationMs={0} onClose={() => {}}>
      <div>Panel content</div>
    </RightPanelSheet>,
  );
  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog).not.toHaveAccessibleName("");
});

it("hides a retained background sheet and reopens it without closing its panel state", async () => {
  const onClose = vi.fn();
  const view = (hidden: boolean) => (
    <HiddenThreadContext value={hidden}>
      <RightPanelSheet open animationDurationMs={0} onClose={onClose}>
        <input aria-label="Panel draft" defaultValue="Unsaved draft" />
      </RightPanelSheet>
    </HiddenThreadContext>
  );
  await using screen = await render(view(false));
  const draft = screen.getByRole("textbox", { name: "Panel draft" }).element();
  const dialog = page.getByRole("dialog").element();
  await screen.rerender(view(true));
  await expect.element(dialog).not.toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
  await screen.rerender(view(false));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Panel draft" }).element()).toBe(draft);
});
