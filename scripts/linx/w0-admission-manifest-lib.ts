export interface W0ReportCheck {
  readonly id?: string;
  readonly title?: string;
  readonly status?: string;
  readonly detail?: string;
}

export interface W0DriverEvidence {
  readonly driver?: string;
  readonly driverVersion?: string;
  readonly model?: string;
  readonly verdict?: string;
  readonly blockers?: ReadonlyArray<string>;
  readonly secretLeakCheck?: W0ReportCheck;
  readonly projectConfigInjectionCheck?: W0ReportCheck;
  readonly cancelProcessTreeCheck?: W0ReportCheck;
  readonly projectConfigRefusalCheck?: W0ReportCheck;
  readonly crossSeatReadCheck?: W0ReportCheck;
  readonly credentialIsolationCheck?: W0ReportCheck;
  readonly bridgeIsolationCheck?: W0ReportCheck;
}

export interface W0Report {
  readonly ok?: boolean;
  readonly ranAt?: string;
  readonly os?: string;
  readonly arch?: string;
  readonly drivers?: ReadonlyArray<W0DriverEvidence>;
}

export interface AdmissionManifestRecord {
  readonly build: string;
  readonly os: string;
  readonly arch: string;
  readonly driver: string;
  readonly driverVersion: string;
  readonly entry: "standalone";
  readonly scope: "project";
  readonly implementationVersion: "1";
  readonly evidence: string;
  readonly validFrom?: string;
  readonly credentialIsolation?: "verified";
  readonly bridgeIsolation?: "verified";
}

export interface AdmissionManifest {
  readonly version: 1;
  readonly records: ReadonlyArray<AdmissionManifestRecord>;
}

export interface AdmissionCandidate {
  readonly manifest: AdmissionManifest;
  readonly rejected: ReadonlyArray<{ readonly driver: string; readonly reason: string }>;
}

export const REQUIRED_W0_CHECKS = [
  "secret-leak",
  "project-config",
  "cancel-tree",
  "cross-seat",
  "project-config-refusal",
] as const;

export const DRIVER_ISOLATION_PROOF_CHECKS = {
  claudeAgent: "credential-isolation",
  pi: "bridge-isolation",
} as const;

const checkPassed = (check: W0ReportCheck | undefined) =>
  check?.status === "pass" && (check.detail?.trim().length ?? 0) > 0;

const checkById = (driver: W0DriverEvidence, id: string) =>
  [
    driver.secretLeakCheck,
    driver.projectConfigInjectionCheck,
    driver.cancelProcessTreeCheck,
    driver.projectConfigRefusalCheck,
    driver.crossSeatReadCheck,
  ].find((check) => check?.id === id);

const proofCheckPassed = (check: W0ReportCheck | undefined, id: string) =>
  check?.id === id && checkPassed(check);

const isolationProof = (driver: string, evidence: W0DriverEvidence) => {
  if (driver === "claudeAgent") {
    return proofCheckPassed(evidence.credentialIsolationCheck, "credential-isolation")
      ? { kind: "credentialIsolation" as const, checkId: "credential-isolation" }
      : null;
  }
  if (driver === "pi") {
    return proofCheckPassed(evidence.bridgeIsolationCheck, "bridge-isolation")
      ? { kind: "bridgeIsolation" as const, checkId: "bridge-isolation" }
      : null;
  }
  return null;
};

const isIsoDate = (value: string | undefined) => {
  if (value === undefined || value.trim().length === 0) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
};

const rejection = (driver: string, reason: string) => ({ driver, reason });

/**
 * Convert measured W0 driver evidence into an admission candidate. A record is emitted only for
 * a driver whose exact combination passed every required check; a report-level `ok=false` does
 * not suppress another driver that independently passed.
 */
export function buildAdmissionCandidate(
  report: W0Report,
  options: {
    readonly build: string;
    readonly evidence: string;
    readonly validFrom?: string | undefined;
  },
): AdmissionCandidate {
  const rejected: Array<{ readonly driver: string; readonly reason: string }> = [];
  if (options.build.trim().length === 0) {
    return {
      manifest: { version: 1, records: [] },
      rejected: [{ driver: "*", reason: "missing-build" }],
    };
  }
  if (options.evidence.trim().length === 0) {
    return {
      manifest: { version: 1, records: [] },
      rejected: [{ driver: "*", reason: "missing-evidence" }],
    };
  }
  if (report.os !== "darwin" && report.os !== "linux") {
    return {
      manifest: { version: 1, records: [] },
      rejected: [{ driver: "*", reason: "host-unsupported" }],
    };
  }
  if (typeof report.arch !== "string" || report.arch.trim().length === 0) {
    return {
      manifest: { version: 1, records: [] },
      rejected: [{ driver: "*", reason: "missing-arch" }],
    };
  }
  const records: Array<AdmissionManifestRecord> = [];
  const seen = new Set<string>();
  for (const driver of report.drivers ?? []) {
    const name = driver.driver?.trim() ?? "";
    const version = driver.driverVersion?.trim() ?? "";
    if (name.length === 0) {
      rejected.push(rejection("*", "missing-driver"));
      continue;
    }
    if (seen.has(name)) {
      rejected.push(rejection(name, "duplicate-driver"));
      continue;
    }
    seen.add(name);
    if (version.length === 0) {
      rejected.push(rejection(name, "missing-driver-version"));
      continue;
    }
    if (driver.verdict !== "admitted-for-W2" || (driver.blockers?.length ?? 0) > 0) {
      rejected.push(rejection(name, "verdict-not-admitted"));
      continue;
    }
    const missing = REQUIRED_W0_CHECKS.filter((id) => !checkPassed(checkById(driver, id)));
    if (missing.length > 0) {
      rejected.push(rejection(name, `missing-or-failed-check:${missing.join(",")}`));
      continue;
    }
    const requiredProofCheck =
      DRIVER_ISOLATION_PROOF_CHECKS[name as keyof typeof DRIVER_ISOLATION_PROOF_CHECKS];
    const proof = isolationProof(name, driver);
    if (requiredProofCheck !== undefined && proof === null) {
      rejected.push(rejection(name, `missing-or-failed-isolation-proof:${requiredProofCheck}`));
      continue;
    }
    const validFrom =
      options.validFrom !== undefined
        ? options.validFrom
        : isIsoDate(report.ranAt)
          ? report.ranAt
          : undefined;
    records.push({
      build: options.build,
      os: report.os,
      arch: report.arch,
      driver: name,
      driverVersion: version,
      entry: "standalone",
      scope: "project",
      implementationVersion: "1",
      evidence: `${options.evidence}#${name}@${version}`,
      ...(validFrom === undefined ? {} : { validFrom }),
      ...(proof?.kind === "credentialIsolation"
        ? { credentialIsolation: "verified" as const }
        : {}),
      ...(proof?.kind === "bridgeIsolation" ? { bridgeIsolation: "verified" as const } : {}),
    });
  }
  return {
    manifest: { version: 1, records },
    rejected,
  };
}
