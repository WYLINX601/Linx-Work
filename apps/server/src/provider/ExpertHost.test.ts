import { expect, it } from "@effect/vitest";
import { supportsClaudeExpert, supportsCodexExpert } from "./ExpertHost.ts";

it("accepts Claude CLI versions >= 2.1.0 on darwin and linux", () => {
  expect(supportsClaudeExpert("darwin", "arm64", "2.1.0")).toBe(true);
  expect(supportsClaudeExpert("darwin", "arm64", "2.1.335")).toBe(true);
  expect(supportsClaudeExpert("darwin", "arm64", "2.2.0")).toBe(true);
  expect(supportsClaudeExpert("linux", "x64", "2.1.346")).toBe(true);
  expect(supportsClaudeExpert("linux", "arm64", "2.1.346")).toBe(true);
  expect(supportsClaudeExpert("darwin", "arm64", "2.0.99")).toBe(false);
  expect(supportsClaudeExpert("win32", "x64", "2.1.346")).toBe(false);
  expect(supportsClaudeExpert("darwin", "arm64", null)).toBe(false);
});

it("accepts Codex CLI versions >= 0.174.0 on darwin and linux", () => {
  expect(supportsCodexExpert("darwin", "arm64", "0.177.3")).toBe(true);
  expect(supportsCodexExpert("darwin", "arm64", "0.180.0")).toBe(true);
  expect(supportsCodexExpert("linux", "x64", "0.174.0")).toBe(true);
  expect(supportsCodexExpert("linux", "x64", "0.177.3")).toBe(true);
  expect(supportsCodexExpert("linux", "x64", "0.173.9")).toBe(false);
  expect(supportsCodexExpert("win32", "x64", "0.177.3")).toBe(false);
  expect(supportsCodexExpert("darwin", "arm64", undefined)).toBe(false);
});
