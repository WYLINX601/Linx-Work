export const EXCALIDRAW_MAX_FILE_BYTES = 10 * 1024 * 1024;
const EXCALIDRAW_DOCUMENT_VERSION = 2;

/** Structural subset of Excalidraw's element type; keeps this module importable without the editor. */
export interface ExcalidrawElementLike {
  readonly id: string;
  readonly version: number;
  readonly versionNonce: number;
  readonly isDeleted: boolean;
}

export interface ExcalidrawBinaryFileLike {
  readonly id: string;
  readonly mimeType: string;
  readonly dataURL: string;
  readonly created: number;
}

export type ExcalidrawFilesLike = Readonly<Record<string, ExcalidrawBinaryFileLike>>;

/** The appState keys a saved document owns; everything else is transient view state. */
export interface ExcalidrawAppStateLike {
  readonly viewBackgroundColor?: string | null;
  readonly gridSize?: number | null;
}

export interface PersistedAppState {
  readonly viewBackgroundColor: string | null;
  readonly gridSize: number | null;
}

export interface ExcalidrawSceneInput {
  readonly elements: readonly ExcalidrawElementLike[];
  readonly files: ExcalidrawFilesLike;
  readonly appState: ExcalidrawAppStateLike;
}

export type SceneChangeReason = "elements" | "files" | "app-state";

export interface SceneChangeDecision {
  readonly changed: boolean;
  readonly reason: SceneChangeReason | null;
}

/**
 * Mirrors Excalidraw's exported `getSceneVersion`: versions only move when an element is
 * added, edited or deleted, so panning and selection leave the sum untouched.
 */
const getSceneVersion = (elements: readonly ExcalidrawElementLike[]) =>
  elements.reduce((version, next) => version + next.version, 0);

const fingerprintElements = (elements: readonly ExcalidrawElementLike[]) =>
  `${elements.length}:${getSceneVersion(elements)}`;

/**
 * Only binaries the visible scene actually references matter, and the digest must follow the
 * bytes: replacing an image with another of the same encoded length is still a change.
 */
const referencedFileIds = (elements: readonly ExcalidrawElementLike[]): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const element of elements) {
    if (element.isDeleted) continue;
    const fileId = (element as { readonly fileId?: unknown }).fileId;
    if (typeof fileId === "string" && fileId.length > 0) ids.add(fileId);
  }
  return ids;
};

/** FNV-1a pair over the data URL; a length alone misses equal-length replacements. */
const fingerprintValue = (value: string): string => {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16)}:${(second >>> 0).toString(16)}`;
};

const fingerprintFiles = (elements: readonly ExcalidrawElementLike[], files: ExcalidrawFilesLike) =>
  [...referencedFileIds(elements)]
    .filter((id) => files[id] !== undefined)
    .sort()
    .map((id) => {
      const file = files[id];
      return file === undefined
        ? id
        : `${id}:${file.mimeType}:${file.created}:${fingerprintValue(file.dataURL)}`;
    })
    .join("|");

const fingerprintAppState = (appState: ExcalidrawAppStateLike) =>
  `${appState.viewBackgroundColor ?? ""}|${appState.gridSize ?? ""}`;

interface SceneFingerprint {
  readonly elements: string;
  readonly files: string;
  readonly appState: string;
}

const fingerprintScene = (scene: ExcalidrawSceneInput): SceneFingerprint => ({
  elements: fingerprintElements(scene.elements),
  files: fingerprintFiles(scene.elements, scene.files),
  appState: fingerprintAppState(scene.appState),
});

export interface SceneChangeGuard {
  /** The first call seeds the baseline; later calls report only persisted changes. */
  readonly evaluate: (scene: ExcalidrawSceneInput) => SceneChangeDecision;
  readonly reset: () => void;
}

/**
 * Excalidraw's onChange fires for viewport and selection churn too. Persisting every call
 * would rewrite the file on pan/zoom and poison Git diffs, so only scene content, referenced
 * binaries and persisted appState count as changes.
 */
export function createSceneChangeGuard(): SceneChangeGuard {
  let baseline: SceneFingerprint | null = null;
  return {
    evaluate: (scene) => {
      const next = fingerprintScene(scene);
      if (baseline === null) {
        baseline = next;
        return { changed: false, reason: null };
      }
      const reason: SceneChangeReason | null =
        next.elements !== baseline.elements
          ? "elements"
          : next.files !== baseline.files
            ? "files"
            : next.appState !== baseline.appState
              ? "app-state"
              : null;
      baseline = next;
      return { changed: reason !== null, reason };
    },
    reset: () => {
      baseline = null;
    },
  };
}

export interface SerializeOptions {
  readonly source?: string;
}

/** Standard `.excalidraw` JSON with transient appState stripped and files order-stable. */
export function serializeExcalidrawScene(
  scene: ExcalidrawSceneInput,
  options: SerializeOptions = {},
): string {
  const referenced = referencedFileIds(scene.elements);
  const files = Object.fromEntries(
    Object.keys(scene.files)
      .filter((id) => referenced.has(id))
      .sort()
      .map((id) => [id, scene.files[id]]),
  );
  return JSON.stringify({
    type: "excalidraw",
    version: EXCALIDRAW_DOCUMENT_VERSION,
    source: options.source ?? "linx",
    elements: scene.elements,
    appState: {
      viewBackgroundColor: scene.appState.viewBackgroundColor ?? null,
      gridSize: scene.appState.gridSize ?? null,
    },
    files,
  });
}

export type ExcalidrawParseFailureReason =
  | "too_large"
  | "invalid_json"
  | "unsupported_document"
  | "corrupt"
  | "truncated";

/** A write past the read ceiling (leaving 3 bytes for a preserved UTF-8 BOM) could not be reopened. */
export function excalidrawWithinWriteLimit(serialized: string): boolean {
  const maxBytes = EXCALIDRAW_MAX_FILE_BYTES - 3;
  if (serialized.length > maxBytes) return false;
  return new TextEncoder().encode(serialized).byteLength <= maxBytes;
}

export interface ParsedExcalidrawScene {
  readonly elements: readonly ExcalidrawElementLike[];
  readonly files: ExcalidrawFilesLike;
  readonly appState: PersistedAppState;
}

export type ExcalidrawParseResult =
  | { readonly ok: true; readonly scene: ParsedExcalidrawScene }
  | { readonly ok: false; readonly reason: ExcalidrawParseFailureReason };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A scene element Excalidraw can mount. Null, scalars and objects missing the fields the
 * editor dereferences (`id`, `type`, version counters) are corruption, not an empty canvas.
 */
const isExcalidrawElementLike = (value: unknown): value is ExcalidrawElementLike =>
  isRecord(value) &&
  typeof value.id === "string" &&
  value.id.length > 0 &&
  typeof value.type === "string" &&
  value.type.length > 0 &&
  typeof value.version === "number" &&
  Number.isFinite(value.version) &&
  typeof value.versionNonce === "number" &&
  Number.isFinite(value.versionNonce) &&
  typeof value.isDeleted === "boolean";

/**
 * Embedded binaries Excalidraw dereferences by these fields; a malformed entry would throw
 * inside the editor's `onChange` instead of surfacing as a readable error card.
 */
const isExcalidrawBinaryFileLike = (value: unknown): value is ExcalidrawBinaryFileLike =>
  isRecord(value) &&
  typeof value.id === "string" &&
  value.id.length > 0 &&
  typeof value.mimeType === "string" &&
  typeof value.dataURL === "string" &&
  value.dataURL.trim().length > 0;

/** Files are looked up by their map key, so a mismatched key would mount the wrong image. */
const isExcalidrawFilesLike = (value: unknown): value is ExcalidrawFilesLike =>
  isRecord(value) &&
  Object.entries(value).every(
    ([key, entry]) => isExcalidrawBinaryFileLike(entry) && entry.id === key,
  );

/**
 * Excalidraw's `addFiles` skips an existing `fileId`, so a changed image needs a
 * remount: this compares only the binaries the new scene reuses by id.
 */
export function externalFilesReplaced(
  current: ExcalidrawFilesLike,
  next: ExcalidrawFilesLike,
): boolean {
  for (const [id, file] of Object.entries(next)) {
    const existing = current[id];
    if (existing === undefined) continue;
    if (existing.dataURL !== file.dataURL || existing.mimeType !== file.mimeType) return true;
  }
  return false;
}

/** Never throws: corrupt or oversized files become a structured failure for the error card. */
export function parseExcalidrawFile(contents: string): ExcalidrawParseResult {
  if (
    contents.length > EXCALIDRAW_MAX_FILE_BYTES ||
    new TextEncoder().encode(contents).byteLength > EXCALIDRAW_MAX_FILE_BYTES
  ) {
    return { ok: false, reason: "too_large" };
  }
  let document: unknown;
  try {
    document = JSON.parse(contents);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!isRecord(document) || document.type !== "excalidraw" || !Array.isArray(document.elements)) {
    return { ok: false, reason: "unsupported_document" };
  }
  if (!document.elements.every(isExcalidrawElementLike)) {
    return { ok: false, reason: "unsupported_document" };
  }
  const filesValue = document.files;
  if (filesValue !== undefined && !isExcalidrawFilesLike(filesValue)) {
    return { ok: false, reason: "corrupt" };
  }
  const appState = isRecord(document.appState) ? document.appState : {};
  return {
    ok: true,
    scene: {
      elements: document.elements,
      files: isRecord(filesValue) ? (filesValue as unknown as ExcalidrawFilesLike) : {},
      appState: {
        viewBackgroundColor:
          typeof appState.viewBackgroundColor === "string" ? appState.viewBackgroundColor : null,
        gridSize: typeof appState.gridSize === "number" ? appState.gridSize : null,
      },
    },
  };
}

/** The editor methods this module reads; structural so tests need no Excalidraw bundle. */
export interface ExcalidrawEditorApi {
  getSceneElements(): readonly ExcalidrawElementLike[];
  getAppState(): ExcalidrawAppStateLike;
  getFiles(): ExcalidrawFilesLike;
}

/** Reads the live scene through Excalidraw's imperative API. */
export function readSceneFromApi(api: ExcalidrawEditorApi): ExcalidrawSceneInput {
  return {
    elements: api.getSceneElements(),
    files: api.getFiles(),
    appState: api.getAppState(),
  };
}

export interface ExcalidrawPngExportRequest {
  readonly elements: readonly ExcalidrawElementLike[];
  readonly files: ExcalidrawFilesLike;
  readonly appState: {
    readonly viewBackgroundColor: string;
    readonly exportBackground: true;
  };
  readonly mimeType: "image/png";
}

export type ExcalidrawExportToBlob = (request: ExcalidrawPngExportRequest) => Promise<Blob>;

/** Loaded on demand so importing this module never pulls in the editor bundle. */
const exportToBlobWithEditor: ExcalidrawExportToBlob = async (request) => {
  const { exportToBlob } = await import("@excalidraw/excalidraw");
  return exportToBlob(request as never);
};

/** Exports the persisted scene as a PNG whose background matches the saved canvas. */
export function exportExcalidrawPngBlob(
  scene: ExcalidrawSceneInput,
  exportToBlob: ExcalidrawExportToBlob = exportToBlobWithEditor,
): Promise<Blob> {
  return exportToBlob({
    elements: scene.elements,
    files: scene.files,
    appState: {
      viewBackgroundColor: scene.appState.viewBackgroundColor ?? "#ffffff",
      exportBackground: true,
    },
    mimeType: "image/png",
  });
}
