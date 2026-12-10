import { LinxExpertConfiguration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { canonicalSkillRefs } from "../skill/SkillDependencyResolver.ts";

const compareUtf8 = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));

const encodeString = (value: string): string => {
  if (!value.isWellFormed()) {
    throw new Error("An Expert configuration string contains an unpaired surrogate.");
  }
  return JSON.stringify(value);
};

/** Canonical JSON for Expert v2 fingerprints and requests. */
export const canonicalExpertV2Json = (value: unknown): string => {
  if (typeof value === "string") return encodeString(value);
  if (typeof value === "boolean" || value === null) return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalExpertV2Json).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const entries = Object.entries(value).sort(([left], [right]) => compareUtf8(left, right));
      return `{${entries.map(([key, child]) => `${encodeString(key)}:${canonicalExpertV2Json(child)}`).join(",")}}`;
    }
  }
  throw new Error("Expert fingerprints require JSON values and safe integers.");
};

const decodeConfiguration = Schema.decodeUnknownSync(LinxExpertConfiguration, {
  onExcessProperty: "error",
});

export const normalizeExpertV2Configuration = (configuration: unknown): LinxExpertConfiguration => {
  const validated = decodeConfiguration(configuration);
  return {
    ...validated,
    skillRoots: canonicalSkillRefs(validated.skillRoots),
    references: [...validated.references].sort((left, right) => compareUtf8(left.name, right.name)),
    nativeTools: [...validated.nativeTools].sort(compareUtf8),
    mcpGrants: validated.mcpGrants
      .map((grant) => ({ ...grant, tools: [...grant.tools].sort(compareUtf8) }))
      .sort((left, right) => compareUtf8(left.connectionId, right.connectionId)),
  };
};
