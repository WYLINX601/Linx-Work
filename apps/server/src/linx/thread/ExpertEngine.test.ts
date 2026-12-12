import { expect, it } from "@effect/vitest";
import { allowsExpertDriver } from "./ExpertEngine.ts";

it("limits coordination and existing branch replay to Pi regardless of model brand", () => {
  for (const entry of ["coordinator-root", "isolated-replay"] as const) {
    expect(allowsExpertDriver(entry, "pi")).toBe(true);
    for (const driver of ["codex", "claudeAgent", "unknown"])
      expect(allowsExpertDriver(entry, driver)).toBe(false);
  }
});
it("keeps standalone and specialist eligibility independent of the coordinator", () => {
  for (const entry of ["standalone", "direct-member-root", "delegated-child"] as const) {
    for (const driver of ["pi", "codex", "claudeAgent"])
      expect(allowsExpertDriver(entry, driver)).toBe(true);
    expect(allowsExpertDriver(entry, "unknown")).toBe(false);
  }
});
