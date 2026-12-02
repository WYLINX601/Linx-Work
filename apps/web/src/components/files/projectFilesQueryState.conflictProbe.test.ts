import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const readFile = vi.hoisted(() => vi.fn((target: unknown) => target));

vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    readFile,
    optimisticFile: vi.fn(),
  },
}));

import {
  EXCALIDRAW_READ_FILE_MAX_BYTES,
  getProjectFileConflictReadAtom,
} from "./projectFilesQueryState";

describe("getProjectFileConflictReadAtom", () => {
  const environmentId = EnvironmentId.make("conflict-probe");

  it("tolerates a missing file so an external deletion is a readable disk state", () => {
    getProjectFileConflictReadAtom(environmentId, "/repo", "notes/today.md");

    expect(readFile).toHaveBeenCalledWith({
      environmentId,
      input: { cwd: "/repo", relativePath: "notes/today.md", allowMissing: true },
    });
  });

  it("keeps the excalidraw read ceiling on the probe", () => {
    getProjectFileConflictReadAtom(environmentId, "/repo", "flow.excalidraw");

    expect(readFile).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        cwd: "/repo",
        relativePath: "flow.excalidraw",
        allowMissing: true,
        maxBytes: EXCALIDRAW_READ_FILE_MAX_BYTES,
      },
    });
  });
});
