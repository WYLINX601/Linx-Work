#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { extractFile } from "@electron/asar";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import JSZip from "jszip";

import * as HostProcess from "@t3tools/shared/HostProcess";
import rootPackageJson from "../../package.json" with { type: "json" };
import {
  BuildVersionBump,
  compareStableReleaseVersions,
  parseStableReleaseVersion,
  releaseVersionFromReleaseEntry,
} from "../lib/release-version.ts";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64", "universal"]);
const E2eMode = Schema.Literals(["smoke", "full", "ui"]);

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../..", import.meta.url))),
);

export class ConflictingPackageVersionFlagsError extends Schema.TaggedError<ConflictingPackageVersionFlagsError>()(
  "ConflictingPackageVersionFlagsError",
  {
    version: Schema.String,
    bump: BuildVersionBump,
  },
) {
  override get message(): string {
    return `Cannot combine --version (${this.version}) with --bump (${this.bump}).`;
  }
}

export class LinxCliCommandFailedError extends Schema.TaggedError<LinxCliCommandFailedError>()(
  "LinxCliCommandFailedError",
  {
    command: Schema.String,
    exitCode: Schema.Int,
  },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

export class LinxCliUsageError extends Schema.TaggedError<LinxCliUsageError>()(
  "LinxCliUsageError",
  {
    message: Schema.String,
  },
) {}

interface PreparedRepositoryCommandEnvironment {
  readonly cwd: string;
  readonly executable: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export class DesktopPackageVerificationError extends Schema.TaggedError<DesktopPackageVerificationError>()(
  "DesktopPackageVerificationError",
  {
    outputDir: Schema.String,
    issues: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return [
      `Desktop package verification failed for '${this.outputDir}'.`,
      ...this.issues.map((issue) => `  - ${issue}`),
    ].join("\n");
  }
}

export interface PackageCommandOptions {
  readonly platform?: typeof BuildPlatform.Type | undefined;
  readonly target?: string | undefined;
  readonly arch?: typeof BuildArch.Type | undefined;
  readonly bump?: BuildVersionBump | undefined;
  readonly version?: string | undefined;
  readonly outputDir?: string | undefined;
  readonly signed: boolean;
  readonly skipBuild: boolean;
  readonly keepStage: boolean;
  readonly verbose: boolean;
}

export interface TestChangedCommandOptions {
  readonly ref?: string | undefined;
  readonly concurrency?: number | undefined;
  readonly timeout?: number | undefined;
  readonly linxE2e: boolean;
  readonly compact: boolean;
  readonly format: boolean;
}

export interface TestUnitCommandOptions {
  readonly paths: ReadonlyArray<string>;
  readonly groupSize?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly shard?: string | undefined;
  readonly verifyHits?: number | undefined;
  readonly uncached: ReadonlyArray<string>;
}

export interface TestE2eCommandOptions {
  readonly mode: typeof E2eMode.Type;
  readonly providers?: string | undefined;
  readonly report?: string | undefined;
  readonly keepHome: boolean;
  readonly claudeEnvFromSettings: boolean;
  readonly testAdmissionManifest: boolean;
  readonly codexModel?: string | undefined;
  readonly claudeModel?: string | undefined;
  readonly piModel?: string | undefined;
  readonly turnTimeoutMs?: number | undefined;
}

export function buildPackageScriptArgs(options: PackageCommandOptions): ReadonlyArray<string> {
  const args: Array<string> = [];
  if (options.platform !== undefined) args.push("--platform", options.platform);
  if (options.target !== undefined) args.push("--target", options.target);
  if (options.arch !== undefined) args.push("--arch", options.arch);
  if (options.version !== undefined) {
    args.push("--build-version", options.version);
  } else {
    args.push("--bump", options.bump ?? "patch");
  }
  if (options.outputDir !== undefined) args.push("--output-dir", options.outputDir);
  if (options.signed) args.push("--signed");
  if (options.skipBuild) args.push("--skip-build");
  if (options.keepStage) args.push("--keep-stage");
  if (options.verbose) args.push("--verbose");
  return args;
}

export function buildTestChangedArgs(options: TestChangedCommandOptions): ReadonlyArray<string> {
  const args: Array<string> = [];
  if (options.ref !== undefined) args.push(options.ref);
  if (options.concurrency !== undefined) args.push("--concurrency", String(options.concurrency));
  if (options.timeout !== undefined) args.push("--timeout", String(options.timeout));
  if (options.linxE2e) args.push("--linx-e2e");
  if (options.compact) args.push("--compact");
  if (options.format) args.push("--format");
  return args;
}

export function buildTestUnitArgs(options: TestUnitCommandOptions): ReadonlyArray<string> {
  const args: Array<string> = [];
  if (options.groupSize !== undefined) args.push("--group-size", String(options.groupSize));
  if (options.concurrency !== undefined) args.push("--concurrency", String(options.concurrency));
  if (options.shard !== undefined) args.push("--shard", options.shard);
  if (options.verifyHits !== undefined) args.push("--verify-hits", String(options.verifyHits));
  for (const file of options.uncached) args.push("--uncached", file);
  args.push(...options.paths);
  return args;
}

export function buildLinxE2eScriptArgs(options: TestE2eCommandOptions): ReadonlyArray<string> {
  const args: Array<string> = ["--mode", options.mode];
  if (options.providers !== undefined) args.push("--providers", options.providers);
  if (options.report !== undefined) args.push("--report", options.report);
  if (options.keepHome) args.push("--keep-home");
  if (options.claudeEnvFromSettings) args.push("--claude-env-from-settings");
  if (options.testAdmissionManifest) args.push("--test-admission-manifest");
  if (options.codexModel !== undefined) args.push("--codex-model", options.codexModel);
  if (options.claudeModel !== undefined) args.push("--claude-model", options.claudeModel);
  if (options.piModel !== undefined) args.push("--pi-model", options.piModel);
  if (options.turnTimeoutMs !== undefined) {
    args.push("--turn-timeout-ms", String(options.turnTimeoutMs));
  }
  return args;
}

export const LINX_E2E_UI_ARGS = [
  "run",
  "--filter",
  "@t3tools/scripts",
  "scenarios",
  "scenarios/linx-expert-suite.e2e.ts",
  "--target",
  "web",
] as const;

export const RELEASE_CORE_TESTS = [
  "packages/shared/src/cliRelease.test.ts",
  "apps/server/src/cli/update.test.ts",
  "apps/desktop/src/updates/DesktopUpdates.test.ts",
  "apps/desktop/src/updates/remoteUpdateFlow.test.ts",
  "apps/desktop/src/updates/DesktopRemoteUpdates.test.ts",
  "apps/desktop/src/window/DesktopApplicationMenu.test.ts",
  "apps/web/src/components/desktopUpdate.logic.test.ts",
  "apps/web/src/components/settings/updateTrackSwitch.logic.test.ts",
  "apps/web/src/components/sidebar/SidebarUpdatePill.browser.test.tsx",
  "scripts/build-desktop-artifact.test.ts",
] as const;

export function buildReleaseTestArgs(concurrency: number): ReadonlyArray<string> {
  return ["test", "run", "--maxWorkers", String(concurrency), ...RELEASE_CORE_TESTS];
}

export const STATIC_CHECK_STEPS = [
  { name: "format", args: ["fmt", "--check"] },
  { name: "lint", args: ["lint"] },
  { name: "i18n", args: ["run", "i18n:check"] },
  { name: "knip", args: ["run", "knip:check"] },
  {
    name: "typecheck",
    args: [
      "run",
      "--filter",
      "@t3tools/shared",
      "--filter",
      "@t3tools/contracts",
      "--filter",
      "@t3tools/desktop",
      "--filter",
      "@t3tools/web",
      "--filter",
      "t3",
      "--filter",
      "@t3tools/scripts",
      "typecheck",
    ],
  },
] as const satisfies ReadonlyArray<{ readonly name: string; readonly args: ReadonlyArray<string> }>;

const listDirectoryOrEmpty = Effect.fn("linxCli.listDirectoryOrEmpty")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
});

export const prepareRepositoryCommandEnvironment = Effect.fn(
  "linxCli.prepareRepositoryCommandEnvironment",
)(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const currentExecutable = yield* HostProcess.ExecutablePath;
  const delimiter = platform === "win32" ? ";" : ":";

  const pathEntries: Array<string> = [];
  const repoBin = path.join(repoRoot, "node_modules", ".bin");
  if (yield* fs.exists(repoBin)) pathEntries.push(repoBin);

  const toolchainRoot = path.join(path.dirname(repoRoot), "toolchain");
  let executable = currentExecutable;
  const currentNodeMajor = Number(process.versions.node.split(".")[0] ?? "0");
  const requiredNodeMajor = Number(/^(\d+)/.exec(rootPackageJson.engines?.node ?? "")?.[1] ?? "0");
  if (currentNodeMajor < requiredNodeMajor) {
    const nodeCandidates = (yield* listDirectoryOrEmpty(toolchainRoot))
      .flatMap((entry) => {
        const version = /^node-v(\d+\.\d+\.\d+)/.exec(entry)?.[1];
        if (version === undefined) return [];
        const parsed = parseStableReleaseVersion(version);
        return parsed ? [{ entry, parsed }] : [];
      })
      .toSorted((left, right) => compareStableReleaseVersions(right.parsed, left.parsed));
    for (const candidate of nodeCandidates) {
      const bin = path.join(toolchainRoot, candidate.entry, "bin");
      const nodeBinary = path.join(bin, platform === "win32" ? "node.exe" : "node");
      if (yield* fs.exists(nodeBinary)) {
        pathEntries.push(bin);
        executable = nodeBinary;
        break;
      }
    }
  }

  const rustRoot = path.join(toolchainRoot, "rust-linxworkos");
  const discoveredCargoHome = path.join(rustRoot, "cargo");
  const discoveredRustupHome = path.join(rustRoot, "rustup");
  const cargoHome =
    environment.CARGO_HOME?.trim() ||
    ((yield* fs.exists(discoveredCargoHome)) ? discoveredCargoHome : undefined);
  const rustupHome =
    environment.RUSTUP_HOME?.trim() ||
    ((yield* fs.exists(discoveredRustupHome)) ? discoveredRustupHome : undefined);
  if (cargoHome !== undefined) {
    const cargoBin = path.join(cargoHome, "bin");
    if (yield* fs.exists(cargoBin)) pathEntries.push(cargoBin);
  }

  const inheritedPath = environment.PATH ?? environment.Path ?? "";
  const mergedPath = [
    ...new Set([...pathEntries, ...inheritedPath.split(delimiter).filter(Boolean)]),
  ].join(delimiter);

  return {
    cwd: repoRoot,
    executable,
    env: {
      PATH: mergedPath,
      ...(cargoHome === undefined ? {} : { CARGO_HOME: cargoHome }),
      ...(rustupHome === undefined ? {} : { RUSTUP_HOME: rustupHome }),
      ...(platform === "win32" ? {} : { TMPDIR: "/tmp" }),
      T3CODE_DESKTOP_PLATFORM: undefined,
      T3CODE_DESKTOP_TARGET: undefined,
      T3CODE_DESKTOP_ARCH: undefined,
      T3CODE_DESKTOP_VERSION: undefined,
      T3CODE_DESKTOP_BUMP: undefined,
      T3CODE_DESKTOP_OUTPUT_DIR: undefined,
      T3CODE_DESKTOP_SKIP_BUILD: undefined,
      T3CODE_DESKTOP_KEEP_STAGE: undefined,
      T3CODE_DESKTOP_SIGNED: undefined,
      T3CODE_DESKTOP_VERBOSE: undefined,
      T3CODE_DESKTOP_MOCK_UPDATES: undefined,
      T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: undefined,
      T3CODE_DESKTOP_WSL_RUNTIME: undefined,
      T3CODE_DESKTOP_UPDATE_REPOSITORY: undefined,
      GITHUB_REPOSITORY: undefined,
    } satisfies Record<string, string | undefined>,
  };
});

const spawnRepositoryCommand = Effect.fn("linxCli.spawnRepositoryCommand")(function* (
  prepared: PreparedRepositoryCommandEnvironment,
  executable: string,
  args: ReadonlyArray<string>,
  displayCommand: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* Effect.log(`[linx] ${displayCommand}`);
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, [...args], {
      cwd: prepared.cwd,
      env: { ...prepared.env },
      extendEnv: true,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new LinxCliCommandFailedError({ command: displayCommand, exitCode });
  }
});

const runRepositoryScript = Effect.fn("linxCli.runRepositoryScript")(function* (
  repoRoot: string,
  scriptRelativePath: string,
  args: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const prepared = yield* prepareRepositoryCommandEnvironment(repoRoot);
  const scriptPath = path.join(repoRoot, scriptRelativePath);
  const scriptArgs = [scriptPath, ...args];
  yield* spawnRepositoryCommand(prepared, prepared.executable, scriptArgs, scriptArgs.join(" "));
});

const resolveRepositoryTool = Effect.fn("linxCli.resolveRepositoryTool")(function* (
  repoRoot: string,
  toolName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const candidates =
    platform === "win32" ? [`${toolName}.cmd`, `${toolName}.exe`, toolName] : [toolName];
  for (const candidate of candidates) {
    const toolPath = path.join(repoRoot, "node_modules", ".bin", candidate);
    if (yield* fs.exists(toolPath)) return toolPath;
  }
  return toolName;
});

const runRepositoryTool = Effect.fn("linxCli.runRepositoryTool")(function* (
  repoRoot: string,
  toolName: string,
  args: ReadonlyArray<string>,
) {
  const prepared = yield* prepareRepositoryCommandEnvironment(repoRoot);
  const toolPath = yield* resolveRepositoryTool(repoRoot, toolName);
  yield* spawnRepositoryCommand(prepared, toolPath, args, [toolName, ...args].join(" "));
});

const packageDesktop = Effect.fn("linxCli.package")(function* (input: {
  readonly platform: Option.Option<typeof BuildPlatform.Type>;
  readonly target: Option.Option<string>;
  readonly arch: Option.Option<typeof BuildArch.Type>;
  readonly bump: Option.Option<BuildVersionBump>;
  readonly version: Option.Option<string>;
  readonly outputDir: Option.Option<string>;
  readonly signed: boolean;
  readonly skipBuild: boolean;
  readonly keepStage: boolean;
  readonly verbose: boolean;
}) {
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const version = Option.getOrUndefined(input.version);
  const bump = Option.getOrUndefined(input.bump);
  if (version !== undefined && bump !== undefined) {
    return yield* new ConflictingPackageVersionFlagsError({ version, bump });
  }
  const outputDir =
    Option.getOrUndefined(input.outputDir) ??
    (version === undefined ? undefined : path.join("release", `linxwork-${version}`));
  const args = buildPackageScriptArgs({
    platform: Option.getOrUndefined(input.platform),
    target: Option.getOrUndefined(input.target),
    arch: Option.getOrUndefined(input.arch),
    bump: version === undefined ? (bump ?? "patch") : undefined,
    version,
    outputDir,
    signed: input.signed,
    skipBuild: input.skipBuild,
    keepStage: input.keepStage,
    verbose: input.verbose,
  });
  yield* runRepositoryScript(repoRoot, "scripts/build-desktop-artifact.ts", args);
});

const LatestMacManifest = Schema.Struct({
  version: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      sha512: Schema.String,
      size: Schema.Number,
    }),
  ),
  path: Schema.String,
  sha512: Schema.String,
  releaseDate: Schema.String,
});
const DesktopUpdateManifest = Schema.Struct({
  owner: Schema.String,
  repo: Schema.String,
  provider: Schema.String,
  releaseType: Schema.String,
});
const StagePackageManifest = Schema.Struct({
  version: Schema.String,
  buildVersion: Schema.String,
  t3codeCommitHash: Schema.String,
  linxManualUpdateOnly: Schema.optional(Schema.Boolean),
});
const decodeLatestMacManifest = Schema.decodeEffect(fromYaml(LatestMacManifest));
const decodeDesktopUpdateManifest = Schema.decodeEffect(fromYaml(DesktopUpdateManifest));
const decodeStagePackageManifest = Schema.decodeEffect(Schema.fromJsonString(StagePackageManifest));

interface PackageVerificationInput {
  readonly version: string | undefined;
  readonly outputDir: string | undefined;
  readonly signed: boolean;
}

interface ResolvedPackageDirectory {
  readonly outputDir: string;
  readonly version: string | undefined;
}

const resolvePackageDirectory = Effect.fn("linxCli.resolvePackageDirectory")(function* (
  repoRoot: string,
  input: PackageVerificationInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const explicitVersion = input.version?.trim() || undefined;
  if (input.outputDir !== undefined) {
    return {
      outputDir: path.resolve(repoRoot, input.outputDir),
      version: explicitVersion,
    } satisfies ResolvedPackageDirectory;
  }
  if (explicitVersion !== undefined) {
    return {
      outputDir: path.resolve(repoRoot, path.join("release", `linxwork-${explicitVersion}`)),
      version: explicitVersion,
    } satisfies ResolvedPackageDirectory;
  }

  const entries = yield* fs
    .readDirectoryEntries(path.join(repoRoot, "release"))
    .pipe(Effect.orElseSucceed(() => []));
  const candidates = entries
    .filter((entry) => entry.type === "Directory")
    .flatMap((entry) => {
      const version = releaseVersionFromReleaseEntry(entry.name);
      const parsed = version === undefined ? undefined : parseStableReleaseVersion(version);
      return parsed === undefined ? [] : [{ entry: entry.name, version, parsed }];
    })
    .toSorted((left, right) => compareStableReleaseVersions(right.parsed, left.parsed));
  const selected = candidates[0];
  if (selected === undefined) {
    return yield* new DesktopPackageVerificationError({
      outputDir: path.join(repoRoot, "release"),
      issues: ["No stable release directory was found under release/."],
    });
  }
  return {
    outputDir: path.join(repoRoot, "release", selected.entry),
    version: selected.version,
  } satisfies ResolvedPackageDirectory;
});

export const verifyDesktopPackage = Effect.fn("linxCli.verifyDesktopPackage")(function* (
  input: PackageVerificationInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const resolved = yield* resolvePackageDirectory(repoRoot, input);
  const latestManifestPath = path.join(resolved.outputDir, "latest-mac.yml");
  const issues: Array<string> = [];
  if (!(yield* fs.exists(latestManifestPath))) {
    return yield* new DesktopPackageVerificationError({
      outputDir: resolved.outputDir,
      issues: ["latest-mac.yml is missing."],
    });
  }

  const latestManifestSource = yield* fs.readFileString(latestManifestPath);
  const latestManifest = yield* decodeLatestMacManifest(latestManifestSource).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopPackageVerificationError({
          outputDir: resolved.outputDir,
          issues: [`latest-mac.yml is invalid YAML (${String(cause)}).`],
        }),
    ),
  );
  const expectedVersion = resolved.version ?? latestManifest.version;
  if (latestManifest.version !== expectedVersion) {
    issues.push(
      `latest-mac.yml version is ${latestManifest.version}, expected ${expectedVersion}.`,
    );
  }

  for (const artifact of latestManifest.files) {
    const artifactPath = path.join(resolved.outputDir, artifact.url);
    if (!(yield* fs.exists(artifactPath))) {
      issues.push(`latest-mac.yml references missing artifact '${artifact.url}'.`);
      continue;
    }
    const stat = yield* fs.stat(artifactPath);
    if (Number(stat.size) !== artifact.size) {
      issues.push(
        `Artifact '${artifact.url}' has size ${String(stat.size)}, expected ${String(artifact.size)}.`,
      );
    }
  }
  const zipPath = path.join(resolved.outputDir, latestManifest.path);
  if (!(yield* fs.exists(zipPath))) {
    issues.push(`latest-mac.yml path '${latestManifest.path}' is missing.`);
  }
  if (issues.length > 0) {
    return yield* new DesktopPackageVerificationError({
      outputDir: resolved.outputDir,
      issues,
    });
  }

  const zipBytes = yield* fs.readFile(zipPath);
  const zip = yield* Effect.tryPromise({
    try: () => JSZip.loadAsync(zipBytes),
    catch: (cause) =>
      new DesktopPackageVerificationError({
        outputDir: resolved.outputDir,
        issues: [`The updater zip cannot be opened (${String(cause)}).`],
      }),
  });
  const appUpdateEntry = zip.file(/\/app-update\.yml$/u)[0];
  const appAsarEntry = zip.file(/\/app\.asar$/u)[0];
  if (appUpdateEntry === undefined) issues.push("The updater zip is missing app-update.yml.");
  if (appAsarEntry === undefined) issues.push("The updater zip is missing app.asar.");

  if (appUpdateEntry !== undefined) {
    const appUpdateSource = yield* Effect.tryPromise({
      try: () => appUpdateEntry.async("string"),
      catch: (cause) =>
        new DesktopPackageVerificationError({
          outputDir: resolved.outputDir,
          issues: [`app-update.yml could not be read (${String(cause)}).`],
        }),
    });
    const appUpdateManifest = yield* decodeDesktopUpdateManifest(appUpdateSource).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopPackageVerificationError({
            outputDir: resolved.outputDir,
            issues: [`app-update.yml is invalid YAML (${String(cause)}).`],
          }),
      ),
    );
    if (appUpdateManifest.owner !== "WYLINX601") {
      issues.push(`app-update.yml owner is ${appUpdateManifest.owner}, expected WYLINX601.`);
    }
    if (appUpdateManifest.repo !== "Linx-Work") {
      issues.push(`app-update.yml repo is ${appUpdateManifest.repo}, expected Linx-Work.`);
    }
    if (appUpdateManifest.provider !== "github") {
      issues.push(`app-update.yml provider is ${appUpdateManifest.provider}, expected github.`);
    }
    if (appUpdateManifest.releaseType !== "release") {
      issues.push(
        `app-update.yml releaseType is ${appUpdateManifest.releaseType}, expected release.`,
      );
    }
  }

  if (appAsarEntry !== undefined) {
    const asarBytes = yield* Effect.tryPromise({
      try: () => appAsarEntry.async("nodebuffer"),
      catch: (cause) =>
        new DesktopPackageVerificationError({
          outputDir: resolved.outputDir,
          issues: [`app.asar could not be read (${String(cause)}).`],
        }),
    });
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "linx-verify-package-" });
    const asarPath = path.join(tempDir, "app.asar");
    yield* fs.writeFile(asarPath, asarBytes);
    const packageSource = yield* Effect.try({
      try: () => extractFile(asarPath, "package.json").toString("utf8"),
      catch: (cause) =>
        new DesktopPackageVerificationError({
          outputDir: resolved.outputDir,
          issues: [`app.asar package.json could not be extracted (${String(cause)}).`],
        }),
    });
    const packageManifest = yield* decodeStagePackageManifest(packageSource).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopPackageVerificationError({
            outputDir: resolved.outputDir,
            issues: [`app.asar package.json is invalid JSON (${String(cause)}).`],
          }),
      ),
    );
    if (packageManifest.version !== expectedVersion) {
      issues.push(
        `app.asar package version is ${packageManifest.version}, expected ${expectedVersion}.`,
      );
    }
    if (packageManifest.buildVersion !== expectedVersion) {
      issues.push(
        `app.asar package buildVersion is ${packageManifest.buildVersion}, expected ${expectedVersion}.`,
      );
    }
    if (!/^[0-9a-f]{7,40}$/iu.test(packageManifest.t3codeCommitHash)) {
      issues.push("app.asar package t3codeCommitHash is missing or invalid.");
    }
    const expectedManualUpdateOnly = input.signed ? undefined : true;
    if (packageManifest.linxManualUpdateOnly !== expectedManualUpdateOnly) {
      issues.push(
        `app.asar package linxManualUpdateOnly is ${String(packageManifest.linxManualUpdateOnly)}, expected ${String(expectedManualUpdateOnly)}.`,
      );
    }
  }

  if (issues.length > 0) {
    return yield* new DesktopPackageVerificationError({
      outputDir: resolved.outputDir,
      issues,
    });
  }
  yield* Console.log(
    [
      "Desktop package verification passed.",
      `outputDir: ${resolved.outputDir}`,
      `version: ${expectedVersion}`,
      `latestManifest: ${latestManifestPath}`,
      `updaterZip: ${zipPath}`,
    ].join("\n"),
  );
  return { outputDir: resolved.outputDir, version: expectedVersion };
});

const packageCommand = Command.make(
  "package",
  {
    platform: Flag.Literals("platform", BuildPlatform.literals).pipe(
      Flag.withDescription("Target platform; defaults to the host platform."),
      Flag.optional,
    ),
    target: Flag.String("target").pipe(
      Flag.withDescription(
        "Artifact target such as dmg, AppImage, or nsis; defaults to the platform default.",
      ),
      Flag.optional,
    ),
    arch: Flag.Literals("arch", BuildArch.literals).pipe(
      Flag.withDescription("Target architecture; defaults to the host architecture."),
      Flag.optional,
    ),
    bump: Flag.Literals("bump", BuildVersionBump.literals).pipe(
      Flag.withDescription(
        "Auto-increment the next stable version; defaults to patch when --version is omitted.",
      ),
      Flag.optional,
    ),
    version: Flag.String("version").pipe(
      Flag.withDescription("Exact release version to build; mutually exclusive with --bump."),
      Flag.optional,
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription(
        "Artifact output directory; defaults to release/linxwork-<version> when --version is set, otherwise the auto-bumped release directory.",
      ),
      Flag.optional,
    ),
    signed: Flag.Boolean("signed").pipe(
      Flag.withDescription("Enable signing/notarization discovery."),
      Flag.withDefault(false),
    ),
    skipBuild: Flag.Boolean("skip-build").pipe(
      Flag.withDescription("Reuse existing build artifacts."),
      Flag.withDefault(false),
    ),
    keepStage: Flag.Boolean("keep-stage").pipe(
      Flag.withDescription("Keep temporary staging files."),
      Flag.withDefault(false),
    ),
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDescription("Stream packaging subprocess output."),
      Flag.withDefault(false),
    ),
  },
  (input) => packageDesktop(input).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Package the Linxwork desktop artifact (host defaults, auto-bumps patch by default).",
  ),
);

const verifyPackageCommand = Command.make(
  "verify-package",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription(
        "Release version to verify; defaults to the newest stable release directory.",
      ),
      Flag.optional,
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Artifact directory to verify; overrides --version and auto-discovery."),
      Flag.optional,
    ),
    signed: Flag.Boolean("signed").pipe(
      Flag.withDescription("Expect a signed build without linxManualUpdateOnly."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    verifyDesktopPackage({
      version: Option.getOrUndefined(input.version),
      outputDir: Option.getOrUndefined(input.outputDir),
      signed: input.signed,
    }).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Verify latest-mac.yml, updater configuration, and the packaged app.asar metadata.",
  ),
);

const runStaticChecks = Effect.fn("linxCli.check")(function* () {
  const repoRoot = yield* RepoRoot;
  for (const step of STATIC_CHECK_STEPS) {
    yield* Console.log(`\n[linx] check: ${step.name}`);
    yield* runRepositoryTool(repoRoot, "vp", step.args);
  }
  yield* Console.log("\nStatic checks passed.");
});

const runTestChanged = Effect.fn("linxCli.testChanged")(function* (
  input: TestChangedCommandOptions,
) {
  const repoRoot = yield* RepoRoot;
  yield* runRepositoryScript(repoRoot, "scripts/check-changed.ts", buildTestChangedArgs(input));
});

const runTestUnit = Effect.fn("linxCli.testUnit")(function* (input: TestUnitCommandOptions) {
  const repoRoot = yield* RepoRoot;
  yield* runRepositoryScript(repoRoot, "scripts/test-cached.ts", buildTestUnitArgs(input));
});

const runTestRelease = Effect.fn("linxCli.testRelease")(function* (concurrency: number) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    return yield* new LinxCliUsageError({
      message: "--concurrency must be a positive integer.",
    });
  }
  const repoRoot = yield* RepoRoot;
  yield* runRepositoryTool(repoRoot, "vp", buildReleaseTestArgs(concurrency));
});

const runTestE2e = Effect.fn("linxCli.testE2e")(function* (input: TestE2eCommandOptions) {
  const repoRoot = yield* RepoRoot;
  if (input.mode === "ui") {
    const unsupported =
      input.providers !== undefined ||
      input.report !== undefined ||
      input.keepHome ||
      input.claudeEnvFromSettings ||
      input.testAdmissionManifest ||
      input.codexModel !== undefined ||
      input.claudeModel !== undefined ||
      input.piModel !== undefined ||
      input.turnTimeoutMs !== undefined;
    if (unsupported) {
      return yield* new LinxCliUsageError({
        message: "--mode ui does not accept the smoke/full E2E options.",
      });
    }
    yield* runRepositoryTool(repoRoot, "vp", LINX_E2E_UI_ARGS);
    return;
  }
  yield* runRepositoryScript(
    repoRoot,
    "scripts/linx/e2e-suite-expert.ts",
    buildLinxE2eScriptArgs(input),
  );
});

const checkCommand = Command.make("check", {}, () => runStaticChecks().pipe(Effect.scoped)).pipe(
  Command.withDescription(
    "Run the full static gate: format, lint, i18n, knip, and filtered typecheck.",
  ),
);

const testChangedCommand = Command.make(
  "changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and typecheck workers; defaults to the memory-safe machine budget.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription("Seconds before a step is killed; defaults to 900."),
      Flag.optional,
    ),
    linxE2e: Flag.Boolean("linx-e2e").pipe(
      Flag.withDescription(
        "Force the real-runtime Linx E2E even when no Expert/Suite files changed.",
      ),
      Flag.withDefault(false),
    ),
    compact: Flag.Boolean("compact").pipe(
      Flag.withDescription("Print output only for failing or timed-out steps."),
      Flag.withDefault(false),
    ),
    format: Flag.Boolean("format").pipe(
      Flag.withDescription("Format changed files before running checks (opt-in)."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    runTestChanged({
      ref: Option.getOrUndefined(input.ref),
      concurrency: Option.getOrUndefined(input.concurrency),
      timeout: Option.getOrUndefined(input.timeout),
      linxE2e: input.linxE2e,
      compact: input.compact,
      format: input.format,
    }).pipe(Effect.scoped),
).pipe(
  Command.withDescription(
    "Run CI's fast changed-file checks: format, lint, affected typecheck/tests, and knip.",
  ),
);

const testUnitCommand = Command.make(
  "unit",
  {
    paths: Argument.String("paths").pipe(
      Argument.withDescription("Test files or directories to run; defaults to all matching tests."),
      Argument.variadic({ min: 0 }),
    ),
    groupSize: Flag.Int("group-size").pipe(
      Flag.withDescription("Test files grouped per runner invocation; defaults to 1."),
      Flag.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription("Maximum parallel test runners; defaults to the safe value 1."),
      Flag.optional,
    ),
    shard: Flag.String("shard").pipe(
      Flag.withDescription("Run one shard as index/count against a single project directory."),
      Flag.optional,
    ),
    verifyHits: Flag.Int("verify-hits").pipe(
      Flag.withDescription("Re-run this many cache hits to verify them; defaults to 0."),
      Flag.optional,
    ),
    uncached: Flag.String("uncached").pipe(
      Flag.withDescription("Bypass the test cache for this file. Repeat for more files."),
      Flag.atLeast(0),
    ),
  },
  (input) =>
    runTestUnit({
      paths: input.paths,
      groupSize: Option.getOrUndefined(input.groupSize),
      concurrency: Option.getOrUndefined(input.concurrency),
      shard: Option.getOrUndefined(input.shard),
      verifyHits: Option.getOrUndefined(input.verifyHits),
      uncached: input.uncached,
    }).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Run targeted tests through the cached, memory-bounded test runner."),
);

const testReleaseCommand = Command.make(
  "release",
  {
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription("Maximum Vitest workers; defaults to 1 for memory safety."),
      Flag.withDefault(1),
    ),
  },
  (input) => runTestRelease(input.concurrency).pipe(Effect.scoped),
).pipe(Command.withDescription("Run the release updater and packaging core test suite."));

const testE2eCommand = Command.make(
  "e2e",
  {
    mode: Flag.Literals("mode", E2eMode.literals).pipe(
      Flag.withDescription("E2E mode: smoke, full, or ui; defaults to smoke."),
      Flag.withDefault("smoke" as const),
    ),
    providers: Flag.String("providers").pipe(
      Flag.withDescription("Comma-separated providers for smoke/full, e.g. pi,claudeAgent,codex."),
      Flag.optional,
    ),
    report: Flag.String("report").pipe(
      Flag.withDescription("Report path for smoke/full mode."),
      Flag.optional,
    ),
    keepHome: Flag.Boolean("keep-home").pipe(
      Flag.withDescription("Keep the temporary E2E home directory."),
      Flag.withDefault(false),
    ),
    claudeEnvFromSettings: Flag.Boolean("claude-env-from-settings").pipe(
      Flag.withDescription("Read Claude environment settings for the E2E run."),
      Flag.withDefault(false),
    ),
    testAdmissionManifest: Flag.Boolean("test-admission-manifest").pipe(
      Flag.withDescription("Exercise the admission manifest path."),
      Flag.withDefault(false),
    ),
    codexModel: Flag.String("codex-model").pipe(
      Flag.withDescription("Codex model catalog slug."),
      Flag.optional,
    ),
    claudeModel: Flag.String("claude-model").pipe(
      Flag.withDescription("Claude model catalog slug."),
      Flag.optional,
    ),
    piModel: Flag.String("pi-model").pipe(
      Flag.withDescription("Pi model catalog slug."),
      Flag.optional,
    ),
    turnTimeoutMs: Flag.Int("turn-timeout-ms").pipe(
      Flag.withDescription("Per-turn timeout in milliseconds; defaults to 120000."),
      Flag.optional,
    ),
  },
  (input) =>
    runTestE2e({
      mode: input.mode,
      providers: Option.getOrUndefined(input.providers),
      report: Option.getOrUndefined(input.report),
      keepHome: input.keepHome,
      claudeEnvFromSettings: input.claudeEnvFromSettings,
      testAdmissionManifest: input.testAdmissionManifest,
      codexModel: Option.getOrUndefined(input.codexModel),
      claudeModel: Option.getOrUndefined(input.claudeModel),
      piModel: Option.getOrUndefined(input.piModel),
      turnTimeoutMs: Option.getOrUndefined(input.turnTimeoutMs),
    }).pipe(Effect.scoped),
).pipe(Command.withDescription("Run the Linx Expert/Suite end-to-end tests or the UI scenario."));

const testCommand = Command.make("test").pipe(
  Command.withDescription("Run Linx-Work test workflows through the unified CLI."),
  Command.withSubcommands([
    testChangedCommand,
    testUnitCommand,
    testReleaseCommand,
    testE2eCommand,
  ]),
);

const verifyBaselineCommand = Command.make(
  "verify-baseline",
  {
    allowDirty: Flag.Boolean("allow-dirty").pipe(
      Flag.withDescription("Skip the clean working tree check."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const repoRoot = yield* RepoRoot;
      yield* runRepositoryScript(
        repoRoot,
        "scripts/linx/verify-baseline.ts",
        input.allowDirty ? ["--allow-dirty"] : [],
      );
    }).pipe(Effect.scoped),
).pipe(Command.withDescription("Verify the Linx branch, baseline commit, lockfile, and worktree."));

const linxCommand = Command.make("linx").pipe(
  Command.withDescription("Unified CLI for Linx-Work repository commands."),
  Command.withSubcommands([
    packageCommand,
    verifyPackageCommand,
    verifyBaselineCommand,
    checkCommand,
    testCommand,
  ]),
);

const cliRuntimeLayer = Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer);

if (import.meta.main) {
  Command.run(linxCommand, { version: "0.0.0" }).pipe(
    Effect.provide(cliRuntimeLayer),
    NodeRuntime.runMain,
  );
}
