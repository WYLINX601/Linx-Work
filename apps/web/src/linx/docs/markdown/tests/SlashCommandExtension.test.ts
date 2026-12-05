import { describe, expect, it } from "vite-plus/test";

import { filterSlashItems, slashCommandItems } from "../SlashCommandExtension";

describe("slash command catalog", () => {
  it("offers the block types the menu promises", () => {
    const labels = slashCommandItems().map((item) => item.label);
    for (const expected of [
      "Heading 1",
      "Bullet list",
      "Task list",
      "Quote",
      "Code block",
      "Table",
      "Callout",
      "Mermaid diagram",
      "Divider",
    ]) {
      expect(labels).toContain(expected);
    }
  });

  it("returns the whole catalog for an empty query", () => {
    expect(filterSlashItems(slashCommandItems(), "")).toHaveLength(slashCommandItems().length);
  });

  it("matches a label case-insensitively", () => {
    const matches = filterSlashItems(slashCommandItems(), "head");
    expect(matches.map((item) => item.label)).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
  });

  it("matches a keyword the label does not contain", () => {
    const matches = filterSlashItems(slashCommandItems(), "todo");
    expect(matches.map((item) => item.label)).toEqual(["Task list"]);
  });

  it("returns nothing for a query that matches nothing", () => {
    expect(filterSlashItems(slashCommandItems(), "zzzz")).toEqual([]);
  });
});
