import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { allowsExpertDriver, expertEngineProbesEnabled } from "./ExpertEngine.ts";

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

it.effect("keeps experimental standalone engines separate from the Suite switch", () =>
  Effect.gen(function* () {
    for (const value of [undefined, "false", "invalid", "true"]) {
      const env = {
        LINX_ENABLE_SUITE_EXECUTION: "true",
        ...(value === undefined ? {} : { LINX_ENABLE_EXPERT_ENGINE_PROBES: value }),
      };
      const actual = yield* expertEngineProbesEnabled.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      );
      expect(actual).toBe(value === "true");
    }
  }),
);
