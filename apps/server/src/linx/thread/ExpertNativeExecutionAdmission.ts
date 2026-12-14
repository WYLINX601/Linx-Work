import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../../../package.json" with { type: "json" };

/**
 * W0 evidence gate for native Expert execution. Records are keyed by the exact host, driver
 * version and entry they were measured on, so a CLI upgrade or host change falls back to the
 * authenticated read-only Toolkit until it is measured again.
 */
export const EXPERT_NATIVE_EXECUTION_IMPLEMENTATION = "1";
export const EXPERT_NATIVE_EXECUTION_BUILD = packageJson.version;

export const ExpertNativeExecutionEntry = Schema.Literals([
  "standalone",
  "direct-member-root",
  "delegated-child",
  "coordinator-root",
]);
export type ExpertNativeExecutionEntry = typeof ExpertNativeExecutionEntry.Type;

export const ExpertNativeExecutionScope = Schema.Literals(["project", "scratch"]);
export type ExpertNativeExecutionScope = typeof ExpertNativeExecutionScope.Type;

const ExpertNativeExecutionRecord = Schema.Struct({
  build: Schema.String,
  os: Schema.Literals(["darwin", "linux"]),
  arch: Schema.String,
  driver: Schema.String,
  driverVersion: Schema.String,
  entry: ExpertNativeExecutionEntry,
  scope: ExpertNativeExecutionScope,
  implementationVersion: Schema.String,
  evidence: Schema.String,
  /**
   * W0 measured that tool subprocesses cannot read the provider credential or the private home.
   * Required for `claudeAgent`; absent keeps that driver on the read-only Toolkit.
   */
  credentialIsolation: Schema.optionalKey(Schema.Literal("verified")),
  /**
   * W0 measured that builtin tools cannot obtain the T3 MCP bearer token and cancellation reaps
   * descendants. Required for `pi`.
   */
  bridgeIsolation: Schema.optionalKey(Schema.Literal("verified")),
  validFrom: Schema.optionalKey(Schema.String),
  validUntil: Schema.optionalKey(Schema.String),
  revoked: Schema.optionalKey(Schema.Boolean),
});

export const ExpertNativeExecutionManifest = Schema.Struct({
  version: Schema.Literal(1),
  records: Schema.Array(ExpertNativeExecutionRecord),
});
export type ExpertNativeExecutionManifest = typeof ExpertNativeExecutionManifest.Type;

export interface ExpertNativeExecutionFacts {
  readonly build: string;
  readonly os: string;
  readonly arch: string;
  readonly driver: string;
  readonly driverVersion: string;
  readonly entry: ExpertNativeExecutionEntry;
  readonly scope: ExpertNativeExecutionScope;
}

export interface ExpertNativeExecutionDecision {
  readonly admitted: boolean;
  readonly reason:
    | "admitted"
    | "no-manifest"
    | "no-matching-record"
    | "outside-validity"
    | "revoked"
    | "host-unsupported"
    | "implementation-mismatch"
    | "credential-isolation-unproven"
    | "bridge-isolation-unproven";
}

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExpertNativeExecutionManifest),
  { onExcessProperty: "error" },
);

const inWindow = (record: ExpertNativeExecutionManifest["records"][number], now: number) => {
  if (record.revoked === true) return false;
  const from = record.validFrom === undefined ? null : Date.parse(record.validFrom);
  const until = record.validUntil === undefined ? null : Date.parse(record.validUntil);
  if (from !== null && (!Number.isFinite(from) || now < from)) return false;
  if (until !== null && (!Number.isFinite(until) || now > until)) return false;
  return true;
};

/**
 * Absent means unproven. A malformed or unreadable manifest is also unproven, never an implicit
 * grant, so an operator can only widen the gate by writing an exact record.
 */
export const readExpertNativeExecutionManifest = Effect.fn("ExpertNativeExecution.readManifest")(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(path).pipe(Effect.option);
    if (Option.isNone(raw)) return Option.none<ExpertNativeExecutionManifest>();
    return decodeManifest(raw.value);
  },
);

export const evaluateExpertNativeExecution = (
  manifest: ExpertNativeExecutionManifest | null,
  facts: ExpertNativeExecutionFacts,
  now: number,
): ExpertNativeExecutionDecision => {
  if (facts.os !== "darwin" && facts.os !== "linux")
    return { admitted: false, reason: "host-unsupported" };
  if (manifest === null) return { admitted: false, reason: "no-manifest" };
  const matching = manifest.records.filter(
    (record) =>
      record.build === facts.build &&
      record.os === facts.os &&
      record.arch === facts.arch &&
      record.driver === facts.driver &&
      record.driverVersion === facts.driverVersion &&
      record.entry === facts.entry &&
      record.scope === facts.scope &&
      record.evidence.trim().length > 0,
  );
  if (matching.length === 0) return { admitted: false, reason: "no-matching-record" };
  const live = matching.filter((record) => inWindow(record, now));
  if (live.length === 0) {
    const revoked = matching.some((record) => record.revoked === true);
    return { admitted: false, reason: revoked ? "revoked" : "outside-validity" };
  }
  if (
    live.some((record) => record.implementationVersion !== EXPERT_NATIVE_EXECUTION_IMPLEMENTATION)
  ) {
    return { admitted: false, reason: "implementation-mismatch" };
  }
  if (facts.driver === "claudeAgent" && live.some((r) => r.credentialIsolation !== "verified")) {
    return { admitted: false, reason: "credential-isolation-unproven" };
  }
  if (facts.driver === "pi" && live.some((r) => r.bridgeIsolation !== "verified")) {
    return { admitted: false, reason: "bridge-isolation-unproven" };
  }
  return { admitted: true, reason: "admitted" };
};
