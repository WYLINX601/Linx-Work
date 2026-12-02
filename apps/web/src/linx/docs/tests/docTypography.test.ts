// @effect-diagnostics nodeBuiltinImport:off - reads the typography stylesheet and source files from disk.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const CSS_PATH = NodeURL.fileURLToPath(new URL("../styles/doc-typography.css", import.meta.url));
const MARKDOWN_DIR = NodeURL.fileURLToPath(new URL("../markdown/", import.meta.url));

const FONT_SIZE_DECLARATION = /(?<![\w-])font-size\s*:\s*([^;]+);/gu;

async function typographyCss(): Promise<string> {
  return NodeFSP.readFile(CSS_PATH, "utf8");
}

describe("document typography", () => {
  it("exposes exactly the four knobs on the document surface", async () => {
    const css = await typographyCss();

    expect(css).toContain(".linx-doc-surface {");
    expect(css).toMatch(/--doc-font-size:\s*16px/u);
    expect(css).toMatch(/--doc-scale:\s*1\.2/u);
    expect(css).toMatch(/--doc-line-height:\s*1\.7/u);
    expect(css).toMatch(/--doc-max-width:\s*74ch/u);
  });

  it("routes every font-size through the four knobs", async () => {
    const css = await typographyCss();
    const declarations = [...css.matchAll(FONT_SIZE_DECLARATION)].map((match) => match[1]?.trim());

    expect(declarations.length).toBeGreaterThan(10);
    for (const value of declarations) {
      expect(value).toMatch(/var\(--doc-|inherit/u);
    }
  });

  it("derives heading sizes with calc from the base size and scale", async () => {
    const css = await typographyCss();

    expect(css).toMatch(
      /h1\s*\{[^}]*font-size:\s*calc\(var\(--doc-font-size\)[^;]*var\(--doc-scale\)/u,
    );
    expect(css).toMatch(
      /h2\s*\{[^}]*font-size:\s*calc\(var\(--doc-font-size\)[^;]*var\(--doc-scale\)/u,
    );
    expect(css).toMatch(
      /h3\s*\{[^}]*font-size:\s*calc\(var\(--doc-font-size\)[^;]*var\(--doc-scale\)/u,
    );
  });

  it("does not use group-has or peer-has selectors", async () => {
    const css = await typographyCss();

    expect(css).not.toContain("group-has-");
    expect(css).not.toContain("peer-has-");
  });

  it("rejects hard-coded inline font sizes in the markdown surface sources", async () => {
    const files = await listSourceFiles(MARKDOWN_DIR);

    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const source = await NodeFSP.readFile(file, "utf8");
      expect(source, file).not.toMatch(/fontSize\s*:\s*["'\d]/u);
    }
  });
});

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await NodeFSP.readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.(?:ts|tsx|css)$/u.test(entry.name) &&
        // Tests assert knob values; only production surfaces must read them.
        !/\.test\.(?:ts|tsx)$/u.test(entry.name) &&
        // The preference module defines the knobs; every consumer reads them from there.
        entry.name !== "DocTypography.ts",
    )
    .map((entry) => NodePath.join(entry.parentPath, entry.name));
}
