import { describe, expect, it } from "vite-plus/test";

import type { LinxDocViewDefinition } from "../types";
import { linxDocViews, resolveLinxDocView } from "../viewRegistry";

function view(id: string, match: (relativePath: string) => boolean): LinxDocViewDefinition {
  return { id, match, render: () => null };
}

describe("linx doc view registry", () => {
  it("routes Markdown, Excalidraw and externally owned canvas formats", () => {
    expect(resolveLinxDocView("notes/readme.md")?.id).toBe("linx-markdown");
    expect(resolveLinxDocView("notes/guide.MDX")?.id).toBe("linx-markdown");
    expect(resolveLinxDocView("canvas/flow.excalidraw")?.id).toBe("linx-excalidraw");
    expect(resolveLinxDocView("canvas/flow.canvas")?.id).toBe("linx-unsupported-canvas");
    expect(resolveLinxDocView("data/books.base")?.id).toBe("linx-unsupported-canvas");
    // The plugin's Markdown wrapper must not fall into the Markdown surface.
    expect(resolveLinxDocView("canvas/flow.excalidraw.md")?.id).toBe("linx-unsupported-canvas");
    expect(resolveLinxDocView("notes/readme.txt")).toBeNull();
  });

  it("resolves the first matching surface so a registered view can take precedence", () => {
    const original = [...linxDocViews];
    linxDocViews.unshift(view("custom", (path) => path.endsWith(".md")));
    try {
      expect(resolveLinxDocView("notes/readme.md")?.id).toBe("custom");
    } finally {
      linxDocViews.splice(0, linxDocViews.length, ...original);
    }
  });
});
