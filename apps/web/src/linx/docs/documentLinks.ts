import { lineNumberAtOffset, parseMarkdownDocument } from "./markdown/MarkdownDocument";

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

/**
 * The 1-based source line of the first heading whose text matches a `#fragment`.
 * The CommonMark parser owns the heading list, so a `# heading` line inside a
 * fenced code block — including a fence nested in a list — never matches.
 */
export function headingSourceLine(contents: string, heading: string): number | undefined {
  const wanted = normalizeHeading(heading);
  if (wanted.length === 0) return undefined;
  const document = parseMarkdownDocument(contents);
  for (const entry of document.headings) {
    if (normalizeHeading(entry.text) !== wanted) continue;
    return lineNumberAtOffset(document.text, entry.start);
  }
  return undefined;
}

function normalizeHeading(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}
