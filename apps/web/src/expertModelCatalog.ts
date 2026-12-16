import type { ExpertModelCatalogModel, ServerProvider } from "@t3tools/contracts";

export function expertCatalogModels(
  provider: ServerProvider,
): ReadonlyArray<ExpertModelCatalogModel> {
  return provider.expertCatalog?.models ?? [];
}

export function expertCatalogProvider(provider: ServerProvider): ServerProvider {
  return { ...provider, models: expertCatalogModels(provider) };
}
