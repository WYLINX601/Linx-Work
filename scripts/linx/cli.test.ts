import { describe, expect, it } from "vite-plus/test";

import {
  LINX_E2E_UI_ARGS,
  RELEASE_CORE_TESTS,
  STATIC_CHECK_STEPS,
  buildLinxE2eScriptArgs,
  buildReleaseTestArgs,
  buildTestChangedArgs,
  buildTestUnitArgs,
} from "./cli.ts";

describe("linx CLI command builders", () => {
  it("builds changed-test arguments", () => {
    expect(
      buildTestChangedArgs({
        linxE2e: false,
        compact: false,
        format: false,
      }),
    ).toEqual([]);
    expect(
      buildTestChangedArgs({
        ref: "origin/main",
        concurrency: 2,
        timeout: 600,
        linxE2e: true,
        compact: true,
        format: true,
      }),
    ).toEqual([
      "origin/main",
      "--concurrency",
      "2",
      "--timeout",
      "600",
      "--linx-e2e",
      "--compact",
      "--format",
    ]);
  });

  it("builds targeted unit-test arguments", () => {
    expect(
      buildTestUnitArgs({
        paths: ["apps/server/src/linx/rpc.test.ts", "scripts/linx"],
        concurrency: 1,
        uncached: ["scripts/linx/cli.test.ts"],
      }),
    ).toEqual([
      "--concurrency",
      "1",
      "--uncached",
      "scripts/linx/cli.test.ts",
      "apps/server/src/linx/rpc.test.ts",
      "scripts/linx",
    ]);
  });

  it("builds Linx E2E script arguments", () => {
    expect(
      buildLinxE2eScriptArgs({
        mode: "smoke",
        providers: "pi,codex",
        report: ".e2e/smoke.json",
        keepHome: true,
        claudeEnvFromSettings: false,
        testAdmissionManifest: true,
        codexModel: "gpt-test",
        claudeModel: "claude-test",
        piModel: "pi-test",
        turnTimeoutMs: 30000,
      }),
    ).toEqual([
      "--mode",
      "smoke",
      "--providers",
      "pi,codex",
      "--report",
      ".e2e/smoke.json",
      "--keep-home",
      "--test-admission-manifest",
      "--codex-model",
      "gpt-test",
      "--claude-model",
      "claude-test",
      "--pi-model",
      "pi-test",
      "--turn-timeout-ms",
      "30000",
    ]);
    expect(LINX_E2E_UI_ARGS).toContain("scenarios/linx-expert-suite.e2e.ts");
  });

  it("keeps release tests bounded and explicit", () => {
    expect(buildReleaseTestArgs(1)).toEqual([
      "test",
      "run",
      "--maxWorkers",
      "1",
      ...RELEASE_CORE_TESTS,
    ]);
    expect(RELEASE_CORE_TESTS.length).toBeGreaterThan(0);
  });

  it("runs the full static gate in order", () => {
    expect(STATIC_CHECK_STEPS.map((step) => step.name)).toEqual([
      "format",
      "lint",
      "i18n",
      "knip",
      "typecheck",
    ]);
  });
});
