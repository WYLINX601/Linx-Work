import { expect, it } from "@effect/vitest";
import { seatAccess } from "./SuiteSeatAccess.ts";

const writable = { sandbox: "workspace-write", workspaceIsolation: "worktree" } as const;
const shared = { sandbox: "read-only", workspaceIsolation: "shared" } as const;

it("narrows foreground and child seats before allocating a directory", () => {
  expect(seatAccess(writable, {}, "project", true)).toBe("worktree");
  expect(seatAccess(writable, {}, "project", false)).toBeNull();
  for (const write of [true, false]) {
    expect(seatAccess(writable, { sandbox: "read-only" }, "project", write)).toBe("root");
    expect(seatAccess(writable, { sandbox: "read-only" }, "scratch", write)).toBe(
      "managed-scratch",
    );
    expect(seatAccess(writable, {}, "scratch", write)).toBe("managed-scratch");
    expect(seatAccess(shared, { runtimeMode: "auto-accept-edits" }, "scratch", write)).toBeNull();
    expect(seatAccess(shared, {}, "scratch", write)).toBe("managed-scratch");
    expect(seatAccess(shared, { sandbox: "workspace-write" }, "project", write)).toBeNull();
  }
  for (const runtimeMode of ["auto", "full-access", "auto-accept-edits"] as const) {
    expect(seatAccess(writable, { sandbox: "read-only", runtimeMode }, "project", true)).toBeNull();
  }
});

it("defaults omitted policy fields to read-only shared access", () => {
  expect(seatAccess({}, {}, "project", true)).toBe("root");
  expect(seatAccess({}, {}, "scratch", true)).toBe("managed-scratch");
  expect(seatAccess({}, { sandbox: "workspace-write" }, "project", true)).toBeNull();
  expect(seatAccess({}, { sandbox: "workspace-write" }, "scratch", true)).toBeNull();
  expect(seatAccess({ sandbox: "workspace-write" }, {}, "project", true)).toBeNull();
});
