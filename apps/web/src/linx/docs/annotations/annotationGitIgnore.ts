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

const POSIX_CHAR_CLASSES: Readonly<Record<string, string>> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: " \\t",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "\\x21-\\x7E",
  lower: "a-z",
  print: "\\x20-\\x7E",
  punct: "!\"#$%&'()*+,\\-./:;<=>?@[\\\\\\]^_`{|}~",
  space: " \\t\\r\\n\\v\\f",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
};

function parseCharClass(
  pattern: string,
  startIndex: number,
): { readonly regex: string; readonly endIndex: number } | null {
  let index = startIndex + 1;
  if (index >= pattern.length) return null;
  let negated = false;
  if (pattern[index] === "!" || pattern[index] === "^") {
    negated = true;
    index += 1;
  }
  let content = "";
  let first = true;
  while (index < pattern.length) {
    const ch = pattern[index] ?? "";
    if (ch === "]" && !first) {
      return {
        regex: `(?!/)[${negated ? "^" : ""}${content}]`,
        endIndex: index,
      };
    }
    first = false;
    if (ch === "[" && pattern[index + 1] === ":") {
      const closing = pattern.indexOf(":]", index + 2);
      if (closing !== -1) {
        const className = pattern.slice(index + 2, closing);
        const mapped = POSIX_CHAR_CLASSES[className];
        if (mapped !== undefined) {
          content += mapped;
          index = closing + 2;
          continue;
        }
      }
    }
    if (ch === "\\" && index + 1 < pattern.length) {
      const escaped = pattern[index + 1] ?? "";
      content +=
        escaped === "\\" || escaped === "]" || escaped === "-" || escaped === "^"
          ? `\\${escaped}`
          : escaped;
      index += 2;
      continue;
    }
    if (ch === "]") {
      content += "\\]";
    } else if (ch === "\\") {
      content += "\\\\";
    } else {
      content += ch;
    }
    index += 1;
  }
  return null;
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "\\" && index + 1 < pattern.length) {
      source += (pattern[index + 1] ?? "").replace(REGEX_SPECIAL, "\\$&");
      index += 1;
      continue;
    }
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
    if (character === "[") {
      const parsed = parseCharClass(pattern, index);
      if (parsed !== null) {
        source += parsed.regex;
        index = parsed.endIndex;
        continue;
      }
    }
    source += character.replace(REGEX_SPECIAL, "\\$&");
  }
  try {
    return new RegExp(`${source}$`, "u");
  } catch {
    return new RegExp(`^${pattern.replace(REGEX_SPECIAL, "\\$&")}$`, "u");
  }
}

/** Resolves each parent first because Git does not traverse an excluded directory. */
export function matchingGitIgnoreRule(gitignore: string, relativePath: string): string | null {
  const segments = relativePath.replace(/^\/+/u, "").split("/");
  const rules = gitignore.split(/\r?\n/u).flatMap((rawLine) => {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) return [];
    const negated = line.startsWith("!");
    const rawPattern = (negated ? line.slice(1) : line).trim();
    const directoryOnly = rawPattern.endsWith("/");
    const anchored = rawPattern.startsWith("/");
    const body = rawPattern.slice(anchored ? 1 : 0).replace(/\/+$/u, "");
    if (body.length === 0) return [];
    return [
      {
        line,
        negated,
        directoryOnly,
        rooted: anchored || body.includes("/"),
        pattern: globToRegExp(body),
      },
    ];
  });

  let path = "";
  for (const [index, segment] of segments.entries()) {
    path = index === 0 ? segment : `${path}/${segment}`;
    const isDirectory = index < segments.length - 1;
    let matched: string | null = null;
    for (const rule of rules) {
      if (rule.directoryOnly && !isDirectory) continue;
      if (rule.pattern.test(rule.rooted ? path : segment)) {
        matched = rule.negated ? null : rule.line;
      }
    }
    if (matched !== null) return matched;
  }
  return null;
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
