import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act } from "../../../../../test/render";

import { render } from "../../../../../test/render";
import { FileRevisionConflictDialog, suggestConflictCopyPath } from "../FileRevisionConflictDialog";

vi.mock("@pierre/diffs/react", () => ({
  FileDiff: () => null,
}));

vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
}));

it("suggests a sibling copy path that keeps the extension", () => {
  expect(suggestConflictCopyPath("notes/today.md")).toBe("notes/today (conflict copy).md");
  expect(suggestConflictCopyPath("README")).toBe("README (conflict copy)");
  expect(suggestConflictCopyPath(".gitignore")).toBe(".gitignore (conflict copy)");
});

it("offers only the three explicit resolutions and reports each action", async () => {
  const onAdoptDisk = vi.fn();
  const onKeepLocal = vi.fn();
  const onSaveCopy = vi.fn(async () => true);

  await using _screen = await render(
    <FileRevisionConflictDialog
      open
      filePath="notes/today.md"
      baseContents={"# 标题\n\n第一段。\n"}
      localContents={"# 标题\n\n本地第一段。\n"}
      diskContents={"# 标题\n\n磁盘第一段。\n"}
      onAdoptDisk={onAdoptDisk}
      onKeepLocal={onKeepLocal}
      onSaveCopy={onSaveCopy}
    />,
  );

  await expect
    .element(page.getByRole("heading", { name: "This document changed on disk" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Use disk version" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Keep local version" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Save a copy" })).toBeVisible();

  await pressButton("Use disk version");
  expect(onAdoptDisk).toHaveBeenCalledTimes(1);

  await pressButton("Keep local version");
  expect(onKeepLocal).toHaveBeenCalledTimes(1);

  await expect
    .element(page.getByRole("textbox", { name: "Copy path" }))
    .toHaveValue("notes/today (conflict copy).md");
  await pressButton("Save a copy");
  expect(onSaveCopy).toHaveBeenCalledWith("notes/today (conflict copy).md");
});

it("shows an inline error when the copy cannot be created", async () => {
  await using _screen = await render(
    <FileRevisionConflictDialog
      open
      filePath="notes/today.md"
      baseContents="base"
      localContents="local"
      diskContents="disk"
      onAdoptDisk={vi.fn()}
      onKeepLocal={vi.fn()}
      onSaveCopy={vi.fn(async () => false)}
    />,
  );

  await pressButton("Save a copy");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The copy could not be created. Choose another file name and try again.");
});

async function pressButton(name: string): Promise<void> {
  const button = page.getByRole("button", { name });
  await act(() => {
    button.element().focus();
  });
  await userEvent.keyboard("{Enter}");
}
