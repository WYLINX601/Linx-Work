import { describe, expect, it } from "vite-plus/test";

import { scanProtectedRanges } from "../MarkdownProtectedRanges.ts";

describe("scanProtectedRanges", () => {
  it("ignores a fence inside YAML frontmatter so the real controlled block is found", () => {
    const source = [
      "---",
      "note: |",
      "  ```md",
      "  sample",
      "---",
      "",
      "<!-- AGENTS:START -->",
      "inner",
      "<!-- AGENTS:END -->",
      "",
    ].join("\n");

    expect(scanProtectedRanges(source).map((range) => [range.name, range.status])).toEqual([
      ["AGENTS", "protected"],
    ]);
  });

  it("treats a fence opening on a list item's first line as code, not as content", () => {
    const source = [
      "- ```md",
      "  <!-- AGENTS:START -->",
      "  sample",
      "  <!-- AGENTS:END -->",
      "    ```",
      "",
    ].join("\n");

    expect(scanProtectedRanges(source)).toEqual([]);
  });
});
