import { expect, it } from "@effect/vitest";
import { claudeExpertBuild, supportsCodexExpert } from "./ExpertHost.ts";

it("pins the tested Claude executable for the platform and architecture", () => {
  expect(claudeExpertBuild("darwin", "arm64")?.version).toBe("2.1.335");
  expect(claudeExpertBuild("linux", "x64")?.version).toBe("2.1.346");
  expect(claudeExpertBuild("linux", "arm64")).toBeUndefined();
  expect(claudeExpertBuild("win32", "x64")).toBeUndefined();
});
it("never reuses a Codex version attestation from a different host", () => {
  expect(supportsCodexExpert("darwin", "arm64", "0.177.3")).toBe(true);
  expect(supportsCodexExpert("linux", "x64", "0.174.0")).toBe(true);
  expect(supportsCodexExpert("linux", "x64", "0.177.3")).toBe(false);
  expect(supportsCodexExpert("linux", "x64", "0.173.0")).toBe(false);
  expect(supportsCodexExpert("win32", "x64", "0.174.0")).toBe(false);
});
