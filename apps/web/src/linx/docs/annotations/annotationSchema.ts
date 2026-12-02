/* oxlint-disable t3code/no-untranslated-copy -- Sidecar diagnostics are technical strings; AnnotationRail owns the localized UI copy. */
import * as Schema from "effect/Schema";

export const ANNOTATION_SIDECAR_VERSION = 1;
export const ANNOTATION_CONTEXT_LENGTH = 32;
export const ANNOTATION_MAX_QUOTE_LENGTH = 2_000;
export const LINX_DIR = ".linx";
export const LINX_ANNOTATIONS_DIR = `${LINX_DIR}/annotations`;
/** Mirrors the contracts' workspace write-path ceiling; the sidecar adds 23 characters. */
const ANNOTATION_SIDECAR_PATH_MAX_LENGTH = 1024;
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export type AnnotationPathErrorReason =
  | "empty_path"
  | "absolute_path"
  | "path_escapes_root"
  | "nul_byte"
  | "path_too_long";

// @effect-diagnostics-next-line extendsNativeError:off -- synchronous callers throw on invalid paths; there is no Effect failure channel here.
export class AnnotationPathError extends Error {
  constructor(
    readonly reason: AnnotationPathErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "AnnotationPathError";
  }
}

const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:(\/|$)/;

/**
 * The sidecar lives beside the document under a POSIX path, so a Windows drive path or any
 * `..` segment would escape the worktree the annotations belong to.
 */
export function normalizeDocumentRelativePath(documentPath: string): string {
  if (documentPath.length === 0) {
    throw new AnnotationPathError("empty_path", "A document path is required.");
  }
  if (documentPath.includes("\0")) {
    throw new AnnotationPathError("nul_byte", "A document path cannot contain NUL bytes.");
  }
  const slashed = documentPath.replaceAll("\\", "/");
  if (slashed.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(slashed)) {
    throw new AnnotationPathError("absolute_path", "A document path must be workspace-relative.");
  }
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw new AnnotationPathError(
        "path_escapes_root",
        "A document path cannot escape the workspace root.",
      );
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new AnnotationPathError("empty_path", "A document path is required.");
  }
  const normalized = segments.join("/");
  if (`${LINX_ANNOTATIONS_DIR}/${normalized}.json`.length > ANNOTATION_SIDECAR_PATH_MAX_LENGTH) {
    throw new AnnotationPathError(
      "path_too_long",
      "The document path is too long to hold an annotation sidecar.",
    );
  }
  return normalized;
}

export function annotationSidecarPath(documentPath: string): string {
  return `${LINX_ANNOTATIONS_DIR}/${normalizeDocumentRelativePath(documentPath)}.json`;
}

const IsoTimestamp = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
      !Number.isNaN(Date.parse(value)),
    { message: "Expected an ISO 8601 UTC timestamp." },
  ),
);

export const AnnotationRecordSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
  headingPath: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(
    Schema.isMaxLength(32),
  ),
  approxCharOffset: NonNegativeInt,
  exact: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(ANNOTATION_MAX_QUOTE_LENGTH),
  ),
  prefix: Schema.String.check(Schema.isMaxLength(ANNOTATION_CONTEXT_LENGTH)),
  suffix: Schema.String.check(Schema.isMaxLength(ANNOTATION_CONTEXT_LENGTH)),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
});
export type AnnotationRecord = typeof AnnotationRecordSchema.Type;

export const AnnotationSidecarSchema = Schema.Struct({
  version: Schema.Literal(ANNOTATION_SIDECAR_VERSION),
  documentPath: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(ANNOTATION_SIDECAR_PATH_MAX_LENGTH),
  ),
  annotations: Schema.Array(AnnotationRecordSchema).check(Schema.isMaxLength(1_000)),
});
export type AnnotationSidecar = typeof AnnotationSidecarSchema.Type;

const decodeAnnotationSidecar = Schema.decodeUnknownSync(AnnotationSidecarSchema, {
  onExcessProperty: "error",
});

export type AnnotationSidecarFailureReason =
  | "invalid_json"
  | "invalid_schema"
  | "invalid_path"
  | "document_path_mismatch";

export type AnnotationSidecarParseResult =
  | { readonly ok: true; readonly sidecar: AnnotationSidecar }
  | {
      readonly ok: false;
      readonly reason: AnnotationSidecarFailureReason;
      readonly message: string;
    };

export function emptyAnnotationSidecar(documentPath: string): AnnotationSidecar {
  return {
    version: ANNOTATION_SIDECAR_VERSION,
    documentPath: normalizeDocumentRelativePath(documentPath),
    annotations: [],
  };
}

export function parseAnnotationSidecar(
  text: string,
  expectedDocumentPath?: string,
): AnnotationSidecarParseResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json", message: "The sidecar is not valid JSON." };
  }
  let decoded: AnnotationSidecar;
  try {
    decoded = decodeAnnotationSidecar(json);
  } catch {
    return {
      ok: false,
      reason: "invalid_schema",
      message: "The sidecar does not match the annotation schema.",
    };
  }
  let normalized: string;
  try {
    normalized = normalizeDocumentRelativePath(decoded.documentPath);
  } catch {
    return { ok: false, reason: "invalid_path", message: "The sidecar document path is invalid." };
  }
  if (normalized !== decoded.documentPath) {
    return {
      ok: false,
      reason: "invalid_path",
      message: "The sidecar document path is not normalized.",
    };
  }
  if (expectedDocumentPath !== undefined && normalized !== expectedDocumentPath) {
    return {
      ok: false,
      reason: "document_path_mismatch",
      message: "The sidecar belongs to a different document.",
    };
  }
  return { ok: true, sidecar: decoded };
}

/** Validates through the same schema readers use, so a save never writes a sidecar it cannot load. */
export function validateAnnotationSidecar(sidecar: AnnotationSidecar): AnnotationSidecar {
  return decodeAnnotationSidecar(sidecar);
}

function compareAnnotations(left: AnnotationRecord, right: AnnotationRecord): number {
  return (
    left.approxCharOffset - right.approxCharOffset ||
    left.createdAt.localeCompare(right.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

/**
 * Builds the canonical value with explicit key order and drops any transient editor fields a
 * caller may have attached to an annotation object.
 */
export function canonicalAnnotationSidecar(sidecar: AnnotationSidecar): AnnotationSidecar {
  return {
    version: ANNOTATION_SIDECAR_VERSION,
    documentPath: normalizeDocumentRelativePath(sidecar.documentPath),
    annotations: [...sidecar.annotations].sort(compareAnnotations).map((annotation) => ({
      id: annotation.id,
      body: annotation.body,
      headingPath: [...annotation.headingPath],
      approxCharOffset: annotation.approxCharOffset,
      exact: annotation.exact,
      prefix: annotation.prefix,
      suffix: annotation.suffix,
      createdAt: annotation.createdAt,
      updatedAt: annotation.updatedAt,
    })),
  };
}

export function serializeAnnotationSidecar(sidecar: AnnotationSidecar): string {
  return `${JSON.stringify(canonicalAnnotationSidecar(sidecar), null, 2)}\n`;
}
