// @effect-diagnostics nodeBuiltinImport:off - verifies the exact bytes of an immutable Linx reference.
import * as NodeCrypto from "node:crypto";

import { LINX_EXPERT_REFERENCE_MAX_BYTES } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { LinxDependencyMissingError, LinxSkillInputError } from "../persistence/Errors.ts";
import type { LinxResourceStore } from "../persistence/LinxResourceStore.ts";

interface Reference {
  readonly name: string;
  readonly relativePath: string;
  readonly sha256: string;
}

export const readExpertReference = Effect.fn("ExpertReference.read")(function* (
  resources: LinxResourceStore["Service"],
  reference: Reference,
) {
  const unavailable = new LinxDependencyMissingError({
    entity: "reference",
    id: `${reference.name} (${reference.sha256})`,
    category: "missing-or-hash-mismatch",
  });
  if (
    reference.relativePath !==
    `expert-references/${reference.sha256.slice(0, 2)}/${reference.sha256}.txt`
  ) {
    return yield* unavailable;
  }
  const bytes = yield* resources
    .read(reference.relativePath, undefined, LINX_EXPERT_REFERENCE_MAX_BYTES)
    .pipe(Effect.mapError(() => unavailable));
  if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== reference.sha256) {
    return yield* unavailable;
  }
  return yield* decodeReference(bytes);
});

const decodeReference = (bytes: Uint8Array) =>
  Effect.try({
    try: () => {
      if (
        bytes.byteLength === 0 ||
        bytes.byteLength > LINX_EXPERT_REFERENCE_MAX_BYTES ||
        bytes.includes(0)
      ) {
        throw new Error("invalid reference bytes");
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    },
    catch: () =>
      new LinxSkillInputError({
        location: "expert reference",
        reason: "Expected a nonempty UTF-8 text reference within the size limit",
      }),
  });

export const pinExpertReference = Effect.fn("ExpertReference.pin")(function* (
  resources: LinxResourceStore["Service"],
  input: { readonly name: string; readonly base64: string; readonly sourceLabel?: string },
) {
  const bytes = Buffer.from(input.base64, "base64");
  if (bytes.toString("base64") !== input.base64) {
    return yield* new LinxSkillInputError({
      location: "expert reference",
      reason: "Invalid base64 encoding",
    });
  }
  yield* decodeReference(bytes);
  const reference = yield* resources.put({ kind: "expert-references", bytes, extension: "txt" });
  return {
    name: input.name,
    ...reference,
    ...(input.sourceLabel === undefined ? {} : { sourceLabel: input.sourceLabel }),
  };
});
