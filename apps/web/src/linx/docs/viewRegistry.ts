import type { LinxDocViewDefinition } from "./types";

/**
 * Document surfaces register here as they land. An empty registry keeps every file on the
 * existing preview surfaces, so the host seam ships before the editors do.
 */
export const linxDocViews: LinxDocViewDefinition[] = [];

export function resolveLinxDocView(relativePath: string): LinxDocViewDefinition | null {
  return linxDocViews.find((view) => view.match(relativePath)) ?? null;
}
