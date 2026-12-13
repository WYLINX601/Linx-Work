import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { isMainListThread, suiteV2ThreadRole } from "./SuiteThreadRole.ts";

it("limits Suite shell rows without erasing delegated lineage or native subagents", () => {
  const child = ThreadId.make("linx:suite:v2:child:task");
  expect(suiteV2ThreadRole(child)).toBe("delegated-child");
  expect(isMainListThread(child)).toBe(false);
  for (const suffix of ["member:replay:x", "unknown:x"]) {
    expect(isMainListThread(ThreadId.make("linx:suite:v2:" + suffix))).toBe(false);
  }
  for (const id of ["linx:suite:v2:member:x", "linx:suite:v2:coordinator:x", "native-child"]) {
    expect(isMainListThread(ThreadId.make(id))).toBe(true);
  }
});
