import { describe, expect, it } from "vite-plus/test";

import { headingSourceLine, resolveDocumentLinkPath } from "../documentLinks.ts";

describe("resolveDocumentLinkPath", () => {
  it.each([
    ["a bare name gets a .md extension", "target", "target.md"],
    ["a root-relative slash is stripped", "/notes/target", "notes/target.md"],
    ["an existing extension is kept", "diagrams/flow.excalidraw", "diagrams/flow.excalidraw"],
    ["a document-relative path resolves from the current file", "./sibling", "notes/sibling.md"],
    ["a parent-relative path normalizes", "../other/note", "other/note.md"],
  ])("%s", (_label, target, expected) => {
    expect(resolveDocumentLinkPath("notes/today.md", target)).toBe(expected);
  });

  it("keeps the current document for an empty target", () => {
    expect(resolveDocumentLinkPath("notes/today.md", "")).toBe("notes/today.md");
  });
});

describe("headingSourceLine", () => {
  const contents = "# Guide\n\nbody\n\n## Details\n\nmore\n";

  it("finds a heading line case-insensitively", () => {
    expect(headingSourceLine(contents, "details")).toBe(5);
  });

  it("returns undefined for a missing heading", () => {
    expect(headingSourceLine(contents, "missing")).toBeUndefined();
  });

  it("skips a same-named heading inside a fenced code block", () => {
    const fenced = ["# Guide", "", "```md", "# Details", "```", "", "## Details", ""].join("\n");

    expect(headingSourceLine(fenced, "details")).toBe(7);
  });

  it("skips a same-named heading inside a tilde fence", () => {
    const fenced = ["~~~", "# Details", "~~~", "", "# Details", ""].join("\n");

    expect(headingSourceLine(fenced, "details")).toBe(5);
  });

  it("finds a top-level heading after an unclosed fence inside a list", () => {
    const contents = ["* item", "  ```md", "  code", "", "## Details", ""].join("\n");

    expect(headingSourceLine(contents, "details")).toBe(5);
  });
});
