export function isPreviewFocused(): boolean {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement)) return false;
  if (!activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  // A side chat shares the preview's right panel but is a chat, not the preview.
  return (
    activeElement.closest("[data-preview-panel-mode], [data-right-panel-tabbar-fused]") !== null &&
    activeElement.closest("[data-side-chat-pane]") === null
  );
}

function visibleInlinePreviewPanel(): Element | null {
  const panels = document.querySelectorAll('[data-preview-panel-mode="inline"]');
  for (const candidate of panels) {
    if (candidate.closest('[hidden], [inert], [data-workspace-unavailable="true"]') === null) {
      return candidate;
    }
  }
  return null;
}

/** Narrower than isPreviewFocused, whose panel also hosts PR, diff, files and other surfaces. */
export function isBrowserSurfaceFocused(): boolean {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement) || !activeElement.isConnected) return false;
  if (activeElement.tagName.toLowerCase() === "webview") return true;
  const panel =
    activeElement.closest("[data-preview-panel-mode]") ??
    (activeElement.closest("[data-right-panel-tabbar-fused]") !== null
      ? visibleInlinePreviewPanel()
      : null);
  return panel?.querySelector("[data-preview-view]") != null;
}
