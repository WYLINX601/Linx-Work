import { describe, expect, it } from "vite-plus/test";

import { resolveUnsupportedCanvasFormat } from "../UnsupportedCanvasNotice.tsx";

describe("resolveUnsupportedCanvasFormat", () => {
  it.each([
    ["diagrams/board.canvas", "canvas"],
    ["databases/tasks.base", "base"],
    ["drawings/flow.excalidraw.md", "excalidraw-markdown"],
    ["diagrams/BOARD.CANVAS", "canvas"],
    ["notes/readme.md", null],
    ["diagrams/flow.excalidraw", null],
    ["canvas", null],
  ])("classifies %s as %s", (relativePath, expected) => {
    expect(resolveUnsupportedCanvasFormat(relativePath)).toBe(expected);
  });
});
