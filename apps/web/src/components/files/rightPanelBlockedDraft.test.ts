import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface } from "../../rightPanelStore";
import { blockedDraftTargetForSurfaceChange } from "../chat/rightPanelBlockedDraft";

const environmentId = EnvironmentId.make("environment-a");

function fileSurface(relativePath: string): RightPanelSurface {
  return {
    id: `file:${relativePath}`,
    kind: "file",
    relativePath,
    revealLine: null,
    revealRequestId: 0,
  } as RightPanelSurface;
}

describe("blockedDraftTargetForSurfaceChange", () => {
  it("keys the blocked draft on the worktree cwd, not the project root", () => {
    expect(
      blockedDraftTargetForSurfaceChange({
        activeSurface: fileSurface("notes/today.md"),
        environmentId,
        effectiveCwd: "/repo/.worktrees/thread-1",
        next: { id: "files" },
      }),
    ).toEqual({
      environmentId,
      cwd: "/repo/.worktrees/thread-1",
      relativePath: "notes/today.md",
    });
  });

  it("does not treat reopening the same file as leaving its draft", () => {
    const surface = fileSurface("notes/today.md");
    const base = {
      activeSurface: surface,
      environmentId,
      effectiveCwd: "/repo",
    };

    expect(blockedDraftTargetForSurfaceChange({ ...base, next: { id: surface.id } })).toBeNull();
    expect(
      blockedDraftTargetForSurfaceChange({
        ...base,
        next: { relativePath: "notes/today.md" },
      }),
    ).toBeNull();
  });

  it.each([
    ["no active file", null, "/repo"],
    ["no cwd", fileSurface("notes/today.md"), null],
  ])("returns null for %s", (_label, activeSurface, effectiveCwd) => {
    expect(
      blockedDraftTargetForSurfaceChange({
        activeSurface,
        environmentId,
        effectiveCwd,
        next: { id: "files" },
      }),
    ).toBeNull();
  });

  it("ignores attachment previews and non-file surfaces", () => {
    expect(
      blockedDraftTargetForSurfaceChange({
        activeSurface: { ...fileSurface("image.png"), attachment: { id: "a" } } as never,
        environmentId,
        effectiveCwd: "/repo",
        next: { id: "files" },
      }),
    ).toBeNull();
    expect(
      blockedDraftTargetForSurfaceChange({
        activeSurface: { id: "diff", kind: "diff" } as RightPanelSurface,
        environmentId,
        effectiveCwd: "/repo",
        next: { id: "files" },
      }),
    ).toBeNull();
  });
});
