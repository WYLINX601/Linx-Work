import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { LinxIdentityAvatar } from "./LinxIdentityAvatar";

const asset = vi.hoisted(() => ({ url: null as string | null }));
vi.mock(import("../../assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (() =>
    asset.url === null
      ? { _tag: "Loading" }
      : { _tag: "Success", url: asset.url, expiresAt: Number.MAX_SAFE_INTEGER }) as never,
}));

const environmentId = EnvironmentId.make("avatar-environment");

it("recovers after an image error when a new URL or icon arrives", async () => {
  asset.url = "https://environment.test/api/assets/one/avatar.png";
  await using screen = await render(
    <LinxIdentityAvatar
      environmentId={environmentId}
      icon={{ kind: "image", assetPath: `avatars/aa/${"a".repeat(64)}.png` }}
      name="Reviewer"
      entityId="reviewer"
      kind="expert"
    />,
  );
  const first = screen.container.querySelector("img");
  expect(first?.getAttribute("src")).toBe(asset.url);

  await act(async () => {
    first?.dispatchEvent(new Event("error"));
  });
  await vi.waitFor(() => expect(screen.container.querySelector("img")).toBeNull());

  // A newly signed URL for the same asset gets its own chance.
  asset.url = "https://environment.test/api/assets/two/avatar.png";
  await screen.rerender(
    <LinxIdentityAvatar
      environmentId={environmentId}
      icon={{ kind: "image", assetPath: `avatars/aa/${"a".repeat(64)}.png` }}
      name="Reviewer"
      entityId="reviewer"
      kind="expert"
    />,
  );
  await vi.waitFor(() =>
    expect(screen.container.querySelector("img")?.getAttribute("src")).toBe(asset.url),
  );

  // Swapping the icon remounts the loader, so an earlier failure does not stick to it.
  await act(async () => {
    screen.container.querySelector("img")?.dispatchEvent(new Event("error"));
  });
  await vi.waitFor(() => expect(screen.container.querySelector("img")).toBeNull());
  await screen.rerender(
    <LinxIdentityAvatar
      environmentId={environmentId}
      icon={{ kind: "image", assetPath: `avatars/bb/${"b".repeat(64)}.png` }}
      name="Reviewer"
      entityId="reviewer"
      kind="expert"
    />,
  );
  await vi.waitFor(() => expect(screen.container.querySelector("img")).not.toBeNull());
});
