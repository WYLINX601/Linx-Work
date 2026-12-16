// @effect-diagnostics nodeBuiltinImport:off - catalog revisions hash canonical JSON.
import * as NodeCrypto from "node:crypto";

import type {
  ExpertModelCatalog as ExpertModelCatalogContract,
  ExpertModelCatalogModel,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";

import { canonicalExpertV2Json } from "./ExpertV2Fingerprint.ts";

export type ExpertCatalogModel = ExpertModelCatalogModel;
export type ExpertModelCatalog = ExpertModelCatalogContract;

const jsonValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .map(([key, child]) => [key, jsonValue(child)]),
    );
  }
  return value;
};

const catalogModel = (
  model: ServerProviderModel,
  retainedSlugs: ReadonlySet<string>,
): ExpertCatalogModel => ({
  ...model,
  capabilities:
    model.capabilities === null
      ? null
      : (jsonValue(model.capabilities) as ServerProviderModel["capabilities"]),
  freshness: retainedSlugs.has(model.slug) ? "retained" : "live",
});

export function makeExpertModelCatalog(input: {
  readonly instanceId: ProviderInstanceId;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly retainedSlugs: ReadonlySet<string>;
}): ExpertModelCatalog {
  const models = input.models
    .filter((model) => model.slug !== "default")
    .map((model) => catalogModel(model, input.retainedSlugs));
  const revisionInput = {
    version: 1,
    instanceId: input.instanceId,
    models,
  };
  return {
    version: 1,
    instanceId: input.instanceId,
    catalogRevision: `cat_${NodeCrypto.createHash("sha256")
      .update(canonicalExpertV2Json(revisionInput))
      .digest("hex")}`,
    models,
  };
}

export function buildExpertModelCatalog(
  provider: ServerProvider,
  retainedSlugs: ReadonlySet<string> = new Set(),
): ExpertModelCatalog {
  return makeExpertModelCatalog({
    instanceId: provider.instanceId,
    models: provider.models,
    retainedSlugs,
  });
}

export function resolveExpertCatalogModel(
  catalog: ExpertModelCatalog,
  requested: string,
): ExpertCatalogModel | undefined {
  const exact = catalog.models.find((model) => model.slug === requested);
  if (exact) return exact;
  const aliases = catalog.models.filter((model) => model.aliases?.includes(requested));
  return aliases.length === 1 ? aliases[0] : undefined;
}
