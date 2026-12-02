import { describe, expect, it, vi } from "vite-plus/test";

import { matchingGitIgnoreRule, probeAnnotationIgnored } from "../annotationGitIgnore.ts";

const SIDECAR = ".linx/annotations/notes/today.md.json";

describe("matchingGitIgnoreRule", () => {
  it.each([
    ["directory rule", ".linx/\n"],
    ["bare directory name", ".linx\n"],
    ["root-anchored rule", "/.linx/\n"],
    ["annotations directory", ".linx/annotations\n"],
    ["globbed directory", "**/.linx/\n"],
  ])("matches the sidecar through a %s", (_label, rule) => {
    expect(matchingGitIgnoreRule(rule, SIDECAR)).toBe(rule.trim());
  });

  it("only lets a later negation re-include the annotations directory if its parent is included", () => {
    expect(matchingGitIgnoreRule(".linx/\n!.linx/annotations/\n", SIDECAR)).toBe(".linx/");
    expect(matchingGitIgnoreRule(".[l]inx/\n!.linx/annotations/\n", SIDECAR)).toBe(".[l]inx/");
    expect(matchingGitIgnoreRule(".[[:lower:]]inx/\n!.linx/annotations/\n", SIDECAR)).toBe(
      ".[[:lower:]]inx/",
    );
    expect(matchingGitIgnoreRule(".[!a]inx/\n!.linx/annotations/\n", SIDECAR)).toBe(".[!a]inx/");
    expect(
      matchingGitIgnoreRule(".linx/\n!.linx/\n.linx/*\n!.linx/annotations/\n", SIDECAR),
    ).toBeNull();
  });

  it("ignores rules that only match a sibling path", () => {
    expect(matchingGitIgnoreRule("dist/\n*.tmp\n", SIDECAR)).toBeNull();
  });
});

describe("probeAnnotationIgnored", () => {
  it("reports ignored when the server lists an annotations sidecar", async () => {
    const output = await probeAnnotationIgnored(SIDECAR, {
      listIgnoredFiles: async () => [SIDECAR],
      readFile: vi.fn(),
    });

    expect(output.exitCode).toBe(0);
  });

  it("ignores a sibling sidecar listing and falls back to the .gitignore", async () => {
    const output = await probeAnnotationIgnored(SIDECAR, {
      listIgnoredFiles: async () => [".linx/annotations/other.md.json"],
      readFile: async () => ({ exists: true, contents: "dist/\n" }),
    });

    expect(output.exitCode).toBe(1);
    expect(output.stdout).toBe("");
  });

  it("reports ignored when the server lists an ancestor annotations directory", async () => {
    for (const listed of [".linx/annotations", ".linx/annotations/", ".linx/"]) {
      const output = await probeAnnotationIgnored(SIDECAR, {
        listIgnoredFiles: async () => [listed],
        readFile: vi.fn(),
      });

      expect(output.exitCode).toBe(0);
    }
  });

  it("falls back to the root .gitignore when nothing exists to list", async () => {
    const output = await probeAnnotationIgnored(SIDECAR, {
      listIgnoredFiles: async () => [],
      readFile: async () => ({ exists: true, contents: ".linx/\n" }),
    });

    expect(output.exitCode).toBe(0);
    expect(output.stdout).toContain(".linx/");
  });

  it("reports not ignored when both probes answer and no rule matches", async () => {
    const output = await probeAnnotationIgnored(SIDECAR, {
      listIgnoredFiles: async () => [],
      readFile: async () => ({ exists: true, contents: "dist/\n" }),
    });

    expect(output.exitCode).toBe(1);
  });

  it("reports unknown when neither probe is available", async () => {
    const output = await probeAnnotationIgnored(SIDECAR, {
      listIgnoredFiles: async () => null,
      readFile: async () => null,
    });

    expect(output.exitCode).toBe(2);
  });
});
