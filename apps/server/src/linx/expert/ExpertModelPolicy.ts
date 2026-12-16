import type {
  ExpertEngineReason,
  ExpertModelAvailabilityReason,
  ExpertModelFreshness,
  ExpertModelOptionStatus,
  ModelSelection,
  ProviderOptionSelections,
} from "@t3tools/contracts";
import {
  classifyProviderModelStartFailure,
  type ProviderAdapterModelStartReason,
} from "@t3tools/provider-core/server/ProviderAdapter";

import { type ExpertAvailabilitySnapshot } from "./ExpertAvailabilitySnapshot.ts";
import { type ExpertEntry } from "./ExpertAdmission.ts";
import { resolveExpertCatalogModel, type ExpertCatalogModel } from "./ExpertModelCatalog.ts";

export type ExpertModelStartFailureReason = ProviderAdapterModelStartReason;

export interface ExpertModelPolicyResult {
  readonly allowed: boolean;
  readonly status: "allowed" | "blocked";
  readonly reason: ExpertModelAvailabilityReason | null;
  readonly admissionReason: ExpertEngineReason | null;
  readonly freshness: ExpertModelFreshness | null;
  readonly options: ExpertModelOptionStatus;
  readonly admissionRevision: string;
  readonly catalogRevision: string;
  readonly snapshotRevision: string;
}

export interface ExpertModelPolicyInput {
  readonly snapshot: ExpertAvailabilitySnapshot;
  readonly entry: ExpertEntry;
  readonly selection: ModelSelection;
  readonly projectDisabled?: boolean;
  readonly bindingLocked?: boolean;
  readonly expectedSnapshotRevision?: string;
  readonly startupFailure?: ExpertModelStartFailureReason;
}

const optionSelections = (
  options: ProviderOptionSelections | undefined,
): ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> => {
  if (options === undefined) return [];
  if (Array.isArray(options)) return options;
  return Object.entries(options).flatMap(([id, value]) =>
    typeof value === "string" || typeof value === "boolean" ? [{ id, value }] : [],
  );
};

function validateExpertModelOptions(
  model: ExpertCatalogModel,
  options: ProviderOptionSelections | undefined,
): ExpertModelOptionStatus {
  const selections = optionSelections(options);
  if (selections.length === 0) return "valid";
  if (new Set(selections.map(({ id }) => id)).size !== selections.length) return "invalid";
  const descriptors = model.capabilities?.optionDescriptors;
  if (descriptors === undefined || descriptors.length === 0) return "deferred";
  for (const selection of selections) {
    const descriptor = descriptors.find(({ id }) => id === selection.id);
    if (descriptor === undefined) {
      if (model.freshness === "retained") return "deferred";
      return "invalid";
    }
    if (descriptor.type === "boolean") {
      if (typeof selection.value !== "boolean") return "invalid";
    } else if (
      typeof selection.value !== "string" ||
      !descriptor.options.some(({ id }) => id === selection.value)
    ) {
      return "invalid";
    }
  }
  return "valid";
}

export function evaluateExpertModelPolicy(input: ExpertModelPolicyInput): ExpertModelPolicyResult {
  const { snapshot, entry, selection } = input;
  const model = resolveExpertCatalogModel(snapshot.catalog, selection.model);
  const freshness = model?.freshness ?? null;
  const options = model ? validateExpertModelOptions(model, selection.options) : "deferred";
  const admission = snapshot.admission.byEntry[entry];
  let reason: ExpertModelAvailabilityReason | null = null;
  let admissionReason: ExpertEngineReason | null = null;

  if (
    input.expectedSnapshotRevision !== undefined &&
    input.expectedSnapshotRevision !== snapshot.snapshotRevision
  ) {
    reason = "CATALOG_CHANGED";
  } else if (input.projectDisabled === true) {
    reason = "PROJECT_DISABLED";
  } else if (input.bindingLocked === true) {
    reason = "BINDING_LOCKED";
  } else if (admission.state === "blocked") {
    reason = "EXPERT_ADMISSION_BLOCKED";
    admissionReason = admission.reason;
  } else if (admission.state !== "ready") {
    reason = "EXPERT_ADMISSION_BLOCKED";
    admissionReason = "CHECK_FAILED";
  } else if (input.startupFailure !== undefined) {
    reason = input.startupFailure;
  } else if (model === undefined) {
    reason = "MODEL_NOT_IN_CATALOG";
  } else if (options === "invalid") {
    reason = "MODEL_OPTIONS_INVALID";
  }

  return {
    allowed: reason === null,
    status: reason === null ? "allowed" : "blocked",
    reason,
    admissionReason,
    freshness,
    options,
    admissionRevision: snapshot.admissionRevision,
    catalogRevision: snapshot.catalogRevision,
    snapshotRevision: snapshot.snapshotRevision,
  };
}

export function classifyExpertModelStartFailure(
  error: unknown,
): ExpertModelStartFailureReason | null {
  return classifyProviderModelStartFailure(error);
}
