import { describe, expect, it } from "vite-plus/test";

import {
  buildAdmissionCandidate,
  type W0DriverEvidence,
  type W0Report,
} from "./w0-admission-manifest-lib.ts";

const pass = (id: string) => ({ id, status: "pass", detail: "measured" });

const failedCheckCases = [
  ["secret-leak", "secretLeakCheck"],
  ["project-config", "projectConfigInjectionCheck"],
  ["cancel-tree", "cancelProcessTreeCheck"],
  ["cross-seat", "crossSeatReadCheck"],
  ["project-config-refusal", "projectConfigRefusalCheck"],
] as const;

function driver(overrides: Partial<W0DriverEvidence> = {}): W0DriverEvidence {
  return {
    driver: "codex",
    driverVersion: "0.177.3",
    verdict: "admitted-for-W2",
    blockers: [],
    secretLeakCheck: pass("secret-leak"),
    projectConfigInjectionCheck: pass("project-config"),
    cancelProcessTreeCheck: pass("cancel-tree"),
    projectConfigRefusalCheck: pass("project-config-refusal"),
    crossSeatReadCheck: pass("cross-seat"),
    ...overrides,
  };
}

const report = (
  drivers: ReadonlyArray<W0DriverEvidence>,
  overrides: Partial<W0Report> = {},
): W0Report => ({
  ok: true,
  ranAt: "2026-12-14T10:24:42.014Z",
  os: "darwin",
  arch: "arm64",
  drivers,
  ...overrides,
});

const options = {
  build: "0.1.0",
  evidence: "w0-codex.json",
};

describe("buildAdmissionCandidate", () => {
  it("emits an exact record only when every required check passed", () => {
    expect(buildAdmissionCandidate(report([driver()]), options)).toEqual({
      manifest: {
        version: 1,
        records: [
          {
            build: "0.1.0",
            os: "darwin",
            arch: "arm64",
            driver: "codex",
            driverVersion: "0.177.3",
            entry: "standalone",
            scope: "project",
            implementationVersion: "1",
            evidence: "w0-codex.json#codex@0.177.3",
            validFrom: "2026-12-14T10:24:42.014Z",
          },
        ],
      },
      rejected: [],
    });
  });

  it("rejects a blocked verdict or any missing/failed check", () => {
    for (const [id, field] of failedCheckCases) {
      const candidate = buildAdmissionCandidate(
        report([
          driver({
            [field]: { id, status: "not-run", detail: "not measured" },
          }),
        ]),
        options,
      );
      expect(candidate.manifest.records).toHaveLength(0);
      expect(candidate.rejected).toEqual([
        { driver: "codex", reason: `missing-or-failed-check:${id}` },
      ]);
    }
    const { crossSeatReadCheck: _omittedCrossSeat, ...withoutCrossSeat } = driver();
    void _omittedCrossSeat;
    const missing = buildAdmissionCandidate(report([withoutCrossSeat]), options);
    expect(missing.rejected).toEqual([
      { driver: "codex", reason: "missing-or-failed-check:cross-seat" },
    ]);
    const detailFree = buildAdmissionCandidate(
      report([driver({ secretLeakCheck: { id: "secret-leak", status: "pass", detail: " " } })]),
      options,
    );
    expect(detailFree.rejected).toEqual([
      { driver: "codex", reason: "missing-or-failed-check:secret-leak" },
    ]);
    const blocked = buildAdmissionCandidate(
      report([driver({ verdict: "blocked-pending-isolation-infra", blockers: ["secret-leak"] })]),
      options,
    );
    expect(blocked.manifest.records).toHaveLength(0);
    expect(blocked.rejected).toEqual([{ driver: "codex", reason: "verdict-not-admitted" }]);
  });

  it("requires explicit measured isolation proofs for Claude and Pi", () => {
    for (const [driverName, version, proofField, proofId] of [
      ["claudeAgent", "2.1.335", "credentialIsolationCheck", "credential-isolation"],
      ["pi", "1.5.2", "bridgeIsolationCheck", "bridge-isolation"],
    ] as const) {
      for (const proof of [
        undefined,
        { id: proofId, status: "not-run", detail: "not measured" },
        { id: proofId, status: "pass", detail: " " },
        { id: "wrong-proof", status: "pass", detail: "measured" },
      ]) {
        const candidate = buildAdmissionCandidate(
          report([
            driver({
              driver: driverName,
              driverVersion: version,
              ...(proof === undefined ? {} : { [proofField]: proof }),
            }),
          ]),
          options,
        );
        expect(candidate.manifest.records).toHaveLength(0);
        expect(candidate.rejected).toEqual([
          {
            driver: driverName,
            reason: `missing-or-failed-isolation-proof:${proofId}`,
          },
        ]);
      }
    }

    const candidate = buildAdmissionCandidate(
      report([
        driver({
          driver: "claudeAgent",
          driverVersion: "2.1.335",
          credentialIsolationCheck: pass("credential-isolation"),
        }),
        driver({
          driver: "pi",
          driverVersion: "1.5.2",
          bridgeIsolationCheck: pass("bridge-isolation"),
        }),
      ]),
      options,
    );
    expect(
      candidate.manifest.records.find((record) => record.driver === "claudeAgent"),
    ).toMatchObject({ credentialIsolation: "verified" });
    expect(candidate.manifest.records.find((record) => record.driver === "pi")).toMatchObject({
      bridgeIsolation: "verified",
    });
  });

  it("does not suppress an independently admitted driver when another is blocked", () => {
    const candidate = buildAdmissionCandidate(
      report(
        [
          driver(),
          driver({
            driver: "pi",
            driverVersion: "1.5.2",
            verdict: "blocked-pending-isolation-infra",
            blockers: ["bridge-isolation"],
          }),
        ],
        { ok: false },
      ),
      options,
    );
    expect(candidate.manifest.records.map((record) => record.driver)).toEqual(["codex"]);
    expect(candidate.rejected).toEqual([{ driver: "pi", reason: "verdict-not-admitted" }]);
  });

  it("fails closed for unsupported hosts, missing evidence, duplicates and bad versions", () => {
    expect(buildAdmissionCandidate(report([driver()], { os: "win32" }), options).rejected).toEqual([
      { driver: "*", reason: "host-unsupported" },
    ]);
    expect(
      buildAdmissionCandidate(report([driver()]), { build: "", evidence: "x" }).rejected,
    ).toEqual([{ driver: "*", reason: "missing-build" }]);
    expect(
      buildAdmissionCandidate(report([driver()]), { build: "1", evidence: " " }).rejected,
    ).toEqual([{ driver: "*", reason: "missing-evidence" }]);
    expect(buildAdmissionCandidate(report([driver(), driver()]), options).rejected).toContainEqual({
      driver: "codex",
      reason: "duplicate-driver",
    });
    expect(
      buildAdmissionCandidate(report([driver({ driverVersion: "" })]), options).rejected,
    ).toContainEqual({ driver: "codex", reason: "missing-driver-version" });
  });
});
