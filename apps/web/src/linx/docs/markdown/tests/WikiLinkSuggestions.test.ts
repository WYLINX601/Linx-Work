import { describe, expect, it } from "vite-plus/test";

import { wikiLinkSuggestions } from "../nodes/WikiLinkNode.ts";

const FILES = ["notes/today.md", "notes/目标.md", "data.json"];
const HEADINGS = ["Guide", "细节 Details"];

describe("wikiLinkSuggestions", () => {
  it("suggests the current document's headings after [[#", () => {
    expect(wikiLinkSuggestions("#细", FILES, HEADINGS)).toEqual([
      { label: "#细节 Details", target: "#细节 Details" },
    ]);
  });

  it("suggests current headings for a path that names the current document", () => {
    expect(wikiLinkSuggestions("notes/today.md#guide", FILES, HEADINGS, "notes/today.md")).toEqual([
      { label: "notes/today.md#Guide", target: "notes/today.md#Guide" },
    ]);
  });

  it("does not offer the current document's headings for another file's path", () => {
    // Headings of another file are not loaded while this popup is open; offering the
    // current document's headings would build a wrong target such as `[[other#Guide]]`.
    expect(wikiLinkSuggestions("notes/目标.md#guide", FILES, HEADINGS, "notes/today.md")).toEqual(
      [],
    );
    expect(wikiLinkSuggestions("notes/目标.md#guide", FILES, HEADINGS)).toEqual([]);
  });

  it("keeps file suggestions when the query carries no fragment", () => {
    expect(wikiLinkSuggestions("目标", FILES, HEADINGS)).toEqual([
      { label: "notes/目标.md", target: "notes/目标.md" },
    ]);
  });

  it("matches headings case-insensitively", () => {
    expect(wikiLinkSuggestions("#DETAILS", FILES, HEADINGS)).toEqual([
      { label: "#细节 Details", target: "#细节 Details" },
    ]);
  });
});
