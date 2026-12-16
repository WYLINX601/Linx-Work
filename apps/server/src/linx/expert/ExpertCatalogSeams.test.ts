// @effect-diagnostics nodeBuiltinImport:off - seam checks read source files directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

const read = (relativePath: string) =>
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, relativePath), "utf8").replace(
    /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    "",
  );

it("keeps Expert policy and runtime entry points on canonical snapshots and catalogs", () => {
  const files = [
    "ExpertAdmission.ts",
    "ExpertAvailabilitySnapshot.ts",
    "ExpertModelPolicy.ts",
    "../thread/ExpertEngine.ts",
    "../suite/SuiteV2ExecutionPolicy.ts",
    "../rpc.ts",
  ];
  for (const file of files) {
    const source = read(file);
    assert.notMatch(source, /\.models\b/, `${file} must not read raw provider model arrays`);
    if (file !== "../thread/ExpertEngine.ts") {
      assert.notMatch(
        source,
        /assertStandaloneExpertProvider/,
        `${file} must not rerun Harness admission for a model`,
      );
    }
  }
});

it("keeps ProviderRegistry as the only Expert model catalog owner", () => {
  const catalog = read("ExpertModelCatalog.ts");
  assert.match(catalog, /provider\.models/);
  assert.match(catalog, /freshness/);

  const registry = read("../../provider/ProviderRegistry.ts");
  assert.match(registry, /getExpertModelCatalog/);
  assert.match(registry, /refreshExpertCatalog/);
  assert.match(registry, /makeExpertAvailabilitySnapshot/);
});

it("keeps provider adapters from writing or refreshing the Expert catalog", () => {
  const adapters = [
    "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts",
    "../../orchestration-v2/Adapters/CodexAdapterV2.ts",
    "../../../../../packages/provider-pi/src/server/adapter.ts",
  ];
  for (const file of adapters) {
    const source = read(file);
    assert.notMatch(source, /ProviderRegistry/);
    assert.notMatch(source, /refreshExpertCatalog/);
    assert.notMatch(source, /expertSnapshots/);
    assert.match(source, /ProviderAdapterModelStartError/);
  }
});
