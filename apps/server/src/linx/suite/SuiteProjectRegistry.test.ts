import { LinxSuiteProjectRelativePath, type LinxSuiteProjectRegistry } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import {
  canReadSuiteReference,
  resolveSuiteScope,
  suiteReferenceGrant,
  validSuiteProjectRegistry,
} from "./SuiteProjectRegistry.ts";

const folder = (root: string, readers: ReadonlyArray<string> | null = null) => ({
  root,
  readers,
  definition: "definition.md",
  index: "index.md",
});
const seat = { suiteId: "suite-a", memberKey: "product" };
const registry = {
  readers: null,
  projectEntry: "welcome.md",
  projectIndex: "index.md",
  initiatives: [{ initiativeId: "initiative-a", ...folder("work/a", ["member-a"]) }],
  tasks: [
    { taskId: "task-a", initiativeId: "initiative-a", ...folder("work/a/task-a") },
    { taskId: "task-b", initiativeId: "initiative-a", ...folder("work/a/task-b") },
    { taskId: "standalone", ...folder("standalone") },
  ],
  references: [
    { relativePath: "work/a/index.md", readers: null, seats: null },
    { relativePath: "work/a/task-a/notes.md", readers: ["member-a"], seats: [seat] },
    { relativePath: "work/a/task-b/notes.md", readers: null, seats: null },
    { relativePath: "welcome.md", readers: null, seats: null },
  ],
} satisfies LinxSuiteProjectRegistry;
const task = { kind: "task", taskId: "task-a", initiativeId: "initiative-a" } as const;

it("requires a registered task's exact parent and inherits the parent's current grant", () => {
  expect(validSuiteProjectRegistry(registry)).toBe(true);
  expect(resolveSuiteScope(registry, task, "member-a")?.folder?.root).toBe("work/a/task-a");
  expect(resolveSuiteScope(registry, task, "member-b")).toBeNull();
  expect(resolveSuiteScope(registry, { kind: "task", taskId: "task-a" }, "member-a")).toBeNull();
  expect(resolveSuiteScope(registry, { ...task, initiativeId: "other" }, "member-a")).toBeNull();
  expect(resolveSuiteScope(null, task, "member-a")).toBeNull();
  expect(
    resolveSuiteScope(registry, { kind: "task", taskId: "standalone" }, "member-b")?.folder?.root,
  ).toBe("standalone");
  expect(
    validSuiteProjectRegistry({
      ...registry,
      tasks: [{ taskId: "unowned", ...folder("work/a/task-a") }],
    }),
  ).toBe(false);
});

it("permits only registered project, parent and current scope references with matching actor and seat", () => {
  const current = resolveSuiteScope(registry, task, "member-a")!;
  expect(suiteReferenceGrant(registry, current, "welcome.md")).toBeDefined();
  expect(suiteReferenceGrant(registry, current, "work/a/index.md")).toBeDefined();
  expect(suiteReferenceGrant(registry, current, "work/a/task-b/notes.md")).toBeUndefined();
  expect(suiteReferenceGrant(registry, {}, "work/a/task-a/notes.md")).toBeUndefined();
  expect(suiteReferenceGrant(null, {}, "unregistered.md")).toBeUndefined();

  const grant = suiteReferenceGrant(registry, current, "work/a/task-a/notes.md")!;
  expect(canReadSuiteReference(grant, "member-a", seat)).toBe(true);
  expect(canReadSuiteReference(grant, "member-a")).toBe(false);
  expect(canReadSuiteReference(grant, "member-a", { ...seat, suiteId: "suite-b" })).toBe(false);
  expect(canReadSuiteReference(grant, "member-b", seat)).toBe(false);

  expect(
    suiteReferenceGrant({ ...registry, references: [] }, current, "work/a/task-a/notes.md"),
  ).toBeUndefined();
});

it("rejects path aliases before filesystem normalization", () => {
  const valid = Schema.is(LinxSuiteProjectRelativePath);
  for (const invalid of [
    "~/secret.md",
    "docs/../secret.md",
    "docs//secret.md",
    "docs/名称\u2028/../secret.md",
  ]) {
    expect(valid(invalid)).toBe(false);
  }
  expect(valid("docs/名称.md")).toBe(true);
});
