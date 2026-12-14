import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { NodeServices } from "@effect/platform-node";
import * as Option from "effect/Option";

import {
  readSuiteAdmissionManifest,
  SUITE_BUILD_ID,
  SUITE_HOST_ISOLATION_IMPLEMENTATION,
  suiteAdmissionAllows,
  suiteAdmissionSnapshot,
  type SuiteAdmissionManifest,
} from "./SuiteAdmissionManifest.ts";

const host = { build: SUITE_BUILD_ID, os: "darwin", arch: "arm64" };

const record = (overrides: Partial<SuiteAdmissionManifest["records"][number]> = {}) => ({
  id: "r1",
  build: SUITE_BUILD_ID,
  os: "darwin",
  arch: "arm64",
  entry: "direct-member-root" as const,
  driver: "pi",
  driverVersion: "1.0.0",
  scope: "scratch" as const,
  isolation: "managed-scratch" as const,
  hostImplementationVersion: SUITE_HOST_ISOLATION_IMPLEMENTATION,
  evidence: "evidence.json",
  ...overrides,
});

const manifest = (records: SuiteAdmissionManifest["records"]): SuiteAdmissionManifest => ({
  version: 1,
  records,
});

it("admits only exact host, scope, driver, isolation and live windows", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  const future = DateTime.formatIso(DateTime.makeUnsafe(now + 1_000));
  const past = DateTime.formatIso(DateTime.makeUnsafe(now - 1_000));
  const facts = {
    ...host,
    scope: "scratch" as const,
    entry: "direct-member-root" as const,
    driver: "pi",
    driverVersion: "1.0.0",
    isolation: "managed-scratch" as const,
  };
  assert.isTrue(suiteAdmissionAllows(manifest([record()]), facts, now));
  assert.isFalse(suiteAdmissionAllows(manifest([record({ evidence: " " })]), facts, now));
  assert.isFalse(
    suiteAdmissionAllows(manifest([record({ os: "windows" })]), { ...facts, os: "windows" }, now),
  );
  assert.isFalse(suiteAdmissionAllows(manifest([record({ build: "other" })]), facts, now));
  assert.isFalse(suiteAdmissionAllows(manifest([record({ driverVersion: "0.9.0" })]), facts, now));
  assert.isFalse(suiteAdmissionAllows(manifest([record({ validFrom: future })]), facts, now));
  assert.isFalse(suiteAdmissionAllows(manifest([record({ validUntil: past })]), facts, now));
  assert.isFalse(suiteAdmissionAllows(manifest([record({ revoked: true })]), facts, now));
});

it("summarizes scopes independently and fails closed for unsupported hosts", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  const value = suiteAdmissionSnapshot(
    manifest([record({ id: "a", scope: "project" }), record({ id: "b", scope: "scratch" })]),
    host,
    now,
  );
  assert.deepEqual(value, { projectLaunch: true, scratchLaunch: true, replay: false });
  const none = suiteAdmissionSnapshot(manifest([record({ os: "linux" })]), host, now);
  assert.deepEqual(none, { projectLaunch: false, scratchLaunch: false, replay: false });
});

it.effect("rejects malformed manifests", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    assert.isTrue(Option.isNone(yield* readSuiteAdmissionManifest(`${dir}/missing.json`)));
    assert.deepEqual(yield* readSuiteAdmissionManifest(dir), Option.some(manifest([])));
    for (const raw of [
      "not json",
      JSON.stringify({ version: 2, records: [] }),
      JSON.stringify({ version: 1, records: [{ id: "missing-fields" }] }),
    ]) {
      const path = `${dir}/admission.json`;
      yield* fs.writeFileString(path, raw);
      assert.deepEqual(yield* readSuiteAdmissionManifest(path), Option.some(manifest([])));
    }
    const valid = `${dir}/valid.json`;
    yield* fs.writeFileString(valid, JSON.stringify(manifest([record()])));
    assert.isTrue(Option.isSome(yield* readSuiteAdmissionManifest(valid)));
  }).pipe(Effect.provide(NodeServices.layer)),
);
