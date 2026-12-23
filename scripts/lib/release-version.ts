import * as Schema from "effect/Schema";

export const BuildVersionBump = Schema.Literals(["major", "minor", "patch"]);
export type BuildVersionBump = typeof BuildVersionBump.Type;

const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_ENTRY_VERSION =
  /^(?:linxwork-|Linxwork-)((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-(?:arm64|x64|universal)\.|$)/;
const RELEASE_TAG_VERSION = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

interface StableSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseStableReleaseVersion(version: string): StableSemver | undefined {
  const match = STABLE_SEMVER.exec(version.trim());
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  return { major, minor, patch };
}

export function releaseVersionFromReleaseEntry(entry: string): string | undefined {
  return RELEASE_ENTRY_VERSION.exec(entry.trim())?.[1];
}

export function releaseVersionFromTag(tag: string): string | undefined {
  return RELEASE_TAG_VERSION.exec(tag.trim())?.[1];
}

export function compareStableReleaseVersions(left: StableSemver, right: StableSemver): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

export interface ReleaseVersionCandidates {
  readonly releaseEntries?: Iterable<string>;
  readonly tags?: Iterable<string>;
  readonly manifestVersion?: string;
}

export interface ResolvedNextReleaseVersion {
  readonly current: string;
  readonly next: string;
}

export function resolveNextReleaseVersion(
  candidates: ReleaseVersionCandidates,
  bump: BuildVersionBump,
): ResolvedNextReleaseVersion | undefined {
  const versions = new Map<string, StableSemver>();
  const add = (version: string | undefined) => {
    if (!version) return;
    const parsed = parseStableReleaseVersion(version);
    if (parsed) versions.set(version, parsed);
  };

  for (const entry of candidates.releaseEntries ?? []) {
    add(releaseVersionFromReleaseEntry(entry));
  }
  for (const tag of candidates.tags ?? []) {
    add(releaseVersionFromTag(tag));
  }
  add(candidates.manifestVersion);

  let current: string | undefined;
  let highest: StableSemver | undefined;
  for (const [version, parsed] of versions) {
    if (!highest || compareStableReleaseVersions(parsed, highest) > 0) {
      current = version;
      highest = parsed;
    }
  }
  if (!current || !highest) return undefined;

  const next =
    bump === "major"
      ? `${highest.major + 1}.0.0`
      : bump === "minor"
        ? `${highest.major}.${highest.minor + 1}.0`
        : `${highest.major}.${highest.minor}.${highest.patch + 1}`;
  if (!parseStableReleaseVersion(next)) return undefined;
  return { current, next };
}
