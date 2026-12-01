import { describe, expect, it } from "vite-plus/test";

import {
  EXCALIDRAW_ASSETS_SEGMENT,
  installExcalidrawAssetPath,
  resolveExcalidrawAssetPath,
} from "../excalidrawAssets.ts";

describe("resolveExcalidrawAssetPath", () => {
  it.each([
    ["/", "/excalidraw-assets/"],
    ["/linx/", "/linx/excalidraw-assets/"],
    ["./", "./excalidraw-assets/"],
    ["/linx", "/linx/excalidraw-assets/"],
  ])("resolves %s to %s", (baseUrl, expected) => {
    expect(resolveExcalidrawAssetPath(baseUrl)).toBe(expected);
    expect(expected.endsWith(`${EXCALIDRAW_ASSETS_SEGMENT}/`)).toBe(true);
  });
});

describe("installExcalidrawAssetPath", () => {
  it("sets the global Excalidraw reads before it loads its fonts", () => {
    const host: { EXCALIDRAW_ASSET_PATH?: string } = {};

    const installed = installExcalidrawAssetPath(host, "/app/");

    expect(installed).toBe("/app/excalidraw-assets/");
    expect(host.EXCALIDRAW_ASSET_PATH).toBe("/app/excalidraw-assets/");
  });
});
