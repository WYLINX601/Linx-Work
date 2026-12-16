import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import {
  expertEngineReason,
  allowsExpertDriver,
  expertEngineProbesEnabled,
} from "./ExpertEngine.ts";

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

it("distinguishes role, host, account, installation, authentication and stale catalog failures", () => {
  const mac = { platform: "darwin", architecture: "arm64", probes: false };
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    version: "0.177.3",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-12-12T12:00:00Z",
    status: "ready",
    models: [],
    skills: [],
    slashCommands: [],
  };
  const check = (override: Partial<ServerProvider>) =>
    expertEngineReason({ ...provider, ...override }, true, "standalone", mac);
  expect(check({})).toBeNull();
  expect(expertEngineReason(provider, false, "standalone", mac)).toBe("PROFILE_INVALID");
  expect(expertEngineReason(provider, true, "coordinator-root", mac)).toBe("ROLE_RESTRICTED");
  expect(check({ driver: ProviderDriverKind.make("claudeAgent"), version: "2.1.335" })).toBeNull();
  expect(check({ driver: ProviderDriverKind.make("pi"), version: "1.5.2" })).toBeNull();
  expect(expertEngineReason(provider, true, "standalone", { ...mac, platform: "linux" })).toBe(
    "HOST_RESTRICTED",
  );
  expect(check({ driver: ProviderDriverKind.make("acpRegistry") })).toBe("DRIVER_UNSUPPORTED");
  expect(check({ enabled: false })).toBe("DISABLED");
  expect(check({ installed: false })).toBe("NOT_INSTALLED");
  expect(check({ auth: { status: "unknown" } })).toBe("AUTH_REQUIRED");
  expect(check({ version: "0.0.1" })).toBe("VERSION_UNSUPPORTED");
  expect(check({ modelsRetained: true })).toBeNull();
  expect(check({ models: [] })).toBeNull();
});
