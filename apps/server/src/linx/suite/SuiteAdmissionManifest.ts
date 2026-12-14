import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import packageJson from "../../../package.json" with { type: "json" };
import type { SuiteSessionScope } from "./SuiteSessionAdmission.ts";

export const SUITE_BUILD_ID = packageJson.version;
export const SUITE_HOST_ISOLATION_IMPLEMENTATION = "1";

export const SuiteAdmissionEntry = Schema.Literals([
  "coordinator-root",
  "direct-member-root",
  "delegated-child",
]);
export type SuiteAdmissionEntry = typeof SuiteAdmissionEntry.Type;

export const SuiteAdmissionIsolation = Schema.Literals(["none", "worktree", "managed-scratch"]);
export type SuiteAdmissionIsolation = typeof SuiteAdmissionIsolation.Type;

const SuiteAdmissionRecord = Schema.Struct({
  id: Schema.String,
  build: Schema.String,
  os: Schema.String,
  arch: Schema.String,
  entry: SuiteAdmissionEntry,
  driver: Schema.String,
  driverVersion: Schema.String,
  scope: Schema.Literals(["project", "scratch", "replay"]),
  isolation: SuiteAdmissionIsolation,
  hostImplementationVersion: Schema.String,
  evidence: Schema.String,
  validFrom: Schema.optionalKey(Schema.String),
  validUntil: Schema.optionalKey(Schema.String),
  revoked: Schema.optionalKey(Schema.Boolean),
});

export const SuiteAdmissionManifest = Schema.Struct({
  version: Schema.Literal(1),
  records: Schema.Array(SuiteAdmissionRecord),
});
export type SuiteAdmissionManifest = typeof SuiteAdmissionManifest.Type;

export interface SuiteAdmissionHost {
  readonly build: string;
  readonly os: string;
  readonly arch: string;
}

export interface SuiteAdmissionExecutionFacts extends SuiteAdmissionHost {
  readonly scope: SuiteSessionScope;
  readonly entry: SuiteAdmissionEntry;
  readonly driver: string;
  readonly driverVersion: string;
  readonly isolation: SuiteAdmissionIsolation;
}

export interface SuiteAdmissionSnapshot {
  readonly projectLaunch: boolean;
  readonly scratchLaunch: boolean;
  readonly replay: boolean;
}

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(SuiteAdmissionManifest), {
  onExcessProperty: "error",
});

const inWindow = (record: SuiteAdmissionManifest["records"][number], now: number) => {
  if (record.revoked === true) return false;
  const from = record.validFrom === undefined ? null : Date.parse(record.validFrom);
  const until = record.validUntil === undefined ? null : Date.parse(record.validUntil);
  if (from !== null && (!Number.isFinite(from) || now < from)) return false;
  if (until !== null && (!Number.isFinite(until) || now > until)) return false;
  return true;
};

const hostMatches = (record: SuiteAdmissionManifest["records"][number], host: SuiteAdmissionHost) =>
  (host.os === "darwin" || host.os === "linux") &&
  record.evidence.trim().length > 0 &&
  record.build === host.build &&
  record.os === host.os &&
  record.arch === host.arch;

export const readSuiteAdmissionManifest = Effect.fn("SuiteAdmission.readManifest")(function* (
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // Only an absent file permits the platform default. An existing policy
  // that cannot be read or decoded grants no sessions.
  const denied = Option.some<SuiteAdmissionManifest>({ version: 1, records: [] });
  return yield* fs.readFileString(path).pipe(
    Effect.map((raw) => Option.orElse(decodeManifest(raw), () => denied)),
    Effect.catch((error) =>
      Effect.succeed(
        error.reason._tag === "NotFound" ? Option.none<SuiteAdmissionManifest>() : denied,
      ),
    ),
  );
});

export const suiteAdmissionSnapshot = (
  manifest: SuiteAdmissionManifest,
  host: SuiteAdmissionHost,
  now: number,
): SuiteAdmissionSnapshot => {
  const admitted = manifest.records.filter(
    (record) =>
      hostMatches(record, host) &&
      inWindow(record, now) &&
      record.hostImplementationVersion === SUITE_HOST_ISOLATION_IMPLEMENTATION,
  );
  return {
    projectLaunch: admitted.some((record) => record.scope === "project"),
    scratchLaunch: admitted.some((record) => record.scope === "scratch"),
    replay: admitted.some((record) => record.scope === "replay"),
  };
};

export const suiteAdmissionAllows = (
  manifest: SuiteAdmissionManifest,
  facts: SuiteAdmissionExecutionFacts,
  now: number,
) => {
  return manifest.records.some(
    (record) =>
      hostMatches(record, facts) &&
      inWindow(record, now) &&
      record.scope === facts.scope &&
      record.entry === facts.entry &&
      record.driver === facts.driver &&
      record.driverVersion === facts.driverVersion &&
      record.isolation === facts.isolation &&
      record.hostImplementationVersion === SUITE_HOST_ISOLATION_IMPLEMENTATION,
  );
};
