export const EXCALIDRAW_ASSETS_SEGMENT = "excalidraw-assets";

declare global {
  interface Window {
    /** Read by the Excalidraw bundle when it resolves font and locale URLs. */
    EXCALIDRAW_ASSET_PATH?: string;
  }
}

/** Resolves against Vite's BASE_URL so sub-path hosting and Electron custom protocols work. */
export function resolveExcalidrawAssetPath(baseUrl: string): string {
  const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${normalized}${EXCALIDRAW_ASSETS_SEGMENT}/`;
}

export interface ExcalidrawAssetHost {
  EXCALIDRAW_ASSET_PATH?: string;
}

/** Must run before the lazily imported editor reads its asset path. */
export function installExcalidrawAssetPath(host: ExcalidrawAssetHost, baseUrl: string): string {
  const assetPath = resolveExcalidrawAssetPath(baseUrl);
  host.EXCALIDRAW_ASSET_PATH = assetPath;
  return assetPath;
}
