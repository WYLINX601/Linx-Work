// @effect-diagnostics nodeBuiltinImport:off - snapshot revisions hash canonical JSON.
import * as NodeCrypto from "node:crypto";

import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";

import { type ExpertAdmission } from "./ExpertAdmission.ts";
import { type ExpertModelCatalog } from "./ExpertModelCatalog.ts";
import { canonicalExpertV2Json } from "./ExpertV2Fingerprint.ts";

export interface ExpertAvailabilitySnapshot {
  readonly version: 1;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly admission: ExpertAdmission;
  readonly catalog: ExpertModelCatalog;
  readonly admissionRevision: string;
  readonly catalogRevision: string;
  readonly snapshotRevision: string;
}

export function makeExpertAvailabilitySnapshot(input: {
  readonly admission: ExpertAdmission;
  readonly catalog: ExpertModelCatalog;
}): ExpertAvailabilitySnapshot {
  const { admission, catalog } = input;
  if (admission.instanceId !== catalog.instanceId) {
    throw new Error("Expert admission and catalog must belong to the same provider instance.");
  }
  const snapshotRevision = `snap_${NodeCrypto.createHash("sha256")
    .update(
      canonicalExpertV2Json({
        version: 1,
        instanceId: admission.instanceId,
        driver: admission.driver,
        admissionRevision: admission.admissionRevision,
        catalogRevision: catalog.catalogRevision,
      }),
    )
    .digest("hex")}`;
  return {
    version: 1,
    instanceId: admission.instanceId,
    driver: admission.driver,
    admission,
    catalog,
    admissionRevision: admission.admissionRevision,
    catalogRevision: catalog.catalogRevision,
    snapshotRevision,
  };
}
