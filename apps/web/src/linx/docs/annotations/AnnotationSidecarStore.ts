/* oxlint-disable t3code/no-untranslated-copy -- Sidecar diagnostics are technical strings; AnnotationRail owns the localized UI copy. */
import {
  ANNOTATION_SIDECAR_VERSION,
  annotationSidecarPath,
  canonicalAnnotationSidecar,
  emptyAnnotationSidecar,
  LINX_DIR,
  normalizeDocumentRelativePath,
  parseAnnotationSidecar,
  serializeAnnotationSidecar,
  validateAnnotationSidecar,
  type AnnotationRecord,
  type AnnotationSidecar,
  type AnnotationSidecarFailureReason,
} from "./annotationSchema.ts";

export const LINX_GITIGNORE_PATH = `${LINX_DIR}/.gitignore`;
export const LINX_GITIGNORE_CONTENTS =
  "# Linx runtime temp files. Annotations are intentionally not ignored.\n.linx-tmp-*\n";

/** The sidecar read ceiling; three bytes stay reserved for a UTF-8 BOM. */
const ANNOTATION_SIDECAR_MAX_BYTES = 1024 * 1024;
const ANNOTATION_SIDECAR_MAX_WRITE_BYTES = ANNOTATION_SIDECAR_MAX_BYTES - 3;

export interface AnnotationSidecarReadInput {
  readonly cwd: string;
  readonly relativePath: string;
  readonly allowMissing: true;
}

export interface AnnotationSidecarFile {
  readonly exists: boolean;
  readonly contents: string;
  readonly sha256: string | null;
}

export type AnnotationSidecarReadOutcome =
  | { readonly _tag: "Success"; readonly file: AnnotationSidecarFile }
  | { readonly _tag: "Failure"; readonly message: string };

export interface AnnotationSidecarWriteInput {
  readonly cwd: string;
  readonly relativePath: string;
  readonly contents: string;
  readonly expectedSha256: string | null;
}

export type AnnotationSidecarWriteOutcome =
  | { readonly _tag: "Success"; readonly sha256: string | null }
  | {
      readonly _tag: "Conflict";
      readonly expectedSha256: string | null;
      readonly actualSha256: string | null;
    }
  | { readonly _tag: "Failure"; readonly message: string };

export interface GitCheckIgnoreOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr?: string;
}

export type GitIgnoreStatus =
  | { readonly state: "ignored"; readonly matchedBy: string | null }
  | { readonly state: "not_ignored" }
  | { readonly state: "unknown"; readonly detail: string };

export interface AnnotationSidecarStoreDeps {
  readonly readFile: (input: AnnotationSidecarReadInput) => Promise<AnnotationSidecarReadOutcome>;
  readonly writeFile: (
    input: AnnotationSidecarWriteInput,
  ) => Promise<AnnotationSidecarWriteOutcome>;
  /**
   * A `git check-ignore`-shaped probe. The web client cannot run git, so hosts with a workspace
   * RPC or an Electron bridge inject it; without one the rail reports an unknown ignore state.
   */
  readonly probeGitIgnore?: (input: {
    readonly cwd: string;
    readonly relativePath: string;
  }) => Promise<GitCheckIgnoreOutput>;
  readonly now?: () => Date;
}

export interface AnnotationSidecarConflict {
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
  readonly localSidecar: AnnotationSidecar;
}

export type AnnotationSidecarSaveFailureReason =
  | AnnotationSidecarFailureReason
  | "read_failed"
  | "write_failed"
  | "missing_revision"
  | "baseline_unloaded"
  | "too_large";

export type AnnotationSidecarLoadResult =
  | {
      readonly ok: true;
      readonly status: "present" | "missing";
      readonly sidecar: AnnotationSidecar;
      readonly sha256: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: AnnotationSidecarSaveFailureReason;
      readonly message: string;
    };

export type AnnotationSidecarSaveResult =
  | { readonly ok: true; readonly sha256: string | null; readonly sidecar: AnnotationSidecar }
  | {
      readonly ok: false;
      readonly reason: "conflict";
      readonly conflict: AnnotationSidecarConflict;
    }
  | {
      readonly ok: false;
      readonly reason: Exclude<AnnotationSidecarSaveFailureReason, "conflict">;
      readonly message: string;
    };

export type AnnotationConflictResolution = "reload_disk" | "keep_local" | "save_copy";

export type AnnotationConflictResolutionResult =
  | {
      readonly ok: true;
      readonly action: "reload_disk";
      readonly status: "present" | "missing";
      readonly sidecar: AnnotationSidecar;
      readonly sha256: string | null;
    }
  | {
      readonly ok: true;
      readonly action: "keep_local";
      readonly sidecar: AnnotationSidecar;
      readonly sha256: string | null;
    }
  | {
      readonly ok: true;
      readonly action: "save_copy";
      readonly sidecar: AnnotationSidecar;
      readonly sha256: string | null;
      readonly copyPath: string;
    }
  | {
      readonly ok: false;
      readonly action: AnnotationConflictResolution;
      readonly reason: AnnotationSidecarSaveFailureReason | "no_conflict" | "conflict";
      readonly message: string;
      readonly conflict?: AnnotationSidecarConflict;
    };

export type LinxIgnoreFileStatus = "present" | "created" | "failed";

export interface LinxIgnoreFileResult {
  readonly status: LinxIgnoreFileStatus;
  readonly message?: string;
}

export interface AnnotationSidecarHandle {
  readonly cwd: string;
  readonly documentPath: string;
  readonly sidecarPath: string;
  load(): Promise<AnnotationSidecarLoadResult>;
  save(sidecar: AnnotationSidecar): Promise<AnnotationSidecarSaveResult>;
  saveAnnotations(
    annotations: ReadonlyArray<AnnotationRecord>,
  ): Promise<AnnotationSidecarSaveResult>;
  resolveConflict(
    resolution: AnnotationConflictResolution,
    options?: { readonly copyPath?: string },
  ): Promise<AnnotationConflictResolutionResult>;
  ensureLinxIgnoreFile(): Promise<LinxIgnoreFileResult>;
  checkAnnotationsIgnored(): Promise<GitIgnoreStatus>;
}

export interface AnnotationSidecarStore {
  open(input: { readonly cwd: string; readonly documentPath: string }): AnnotationSidecarHandle;
}

type Revision =
  | { readonly tag: "unloaded" }
  | { readonly tag: "known"; readonly sha256: string | null }
  | { readonly tag: "unsupported" };

const failure = (
  reason: Exclude<AnnotationSidecarSaveFailureReason, "conflict">,
  message: string,
): { readonly ok: false; readonly reason: typeof reason; readonly message: string } => ({
  ok: false,
  reason,
  message,
});

export function interpretGitCheckIgnore(output: GitCheckIgnoreOutput): GitIgnoreStatus {
  if (output.exitCode === 0) {
    const line = output.stdout
      .split("\n")
      .map((value) => value.trim())
      .find((value) => value.length > 0);
    return { state: "ignored", matchedBy: line?.split("\t")[0] ?? null };
  }
  if (output.exitCode === 1) return { state: "not_ignored" };
  return { state: "unknown", detail: `git_check_ignore_exit_${output.exitCode}` };
}

export function createAnnotationSidecarStore(
  deps: AnnotationSidecarStoreDeps,
): AnnotationSidecarStore {
  const now = deps.now ?? (() => new Date());

  return {
    open({ cwd, documentPath }) {
      const normalizedPath = normalizeDocumentRelativePath(documentPath);
      const sidecarPath = annotationSidecarPath(normalizedPath);
      let revision: Revision = { tag: "unloaded" };
      let lastConflict: AnnotationSidecarConflict | null = null;

      const load = async (): Promise<AnnotationSidecarLoadResult> => {
        const read = await deps.readFile({
          cwd,
          relativePath: sidecarPath,
          allowMissing: true,
        });
        if (read._tag === "Failure") return failure("read_failed", read.message);
        if (!read.file.exists) {
          revision = { tag: "known", sha256: null };
          return {
            ok: true,
            status: "missing",
            sha256: null,
            sidecar: emptyAnnotationSidecar(normalizedPath),
          };
        }
        const parsed = parseAnnotationSidecar(read.file.contents, normalizedPath);
        if (!parsed.ok) {
          revision = { tag: "unloaded" };
          return parsed;
        }
        revision =
          read.file.sha256 === null
            ? { tag: "unsupported" }
            : { tag: "known", sha256: read.file.sha256 };
        return {
          ok: true,
          status: "present",
          sha256: read.file.sha256,
          sidecar: parsed.sidecar,
        };
      };

      const save = async (sidecar: AnnotationSidecar): Promise<AnnotationSidecarSaveResult> => {
        let canonical: AnnotationSidecar;
        try {
          canonical = canonicalAnnotationSidecar(sidecar);
        } catch (error) {
          return failure(
            "invalid_path",
            error instanceof Error ? error.message : "The sidecar path is invalid.",
          );
        }
        if (canonical.documentPath !== normalizedPath) {
          return failure("document_path_mismatch", "The sidecar belongs to a different document.");
        }
        try {
          canonical = validateAnnotationSidecar(canonical);
        } catch {
          return failure("invalid_schema", "The sidecar does not match the annotation schema.");
        }

        if (revision.tag === "unloaded") {
          const loaded = await load();
          if (!loaded.ok) return failure(loaded.reason, loaded.message);
          // A sidecar that exists on disk already has a baseline this caller never read.
          // Adopting its digest to write the caller's list would erase those annotations;
          // the host loads the rail before enabling any write, so refuse instead.
          if (loaded.status === "present") {
            revision = { tag: "unloaded" };
            return failure(
              "baseline_unloaded",
              "The annotation sidecar was loaded from disk; reload it before saving.",
            );
          }
        }
        if (revision.tag !== "known") {
          return failure(
            "missing_revision",
            "The server did not return a digest for the sidecar, so it cannot be updated safely.",
          );
        }

        const serialized = serializeAnnotationSidecar(canonical);
        // A sidecar beyond the read ceiling could never be loaded back; refuse
        // the write instead of creating a file the next session cannot parse.
        if (new TextEncoder().encode(serialized).byteLength > ANNOTATION_SIDECAR_MAX_WRITE_BYTES) {
          return failure("too_large", "The annotation sidecar would exceed the 1 MiB read limit.");
        }
        const write = await deps.writeFile({
          cwd,
          relativePath: sidecarPath,
          contents: serialized,
          expectedSha256: revision.sha256,
        });
        if (write._tag === "Failure") return failure("write_failed", write.message);
        if (write._tag === "Conflict") {
          lastConflict = {
            expectedSha256: write.expectedSha256,
            actualSha256: write.actualSha256,
            localSidecar: canonical,
          };
          return { ok: false, reason: "conflict", conflict: lastConflict };
        }
        revision =
          write.sha256 === null ? { tag: "unsupported" } : { tag: "known", sha256: write.sha256 };
        lastConflict = null;
        return { ok: true, sha256: write.sha256, sidecar: canonical };
      };

      const ensureLinxIgnoreFile = async (): Promise<LinxIgnoreFileResult> => {
        const read = await deps.readFile({
          cwd,
          relativePath: LINX_GITIGNORE_PATH,
          allowMissing: true,
        });
        if (read._tag === "Failure") return { status: "failed", message: read.message };
        if (read.file.exists) return { status: "present" };

        const write = await deps.writeFile({
          cwd,
          relativePath: LINX_GITIGNORE_PATH,
          contents: LINX_GITIGNORE_CONTENTS,
          expectedSha256: null,
        });
        if (write._tag === "Success") return { status: "created" };
        // Another tab creating it first is the expected outcome; the file is present either way.
        if (write._tag === "Conflict") return { status: "present" };
        return { status: "failed", message: write.message };
      };

      const checkAnnotationsIgnored = async (): Promise<GitIgnoreStatus> => {
        if (deps.probeGitIgnore === undefined) {
          return { state: "unknown", detail: "probe_unavailable" };
        }
        try {
          return interpretGitCheckIgnore(
            await deps.probeGitIgnore({ cwd, relativePath: sidecarPath }),
          );
        } catch {
          return { state: "unknown", detail: "probe_failed" };
        }
      };

      const resolveConflict = async (
        resolution: AnnotationConflictResolution,
        options?: { readonly copyPath?: string },
      ): Promise<AnnotationConflictResolutionResult> => {
        const conflict = lastConflict;
        if (conflict === null) {
          return {
            ok: false,
            action: resolution,
            reason: "no_conflict",
            message: "There is no sidecar conflict to resolve.",
          };
        }

        if (resolution === "reload_disk") {
          const loaded = await load();
          if (!loaded.ok) {
            return {
              ok: false,
              action: resolution,
              reason: loaded.reason,
              message: loaded.message,
            };
          }
          lastConflict = null;
          return {
            ok: true,
            action: resolution,
            status: loaded.status,
            sidecar: loaded.sidecar,
            sha256: loaded.sha256,
          };
        }

        if (resolution === "keep_local") {
          revision = { tag: "known", sha256: conflict.actualSha256 };
          const saved = await save(conflict.localSidecar);
          if (!saved.ok) {
            return {
              ok: false,
              action: resolution,
              reason: saved.reason,
              message: saved.reason === "conflict" ? "The sidecar changed again." : saved.message,
              ...(saved.reason === "conflict" ? { conflict: saved.conflict } : {}),
            };
          }
          return {
            ok: true,
            action: resolution,
            sidecar: saved.sidecar,
            sha256: saved.sha256,
          };
        }

        const copyPath =
          options?.copyPath ?? `${sidecarPath.replace(/\.json$/, "")}.copy-${now().getTime()}.json`;
        const write = await deps.writeFile({
          cwd,
          relativePath: copyPath,
          contents: serializeAnnotationSidecar(conflict.localSidecar),
          expectedSha256: null,
        });
        if (write._tag === "Failure") {
          return {
            ok: false,
            action: resolution,
            reason: "write_failed",
            message: write.message,
          };
        }
        if (write._tag === "Conflict") {
          const copyConflict: AnnotationSidecarConflict = {
            expectedSha256: write.expectedSha256,
            actualSha256: write.actualSha256,
            localSidecar: conflict.localSidecar,
          };
          return {
            ok: false,
            action: resolution,
            reason: "conflict",
            message: "A sidecar copy already exists at that path.",
            conflict: copyConflict,
          };
        }
        return {
          ok: true,
          action: resolution,
          sidecar: conflict.localSidecar,
          sha256: write.sha256,
          copyPath,
        };
      };

      return {
        cwd,
        documentPath: normalizedPath,
        sidecarPath,
        load,
        save,
        saveAnnotations: (annotations) =>
          save({
            version: ANNOTATION_SIDECAR_VERSION,
            documentPath: normalizedPath,
            annotations,
          }),
        resolveConflict,
        ensureLinxIgnoreFile,
        checkAnnotationsIgnored,
      };
    },
  };
}
