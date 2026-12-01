import { afterEach, describe, expect, it } from "vite-plus/test";

import type { LinxDocViewDefinition } from "../types";
import { linxDocViews, resolveLinxDocView } from "../viewRegistry";

function view(id: string, match: (relativePath: string) => boolean): LinxDocViewDefinition {
  return { id, match, render: () => null };
}

describe("linx doc view registry", () => {
  afterEach(() => {
    linxDocViews.length = 0;
  });

  it("resolves the first registered surface that matches a path", () => {
    linxDocViews.push(
      view("markdown", (path) => path.endsWith(".md")),
      view("canvas", (path) => path.endsWith(".excalidraw")),
    );

    expect(resolveLinxDocView("notes/readme.md")?.id).toBe("markdown");
    expect(resolveLinxDocView("canvas/flow.excalidraw")?.id).toBe("canvas");
    expect(resolveLinxDocView("notes/readme.txt")).toBeNull();
  });

  it("keeps every file on the existing surfaces while nothing is registered", () => {
    expect(resolveLinxDocView("notes/readme.md")).toBeNull();
    expect(resolveLinxDocView("canvas/flow.excalidraw")).toBeNull();
  });
});
