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

/** The 1-based source line of the first heading whose text matches a `#fragment`. */
export function headingSourceLine(contents: string, heading: string): number | undefined {
  const wanted = heading.trim().replace(/\s+/gu, " ").toLowerCase();
  if (wanted.length === 0) return undefined;
  const lines = contents.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const match = ATX_HEADING.exec(line);
    if (match === null) continue;
    if ((match[1] ?? "").trim().replace(/\s+/gu, " ").toLowerCase() === wanted) return index + 1;
  }
  return undefined;
}
