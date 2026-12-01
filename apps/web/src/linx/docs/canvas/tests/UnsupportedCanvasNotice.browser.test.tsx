import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../../test/render";
import { UnsupportedCanvasNotice } from "../UnsupportedCanvasNotice";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");

const mocks = vi.hoisted(() => ({
  externalOpen: { canOpen: false, open: vi.fn() },
}));

vi.mock("../canvasExternalOpen", () => ({
  useCanvasExternalOpen: () => mocks.externalOpen,
}));

function setup(canOpen: boolean) {
  mocks.externalOpen.canOpen = canOpen;
  mocks.externalOpen.open.mockClear();
}

it.each([
  ["diagrams/board.canvas", "canvas"],
  ["databases/tasks.base", "base"],
  ["drawings/flow.excalidraw.md", "excalidraw-markdown"],
])("explains %s and hides external open without a host editor", async (relativePath, format) => {
  setup(false);

  // The notice is a bare panel; no route or router is involved.
  await using screen = await render(
    <UnsupportedCanvasNotice
      environmentId={ENVIRONMENT_ID}
      cwd="/workspace"
      relativePath={relativePath}
    />,
    { router: false },
  );

  expect(screen.getByRole("note").element().getAttribute("data-linx-canvas-format")).toBe(format);
  expect(screen.container.textContent).not.toContain("Open in external app");
});

it("opens the file externally when the environment supports it", async () => {
  setup(true);

  // The notice is a bare panel; no route or router is involved.
  await using screen = await render(
    <UnsupportedCanvasNotice
      environmentId={ENVIRONMENT_ID}
      cwd="/workspace"
      relativePath="diagrams/board.canvas"
    />,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Open in external app" }));
  expect(mocks.externalOpen.open).toHaveBeenCalledTimes(1);
});

it("renders nothing for a supported excalidraw document", async () => {
  setup(true);

  // The notice is a bare panel; no route or router is involved.
  await using screen = await render(
    <UnsupportedCanvasNotice
      environmentId={ENVIRONMENT_ID}
      cwd="/workspace"
      relativePath="diagrams/flow.excalidraw"
    />,
    { router: false },
  );

  expect(screen.container.childElementCount).toBe(0);
});
