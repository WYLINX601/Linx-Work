import { expect, it } from "vite-plus/test";

import { isSupportedAvatarSource, MAX_AVATAR_SOURCE_BYTES } from "./avatarImage";

it("accepts only the avatar image formats the server also accepts", () => {
  expect(isSupportedAvatarSource({ type: "image/png" })).toBe(true);
  expect(isSupportedAvatarSource({ type: "image/jpeg" })).toBe(true);
  expect(isSupportedAvatarSource({ type: "image/webp" })).toBe(true);
  for (const type of ["image/gif", "image/svg+xml", "image/avif", "text/plain", ""]) {
    expect(isSupportedAvatarSource({ type }), type).toBe(false);
  }
  expect(MAX_AVATAR_SOURCE_BYTES).toBe(5 * 1024 * 1024);
});
