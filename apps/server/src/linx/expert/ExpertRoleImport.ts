// @effect-diagnostics nodeBuiltinImport:off - the role source digest identifies the uploaded bytes.
import * as NodeCrypto from "node:crypto";

import {
  LINX_EXPERT_ROLE_IMPORT_MAX_BYTES,
  LinxPreviewExpertRoleImportInput,
  type LinxExpertConfiguration,
  type LinxExpertRoleImportPreview,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { LinxSkillInputError } from "../persistence/Errors.ts";

type RoleDraft = Pick<LinxExpertConfiguration, "persona" | "instructions" | "roleSource">;
type ImportInput = Pick<LinxPreviewExpertRoleImportInput, "label" | "base64">;

const isLabel = Schema.is(LinxPreviewExpertRoleImportInput.fields.label);

const invalidRole = (reason: string) =>
  new LinxSkillInputError({ location: "Expert role import", reason });

const decodeSource = (base64: string) => {
  if (base64.length > Math.ceil(LINX_EXPERT_ROLE_IMPORT_MAX_BYTES / 3) * 4) {
    throw invalidRole("role sources must be no larger than 128 KiB");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== base64) {
    throw invalidRole("expected a canonical base64-encoded Markdown document");
  }
  if (bytes.length > LINX_EXPERT_ROLE_IMPORT_MAX_BYTES) {
    throw invalidRole("role sources must be no larger than 128 KiB");
  }
  let markdown: string;
  try {
    markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalidRole("role sources must be valid UTF-8");
  }
  if (markdown.includes("\0")) throw invalidRole("role sources must be text");
  return { bytes, markdown };
};

interface Heading {
  readonly name: string;
  readonly level: number;
  readonly index: number;
}

const topLevelHeadings = (lines: ReadonlyArray<string>, start: number): ReadonlyArray<Heading> => {
  const headings: Heading[] = [];
  let fence: string | undefined;
  let inComment = false;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (
        marker?.[1] !== undefined &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        marker[2]?.trim() === ""
      ) {
        fence = undefined;
      }
      continue;
    }
    if (inComment || line.trimStart().startsWith("<!--")) {
      inComment = !line.includes("-->");
      continue;
    }
    if (marker?.[1] !== undefined) {
      fence = marker[1];
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      headings.push({
        name: heading[2]
          .replace(/[ \t]+#+[ \t]*$/, "")
          .trim()
          .toLowerCase(),
        level: heading[1].length,
        index,
      });
    }
  }
  return headings;
};

const importSections = (markdown: string): Pick<RoleDraft, "persona" | "instructions"> => {
  const lines = markdown.split(/\r\n|\r|\n/u);
  const frontmatterEnd =
    lines[0] === "---" ? lines.findIndex((line, index) => index > 0 && line === "---") : 0;
  if (frontmatterEnd < 0) {
    throw invalidRole("the role source frontmatter is not closed");
  }
  const isBmadAgent =
    frontmatterEnd > 0 &&
    lines
      .slice(1, frontmatterEnd)
      .some((line) => /^name:[ \t]*bmad-agent-[a-z0-9-]+[ \t]*$/u.test(line));
  const headings = topLevelHeadings(lines, frontmatterEnd === 0 ? 0 : frontmatterEnd + 1);

  const section = (name: string, level?: number) => {
    const matching = headings.filter(
      (entry) => entry.name === name && (level === undefined || entry.level === level),
    );
    if (matching.length > 1) throw invalidRole("role sections must have unique headings");
    const heading = matching[0];
    if (heading === undefined) return undefined;
    const next = headings.find(
      (entry) => entry.index > heading.index && entry.level <= heading.level,
    );
    return {
      level: heading.level,
      text: lines
        .slice(heading.index + 1, next?.index ?? lines.length)
        .join("\n")
        .trim(),
    };
  };

  const explicitPersona = section("persona");
  if (explicitPersona !== undefined) {
    if (explicitPersona.text.length === 0) throw invalidRole("the Persona section is empty");
    return {
      persona: explicitPersona.text,
      instructions: section("instructions", explicitPersona.level)?.text ?? "",
    };
  }

  if (isBmadAgent) {
    const overview = section("overview", 2)?.text;
    // Installed BMAD agents put the identity sentence and working behavior in Overview.
    const identity = /^You are [^\n]+?\.(?:\s|$)/u.exec(overview ?? "");
    if (overview !== undefined && identity !== null) {
      return {
        persona: identity[0].trim(),
        instructions: overview.slice(identity[0].length).trim(),
      };
    }
  }

  throw invalidRole("expected a Persona section or a BMAD agent Overview");
};

/** Produces an editable draft from one user-supplied entry without consulting the host. */
export const previewExpertRoleImport = (
  input: ImportInput,
  previous?: RoleDraft,
): LinxExpertRoleImportPreview => {
  if (!isLabel(input.label)) throw invalidRole("the source label is invalid");
  const { bytes, markdown } = decodeSource(input.base64);
  const { persona, instructions } = importSections(markdown);
  const roleSource = {
    label: input.label,
    sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
  };
  const changes: Array<LinxExpertRoleImportPreview["changes"][number]> = [];
  if (previous?.persona !== persona) changes.push("persona");
  if (previous?.instructions !== instructions) changes.push("instructions");
  if (
    previous?.roleSource?.label !== roleSource.label ||
    previous.roleSource.sha256 !== roleSource.sha256
  ) {
    changes.push("roleSource");
  }
  return { persona, instructions, roleSource, changes };
};
