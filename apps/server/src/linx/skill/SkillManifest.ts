import { LinxSkillCategory, LinxSkillRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

import { LinxSkillInputError } from "../persistence/Errors.ts";
import { invalidJsonToken } from "../persistence/JsonValidation.ts";

export const MANIFEST_FILE = "linx-skill.json";
const ENTRY_FILE = "SKILL.md";

const SkillVersion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const ManifestV1 = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  version: SkillVersion,
  entry: Schema.String,
  license: Schema.optionalKey(Schema.String),
  dependencies: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        packageId: Schema.String,
        revision: Schema.Number,
        contentHash: Schema.String,
      }),
    ),
  ),
});
const ManifestV2 = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  name: Schema.String.check(
    Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/),
    Schema.isMaxLength(64),
  ),
  version: SkillVersion,
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  entry: Schema.Literal(ENTRY_FILE),
  dependencies: Schema.optionalKey(Schema.Array(LinxSkillRef)),
});
const decodeV1 = Schema.decodeUnknownSync(ManifestV1);
const decodeV2 = Schema.decodeUnknownSync(ManifestV2, { onExcessProperty: "error" });

const Frontmatter = Schema.Struct({
  name: Schema.String,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  version: Schema.optionalKey(SkillVersion),
  metadata: Schema.optionalKey(
    Schema.Struct({
      version: Schema.optionalKey(SkillVersion),
    }),
  ),
  license: Schema.optionalKey(Schema.String),
  compatibility: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  ),
});
const decodeFrontmatter = Schema.decodeUnknownSync(Frontmatter);

export const decodeSkillManifest = (bytes: Uint8Array) => {
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new LinxSkillInputError({
      location: MANIFEST_FILE,
      reason: "expected a UTF-8 JSON document",
    });
  }

  const invalidToken = invalidJsonToken(text);
  if (invalidToken !== null) {
    throw new LinxSkillInputError({ location: MANIFEST_FILE, reason: invalidToken });
  }

  const version =
    typeof parsed === "object" &&
    parsed !== null &&
    "schemaVersion" in parsed &&
    Object.hasOwn(parsed, "schemaVersion")
      ? parsed.schemaVersion
      : undefined;
  if (version !== undefined && version !== 2) {
    throw new LinxSkillInputError({
      location: `${MANIFEST_FILE} schemaVersion`,
      reason: "only schema version 2 is supported",
    });
  }
  try {
    return version === 2 ? decodeV2(parsed) : { ...decodeV1(parsed), schemaVersion: 1 as const };
  } catch {
    throw new LinxSkillInputError({
      location: MANIFEST_FILE,
      reason:
        version === 2
          ? "expected a valid v2 name, version, category, SKILL.md entry and optional exact dependency refs, with no extra fields"
          : "invalid legacy manifest fields",
    });
  }
};

export const readSkillFrontmatter = (bytes: Uint8Array, name: string) => {
  let metadata: typeof Frontmatter.Type;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
    if (frontmatter === undefined) throw new Error("Missing frontmatter delimiters");
    metadata = decodeFrontmatter(parseYaml(frontmatter, { logLevel: "silent" }));
    for (const value of [metadata.description, metadata.license, metadata.compatibility]) {
      if (value !== undefined && !value.isWellFormed()) throw new Error("Invalid Unicode");
    }
    if (metadata.description.trim().length === 0) throw new Error("Empty description");
  } catch {
    throw new LinxSkillInputError({
      location: `${ENTRY_FILE} frontmatter`,
      reason:
        "expected valid YAML with a name, nonempty description and optional license and compatibility strings",
    });
  }
  if (metadata.name !== name) {
    throw new LinxSkillInputError({
      location: `${ENTRY_FILE} frontmatter name`,
      reason: "must match the manifest name",
    });
  }
  return metadata;
};

/** A standard SKILL.md directory without a Linx manifest. */
export const readStandardSkillFrontmatter = (bytes: Uint8Array, directoryName: string) => {
  let metadata: typeof Frontmatter.Type;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
    if (frontmatter === undefined) throw new Error("Missing frontmatter delimiters");
    metadata = decodeFrontmatter(parseYaml(frontmatter, { logLevel: "silent" }));
    if (metadata.name !== directoryName) throw new Error("Name mismatch");
    for (const value of [
      metadata.name,
      metadata.description,
      metadata.version,
      metadata.metadata?.version,
      metadata.license,
      metadata.compatibility,
    ]) {
      if (value !== undefined && !value.isWellFormed()) throw new Error("Invalid Unicode");
    }
    if (metadata.description.trim().length === 0) throw new Error("Empty description");
  } catch {
    throw new LinxSkillInputError({
      location: `${ENTRY_FILE} frontmatter`,
      reason:
        "expected valid YAML whose name matches the directory, a nonempty description, and optional version, metadata.version, license and compatibility strings",
    });
  }
  return {
    metadata,
    version: metadata.version ?? metadata.metadata?.version ?? "0.0.0-import",
    category: null as LinxSkillCategory | null,
  };
};
