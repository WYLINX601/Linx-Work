import type { GitCheckIgnoreOutput } from "./AnnotationSidecarStore.ts";

export interface AnnotationIgnoreProbeDeps {
  /** The repository-root `.gitignore`; null when the read itself failed. */
  readonly readFile: (
    relativePath: string,
  ) => Promise<{ readonly exists: boolean; readonly contents: string } | null>;
  /** Every ignored untracked file git reports; null when the listing is unavailable. */
  readonly listIgnoredFiles: () => Promise<ReadonlyArray<string> | null>;
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/gu;

function normalizeIgnoredPath(path: string): string {
  return path.replace(/^\/+/u, "").replace(/\/+$/u, "");
}

function ignoredListingMatches(
  ignoredFiles: ReadonlyArray<string>,
  sidecarPath: string,
): string | undefined {
  const target = normalizeIgnoredPath(sidecarPath);
  const segments = target.split("/");
  const ancestors = new Set(
    segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/")),
  );
  return ignoredFiles.find((path) => {
    const candidate = normalizeIgnoredPath(path);
    // Only the sidecar itself or an ancestor directory implies this file is ignored;
    // a sibling sidecar in the same directory says nothing about this one.
    return candidate === target || ancestors.has(candidate);
  });
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        // `**/` also matches zero directories, so `**/.linx` catches a root-level `.linx`.
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }
    if (character === "?") {
      source += "[^/]";
      continue;
    }
    source += character.replace(REGEX_SPECIAL, "\\$&");
  }
  return new RegExp(`${source}$`, "u");
}

/**
 * Applies the root `.gitignore` to one workspace-relative path. Rules run in order and the
 * last match wins, so a later `!` re-includes a path; a rule without a slash matches any
 * path segment, and one with a slash is anchored at the repository root.
 */
export function matchingGitIgnoreRule(gitignore: string, relativePath: string): string | null {
  const target = relativePath.replace(/^\/+/u, "");
  const segments = target.split("/");
  const ancestors = segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
  let matched: string | null = null;

  for (const rawLine of gitignore.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const rawPattern = (negated ? line.slice(1) : line).trim();
    if (rawPattern.length === 0) continue;
    const directoryOnly = rawPattern.endsWith("/");
    const anchored = rawPattern.startsWith("/");
    const body = rawPattern.slice(anchored ? 1 : 0).replace(/\/+$/u, "");
    if (body.length === 0) continue;

    const pattern = globToRegExp(body);
    const matches =
      body.includes("/") || anchored
        ? (directoryOnly ? ancestors : [target, ...ancestors]).some((candidate) =>
            pattern.test(candidate),
          )
        : (directoryOnly ? segments.slice(0, -1) : segments).some((segment) =>
            pattern.test(segment),
          );
    if (matches) matched = negated ? null : line;
  }
  return matched;
}

/**
 * Answers the sidecar store's `git check-ignore`-shaped probe without running git in the
 * browser: the server's ignored-file listing is authoritative for files that already exist,
 * and the root `.gitignore` covers a sidecar that is about to be created.
 */
export async function probeAnnotationIgnored(
  sidecarPath: string,
  deps: AnnotationIgnoreProbeDeps,
): Promise<GitCheckIgnoreOutput> {
  const ignoredFiles = await deps.listIgnoredFiles();
  if (ignoredFiles !== null) {
    const listed = ignoredListingMatches(ignoredFiles, sidecarPath);
    if (listed !== undefined) return { exitCode: 0, stdout: `${listed}\tlisted` };
  }

  const gitignore = await deps.readFile(".gitignore");
  if (gitignore === null) {
    return ignoredFiles === null
      ? { exitCode: 2, stdout: "", stderr: "git_probe_unavailable" }
      : { exitCode: 1, stdout: "" };
  }
  if (!gitignore.exists) return { exitCode: 1, stdout: "" };
  const rule = matchingGitIgnoreRule(gitignore.contents, sidecarPath);
  return rule === null
    ? { exitCode: 1, stdout: "" }
    : { exitCode: 0, stdout: `${sidecarPath}\t${rule}` };
}
