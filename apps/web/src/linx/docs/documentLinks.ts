/** Wiki links may omit the extension and may be root- or document-relative. */
export function resolveDocumentLinkPath(currentPath: string, rawTarget: string): string {
  const target = rawTarget.trim().replaceAll("\\", "/");
  if (target.length === 0) return currentPath;
  const extension = (path: string) => {
    const name = path.split("/").at(-1) ?? "";
    return /\.[A-Za-z0-9]+$/u.test(name) ? path : `${path}.md`;
  };
  const normalize = (path: string) => {
    const segments: string[] = [];
    for (const segment of path.split("/")) {
      if (segment.length === 0 || segment === ".") continue;
      if (segment === "..") segments.pop();
      else segments.push(segment);
    }
    return segments.join("/");
  };
  if (target.startsWith("./") || target.startsWith("../")) {
    const directory = currentPath.split("/").slice(0, -1).join("/");
    return normalize(`${directory}/${extension(target)}`);
  }
  return normalize(extension(target.replace(/^\/+/u, "")));
}

const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/u;

interface Fence {
  readonly marker: "`" | "~";
  readonly length: number;
}

function fenceOpening(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line);
  const fence = match?.[1];
  if (!fence) return null;
  // CommonMark forbids backticks in a backtick fence's info string.
  if (fence[0] === "`" && (match[2] ?? "").includes("`")) return null;
  return { marker: fence[0] === "~" ? "~" : "`", length: fence.length };
}

function fencesClosed(line: string, fence: Fence): boolean {
  const match = FENCE_CLOSE.exec(line);
  const closing = match?.[1];
  return closing !== undefined && closing[0] === fence.marker && closing.length >= fence.length;
}

/** The 1-based source line of the first heading whose text matches a `#fragment`. */
export function headingSourceLine(contents: string, heading: string): number | undefined {
  const wanted = heading.trim().replace(/\s+/gu, " ").toLowerCase();
  if (wanted.length === 0) return undefined;
  const lines = contents.split(/\r?\n/u);
  let fence: Fence | null = null;
  for (const [index, line] of lines.entries()) {
    if (fence !== null) {
      // A `# heading` comment inside a code block is content, not a link target.
      if (fencesClosed(line, fence)) fence = null;
      continue;
    }
    const opening = fenceOpening(line);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    const match = ATX_HEADING.exec(line);
    if (match === null) continue;
    if ((match[1] ?? "").trim().replace(/\s+/gu, " ").toLowerCase() === wanted) return index + 1;
  }
  return undefined;
}
