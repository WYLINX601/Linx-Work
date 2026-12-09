import { LinxSkillCategory, LinxSkillRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

import { LinxSkillInputError } from "../persistence/Errors.ts";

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
  category: LinxSkillCategory,
  entry: Schema.Literal(ENTRY_FILE),
  dependencies: Schema.optionalKey(Schema.Array(LinxSkillRef)),
});
const decodeV1 = Schema.decodeUnknownSync(ManifestV1);
const decodeV2 = Schema.decodeUnknownSync(ManifestV2, { onExcessProperty: "error" });

const Frontmatter = Schema.Struct({
  name: Schema.String,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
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

  // Syntax is already validated. Scan decoded tokens before JSON.parse's last-key-wins result is used.
  const objects: Set<string>[] = [];
  for (const [token, quoted, keySeparator] of text.matchAll(
    /("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/g,
  )) {
    if (token === "{") {
      objects.push(new Set());
    } else if (token === "}") {
      objects.pop();
    } else if (quoted !== undefined) {
      const string = JSON.parse(quoted) as string;
      if (!string.isWellFormed()) {
        throw new LinxSkillInputError({
          location: MANIFEST_FILE,
          reason: "JSON strings must not contain unpaired surrogates",
        });
      }
      if (keySeparator !== undefined) {
        const keys = objects.at(-1);
        if (keys?.has(string)) {
          throw new LinxSkillInputError({
            location: MANIFEST_FILE,
            reason: "duplicate JSON object key",
          });
        }
        keys?.add(string);
      }
    }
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
