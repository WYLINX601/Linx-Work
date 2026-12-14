// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { buildAdmissionCandidate, type W0Report } from "./w0-admission-manifest-lib.ts";

interface CliArgs {
  readonly report: string;
  readonly out: string;
  readonly build?: string;
  readonly evidence?: string;
  readonly validFrom?: string;
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let report: string | undefined;
  let out: string | undefined;
  let build: string | undefined;
  let evidence: string | undefined;
  let validFrom: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--report") report = argv[++index];
    else if (arg === "--out") out = argv[++index];
    else if (arg === "--build") build = argv[++index];
    else if (arg === "--evidence") evidence = argv[++index];
    else if (arg === "--valid-from") validFrom = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/linx/w0-admission-manifest.ts --report w0.json --out candidate.json [--build version] [--evidence label] [--valid-from ISO]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }
  if (report === undefined || report.trim().length === 0) {
    throw new Error("--report is required.");
  }
  if (out === undefined || out.trim().length === 0) {
    throw new Error(
      "--out is required; this command never writes the live admission path implicitly.",
    );
  }
  return {
    report,
    out,
    ...(build === undefined ? {} : { build }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(validFrom === undefined ? {} : { validFrom }),
  };
}

function repositoryRoot(): string {
  return NodePath.resolve(import.meta.dirname, "../..");
}

function packageVersion(): string {
  const packagePath = NodePath.join(repositoryRoot(), "apps/server/package.json");
  return (JSON.parse(NodeFS.readFileSync(packagePath, "utf8")) as { readonly version: string })
    .version;
}

const args = parseArgs(process.argv.slice(2));
const raw = NodeFS.readFileSync(args.report, "utf8");
const report = JSON.parse(raw) as W0Report;
const candidate = buildAdmissionCandidate(report, {
  build: args.build ?? packageVersion(),
  evidence: args.evidence ?? NodePath.basename(args.report),
  ...(args.validFrom === undefined ? {} : { validFrom: args.validFrom }),
});
NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(args.out)), { recursive: true });
NodeFS.writeFileSync(args.out, JSON.stringify(candidate.manifest, null, 2) + "\n", {
  encoding: "utf8",
  mode: 0o600,
});
console.log(
  JSON.stringify(
    {
      out: NodePath.resolve(args.out),
      records: candidate.manifest.records.length,
      rejected: candidate.rejected,
    },
    null,
    2,
  ),
);
if (candidate.manifest.records.length === 0) process.exitCode = 1;
