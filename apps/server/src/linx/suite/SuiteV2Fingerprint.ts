// @effect-diagnostics nodeBuiltinImport:off - immutable Suite snapshots use synchronous SHA-256.
import * as NodeCrypto from "node:crypto";
import { LinxSuiteV2Configuration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { canonicalExpertV2Json } from "../expert/ExpertV2Fingerprint.ts";

const ResolvedSeat = Schema.Struct({
  memberKey: Schema.NonEmptyString,
  expertId: Schema.NonEmptyString,
  revision: Schema.Int,
  snapshotId: Schema.NonEmptyString,
  contentHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  assemblyHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});

export const SuiteV2SnapshotContent = Schema.Struct({
  version: Schema.Literal(2),
  suiteId: Schema.NonEmptyString,
  suiteRevision: Schema.Int,
  configuration: LinxSuiteV2Configuration,
  resolvedSeats: Schema.Array(ResolvedSeat),
});
export type SuiteV2SnapshotContent = typeof SuiteV2SnapshotContent.Type;

export const fingerprintSuiteV2 = (content: SuiteV2SnapshotContent) => {
  const canonical = canonicalExpertV2Json({
    ...content,
    resolvedSeats: [...content.resolvedSeats].sort((left, right) =>
      Buffer.compare(Buffer.from(left.memberKey), Buffer.from(right.memberKey)),
    ),
  });
  const contentHash = NodeCrypto.createHash("sha256")
    .update("linx-suite/2\0")
    .update(canonical)
    .digest("hex");
  return { canonical, contentHash, suiteSnapshotId: `ssnap_${contentHash.slice(0, 32)}` };
};
