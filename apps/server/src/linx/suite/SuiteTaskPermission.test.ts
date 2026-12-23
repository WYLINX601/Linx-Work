import { expect, it } from "@effect/vitest";
import {
  isMalformedStoredTaskPermission,
  narrowSuiteTaskPermission,
  resolveRequestedTaskPermission,
  resolveSuiteTaskPermission,
  taskPermissionDenialReasons,
  type SuiteTaskPermissionFacts,
} from "./SuiteTaskPermission.ts";

const expert = {
  nativeTools: ["read_file", "write_file"],
  mcpGrants: [{ connectionId: "mcp-1", tools: ["search", "write"] }],
} as const;

const projectFacts: SuiteTaskPermissionFacts = {
  scope: "project",
  canReadProjectFiles: true,
  canWriteProjectFiles: true,
  policy: { maxActiveDelegations: 4 },
  seat: {},
  expert,
};

const scratchFacts: SuiteTaskPermissionFacts = {
  ...projectFacts,
  scope: "scratch",
};

it("defaults omitted task requests to safe no-write capability", () => {
  expect(resolveSuiteTaskPermission(undefined, projectFacts)).toEqual({
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
  expect(
    resolveSuiteTaskPermission(undefined, {
      ...projectFacts,
      canReadProjectFiles: false,
    }),
  ).toEqual({
    chat: true,
    read: false,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
});

it("does not inherit Expert tools when a task omits those fields", () => {
  expect(resolveSuiteTaskPermission({ read: true }, projectFacts)).toEqual({
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
});

it("intersects explicit read, MCP and native requests with user and Expert ceilings", () => {
  expect(
    resolveSuiteTaskPermission(
      {
        read: true,
        mcpTools: [{ connectionId: "mcp-1", tools: ["search", "forbidden"] }],
        nativeTools: ["read_file", "shell"],
      },
      { ...projectFacts, canReadProjectFiles: false },
    ),
  ).toEqual({
    chat: true,
    read: false,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
    nativeTools: ["read_file"],
  });
});

it("honors explicit read-only Suite policy without inferring caps from omitted legacy fields", () => {
  expect(
    resolveSuiteTaskPermission(
      { read: true, projectWrite: true, scratchWrite: true },
      {
        ...projectFacts,
        policy: { maxActiveDelegations: 4, sandbox: "read-only", workspaceIsolation: "shared" },
      },
    ),
  ).toMatchObject({ projectWrite: false, scratchWrite: false });
  expect(
    resolveSuiteTaskPermission(
      { scratchWrite: true },
      {
        ...scratchFacts,
        policy: { maxActiveDelegations: 4, sandbox: "read-only" },
      },
    ).scratchWrite,
  ).toBe(false);
  expect(
    resolveSuiteTaskPermission(
      { projectWrite: true },
      {
        ...projectFacts,
        policy: { maxActiveDelegations: 4, workspaceIsolation: "shared" },
      },
    ).projectWrite,
  ).toBe(true);
  expect(resolveSuiteTaskPermission({ scratchWrite: true }, scratchFacts).scratchWrite).toBe(true);
  expect(resolveSuiteTaskPermission({ projectWrite: true }, scratchFacts).projectWrite).toBe(false);
});

it("keeps an explicit read-only seat and missing write scope as hard caps", () => {
  expect(
    resolveSuiteTaskPermission(
      { projectWrite: true, scratchWrite: true },
      { ...projectFacts, seat: { sandbox: "read-only" } },
    ),
  ).toMatchObject({ projectWrite: false, scratchWrite: false });
  expect(
    resolveSuiteTaskPermission(
      { projectWrite: true },
      { ...projectFacts, canWriteProjectFiles: false },
    ).projectWrite,
  ).toBe(false);
  expect(
    resolveSuiteTaskPermission(
      { scratchWrite: true },
      { ...scratchFacts, canWriteProjectFiles: false },
    ).scratchWrite,
  ).toBe(false);
});

it("keeps external MCP disabled in Scratch and narrows child tasks to the parent", () => {
  const requested = {
    read: true,
    projectWrite: true,
    scratchWrite: true,
    mcpTools: [{ connectionId: "mcp-1", tools: ["write"] }],
    nativeTools: ["write_file", "read_file"],
  };
  const parent = resolveSuiteTaskPermission(requested, projectFacts);
  expect(resolveSuiteTaskPermission(requested, scratchFacts).mcpTools).toEqual([]);
  expect(
    narrowSuiteTaskPermission(
      parent,
      {
        read: true,
        projectWrite: true,
        mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
        nativeTools: ["read_file"],
      },
      projectFacts,
    ),
  ).toEqual({
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: true,
    mcpTools: [],
    nativeTools: ["read_file"],
  });
});

it("reserves only the requested user ceiling at Context open", () => {
  expect(
    resolveRequestedTaskPermission(undefined, {
      scope: "project",
      canReadProjectFiles: true,
      canWriteProjectFiles: true,
      seat: {},
    }),
  ).toEqual({
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
  expect(
    resolveRequestedTaskPermission(
      { chat: false, read: true, projectWrite: true },
      {
        scope: "project",
        canReadProjectFiles: true,
        canWriteProjectFiles: true,
        seat: {},
      },
    ),
  ).toEqual({
    chat: false,
    read: false,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
});

it("never lets a child or omitted request expand the parent permission", () => {
  const parent = resolveSuiteTaskPermission(
    {
      read: true,
      projectWrite: true,
      scratchWrite: true,
      mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
      nativeTools: ["read_file"],
    },
    projectFacts,
  );
  expect(narrowSuiteTaskPermission(parent, undefined, projectFacts)).toEqual({
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
  expect(
    narrowSuiteTaskPermission(
      parent,
      {
        read: true,
        projectWrite: true,
        scratchWrite: true,
        mcpTools: [{ connectionId: "mcp-1", tools: ["search", "write"] }],
        nativeTools: ["read_file", "write_file"],
      },
      projectFacts,
    ),
  ).toEqual({
    chat: true,
    read: true,
    scratchWrite: false,
    projectWrite: true,
    mcpTools: [{ connectionId: "mcp-1", tools: ["search"] }],
    nativeTools: ["read_file"],
  });
});

it("treats a denial object as zero capability and keeps legacy null undefined", () => {
  expect(resolveSuiteTaskPermission({ chat: false, read: true }, projectFacts)).toEqual({
    chat: false,
    read: false,
    scratchWrite: false,
    projectWrite: false,
    mcpTools: [],
    nativeTools: [],
  });
  expect(resolveSuiteTaskPermission(undefined, scratchFacts).mcpTools).toEqual([]);
});

it("reports capabilities removed by Suite, seat and Expert ceilings", () => {
  const requested = {
    read: true,
    projectWrite: true,
    scratchWrite: true,
    delegate: true,
    worktree: true,
    mcpTools: [{ connectionId: "mcp-1", tools: ["search", "missing"] }],
    nativeTools: ["read_file", "missing"],
  };
  const resolved = resolveSuiteTaskPermission(requested, {
    ...projectFacts,
    policy: { maxActiveDelegations: 4, sandbox: "read-only" },
  });
  expect(taskPermissionDenialReasons(requested, resolved)).toEqual([
    "scratchWrite",
    "projectWrite",
    "mcp:mcp-1/missing",
    "native:missing",
  ]);
});

it("distinguishes malformed persisted permissions from legacy null", () => {
  expect(isMalformedStoredTaskPermission(null)).toBe(false);
  expect(isMalformedStoredTaskPermission(undefined)).toBe(false);
  expect(isMalformedStoredTaskPermission("{")).toBe(true);
  expect(isMalformedStoredTaskPermission(JSON.stringify({ chat: true }))).toBe(true);
});
