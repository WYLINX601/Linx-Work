import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import type { SidebarSuiteWorkspace } from "./SuiteWorkspaceSidebarGroup";
import { mergeSuiteWorkspaceRows, suiteWorkspaceThreadKeys } from "./suiteWorkspaceRows";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project");

function workspace(
  id: string,
  memberIds: readonly string[],
  status: "open" | "closed" = "open",
): SidebarSuiteWorkspace {
  return {
    environmentId,
    projectId,
    context: {
      suiteContextId: id,
      suiteId: "suite",
      name: id,
      status,
      canClose: true,
      seats: [],
      threads: memberIds.map((threadId) => ({
        threadId: ThreadId.make(threadId),
        title: threadId,
        memberKey: "specialist",
        active: status === "open",
        entryKind: "direct-member-root",
      })),
    },
  };
}

describe("Suite workspace sidebar rows", () => {
  it("interleaves whole Tasks at their newest member and removes every duplicate member row", () => {
    const threads = [
      "ordinary-new",
      "member-new",
      "ordinary-middle",
      "member-old",
      "ordinary-old",
      "closed-member",
    ].map((id, index) => ({
      ...makeThreadFixture({
        id: ThreadId.make(id),
        createdAt: `2026-12-${String(20 - index).padStart(2, "0")}T00:00:00.000Z`,
      }),
      environmentId,
    }));
    const byKey = new Map(
      threads.map((thread) => [scopedThreadKey(scopeThreadRef(environmentId, thread.id)), thread]),
    );
    const open = workspace("open-task", ["member-old", "member-new"]);
    const closed = workspace("closed-task", ["closed-member"], "closed");
    const rows = mergeSuiteWorkspaceRows(threads, [closed, open], byKey);
    expect(
      rows.map((row) =>
        row.kind === "thread" ? row.thread.id : row.workspace.context.suiteContextId,
      ),
    ).toEqual(["ordinary-new", "open-task", "ordinary-middle", "ordinary-old"]);
    expect(suiteWorkspaceThreadKeys([closed, open]).size).toBe(3);
  });

  it("keeps empty workspaces recoverable and scopes identical thread ids by environment", () => {
    const remote = {
      ...workspace("remote-task", ["shared-id"]),
      environmentId: EnvironmentId.make("remote"),
    };
    const localThread = { ...makeThreadFixture({ id: ThreadId.make("shared-id") }), environmentId };
    const rows = mergeSuiteWorkspaceRows(
      [localThread],
      [workspace("empty-task", []), remote],
      new Map(),
    );
    expect(
      rows.map((row) =>
        row.kind === "thread" ? row.thread.id : row.workspace.context.suiteContextId,
      ),
    ).toEqual(["empty-task", "remote-task", "shared-id"]);
  });
});

it("keeps reserved children, replays and unresolved Suite IDs out of ordinary rows", () => {
  const threads = [
    "linx:suite:v2:child:x",
    "linx:suite:v2:member:replay:y",
    "linx:suite:v2:unknown:z",
    "native-child",
    "native-child",
  ].map((id) => ({ ...makeThreadFixture({ id: ThreadId.make(id) }), environmentId }));
  expect(
    mergeSuiteWorkspaceRows(threads, [], new Map()).map(
      (row) => row.kind === "thread" && row.thread.id,
    ),
  ).toEqual(["native-child"]);
});
