import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import { msg } from "gt-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import {
  changeFileSaveSession,
  getConfirmedFileRevision,
  setBlockedFileDraft,
  syncExternalCleanRevision,
  useFileSaveSession,
} from "~/components/files/fileSaveSessions";
import { setProjectFileQueryData } from "~/components/files/projectFilesQueryState";
import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";

import type { LinxDocPreviewProps } from "../types";
import { useCanvasExternalOpen } from "./canvasExternalOpen";
import {
  createSceneChangeGuard,
  excalidrawWithinWriteLimit,
  exportExcalidrawPngBlob,
  externalFilesReplaced,
  parseExcalidrawFile,
  readSceneFromApi,
  serializeExcalidrawScene,
  type ExcalidrawParseFailureReason,
} from "./excalidrawAdapter";
import { installExcalidrawAssetPath } from "./excalidrawAssets";
import {
  deliverExcalidrawSnapshot,
  readCanvasDocumentRevision,
  type CanvasSnapshotFailure,
} from "./excalidrawSnapshot";

const LazyExcalidraw = lazy(async () => {
  // The asset path must exist before the editor module starts resolving fonts and locales.
  installExcalidrawAssetPath(window, import.meta.env.BASE_URL);
  const [editor] = await Promise.all([
    import("@excalidraw/excalidraw"),
    import("@excalidraw/excalidraw/index.css"),
  ]);
  return { default: editor.Excalidraw };
});

const RAW_PREVIEW_LIMIT = 200_000;

/** Used once the editor is mounted; Excalidraw reads `initialData` only at mount. */
const MOUNTED_SCENE_INITIAL_DATA = {
  elements: [] as readonly ExcalidrawElement[],
  appState: { viewBackgroundColor: "#ffffff", gridSize: 20 },
  files: {} as BinaryFiles,
  scrollToContent: false,
};

export interface LinxExcalidrawSurfaceProps extends LinxDocPreviewProps {
  /** Hosts that need the editor instance (tests, future toolbars) can observe it here. */
  readonly onApiReady?: (api: ExcalidrawImperativeAPI) => void;
  /**
   * The digest read together with `contents` by a host that adopted a disk
   * revision. It is authoritative for those bytes while a refresh could still
   * leave the regular query cache naming another revision.
   */
  readonly documentSha256?: string | null;
}

type SnapshotStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "sending" }
  | { readonly kind: "sent" }
  | {
      readonly kind: "failed";
      readonly reason:
        | CanvasSnapshotFailure
        | "missing_revision"
        | "export_failed"
        | "unsaved_changes";
    };

function snapshotFailureMessage(reason: Extract<SnapshotStatus, { kind: "failed" }>["reason"]) {
  switch (reason) {
    case "missing_revision":
      return m(
        msg("Save this canvas once before sending a snapshot so the image records its revision."),
      );
    case "unsaved_changes":
      return m(
        msg(
          "Wait for the canvas to finish saving before sending a snapshot, so the image matches the revision it records.",
        ),
      );
    case "too_large":
      return m(msg("The exported PNG is larger than the 10 MiB attachment limit."));
    case "upload_failed":
      return m(msg("The snapshot could not be uploaded. Check the connection and try again."));
    case "draft_unavailable":
      return m(msg("The snapshot could not be added to the composer."));
    case "export_failed":
      return m(msg("The canvas could not be exported as a PNG."));
  }
}

function errorCardCopy(reason: ExcalidrawParseFailureReason): {
  readonly title: string;
  readonly description: string;
} {
  switch (reason) {
    case "too_large":
      return {
        title: m(msg("This canvas is too large to open")),
        description: m(
          msg(
            "Linx opens Excalidraw files up to 10 MiB. Open this file in an external app; the file on disk is untouched.",
          ),
        ),
      };
    case "invalid_json":
      return {
        title: m(msg("This canvas is not valid JSON")),
        description: m(
          msg(
            "The file could not be parsed, so Linx did not mount an editor and will not overwrite it. Inspect the raw contents or open the file in an external app.",
          ),
        ),
      };
    case "unsupported_document":
      return {
        title: m(msg("This is not an Excalidraw document")),
        description: m(
          msg(
            "The file does not have the Excalidraw scene shape. Inspect the raw contents or open it in an external app.",
          ),
        ),
      };
    case "corrupt":
      return {
        title: m(msg("This canvas is damaged")),
        description: m(
          msg(
            "The file lists embedded images or attachments without the fields Excalidraw needs, so Linx did not mount an editor and will not overwrite it. Inspect the raw contents or open the file in an external app.",
          ),
        ),
      };
    case "truncated":
      return {
        title: m(msg("This canvas could not be read in full")),
        description: m(
          msg(
            "Linx opens Excalidraw files up to 10 MiB. This read stopped at the limit, so the editor stays closed and the file on disk is untouched.",
          ),
        ),
      };
  }
}

function CanvasErrorCard({
  reason,
  contents,
  environmentId,
  cwd,
  relativePath,
}: {
  readonly reason: ExcalidrawParseFailureReason;
  readonly contents: string;
  readonly environmentId: LinxDocPreviewProps["environmentId"];
  readonly cwd: string;
  readonly relativePath: string;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const externalOpen = useCanvasExternalOpen(environmentId, cwd, relativePath);
  const copy = errorCardCopy(reason);
  const canShowRaw = reason !== "too_large";

  return (
    <div
      role="alert"
      data-linx-canvas-error={reason}
      className="scrollbar-gutter-both flex h-full flex-col items-center justify-center gap-3 overflow-auto p-8 text-center"
    >
      <h2 className="text-sm font-medium text-foreground">{copy.title}</h2>
      <p className="max-w-md text-sm text-muted-foreground">{copy.description}</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {canShowRaw ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={showRaw}
            onClick={() => setShowRaw((visible) => !visible)}
          >
            {showRaw ? m(msg("Hide raw JSON")) : m(msg("View raw JSON"))}
          </Button>
        ) : null}
        {externalOpen.canOpen ? (
          <Button type="button" size="sm" variant="outline" onClick={externalOpen.open}>
            {m(msg("Open in external app"))}
          </Button>
        ) : null}
      </div>
      {canShowRaw && showRaw ? (
        <pre
          data-linx-canvas-raw
          className="max-h-80 w-full max-w-2xl overflow-auto rounded-md border border-border bg-muted/40 p-3 text-left text-xs whitespace-pre-wrap"
        >
          {contents.length > RAW_PREVIEW_LIMIT
            ? `${contents.slice(0, RAW_PREVIEW_LIMIT)}\n…`
            : contents}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * Lazy host for the official Excalidraw editor. Coordinates the semantic change guard, the
 * required-revision save session and PNG snapshots; the editor bundle loads only after a valid
 * `.excalidraw` file is opened.
 */
export function LinxExcalidrawSurface({
  environmentId,
  cwd,
  relativePath,
  threadRef,
  contents,
  truncated,
  canWriteFiles,
  onPendingChange,
  onApiReady,
  documentSha256,
}: LinxExcalidrawSurfaceProps) {
  const [guard] = useState(createSceneChangeGuard);
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  // Excalidraw 0.18's `addFiles` ignores an existing fileId, so changed image bytes
  // only reach the editor through a remount with fresh `initialData.files`.
  const [canvasMountKey, setCanvasMountKey] = useState(0);
  const [snapshotStatus, setSnapshotStatus] = useState<SnapshotStatus>({ kind: "idle" });
  const [pendingChanges, setPendingChanges] = useState(false);
  const [writeBlocked, setWriteBlocked] = useState(false);
  const writeBlockedRef = useRef(false);
  const parsed: ReturnType<typeof parseExcalidrawFile> =
    truncated === true ? { ok: false, reason: "truncated" } : parseExcalidrawFile(contents);

  const handleApiReady = useStableCallback((ready: ExcalidrawImperativeAPI) => {
    setApi(ready);
    onApiReady?.(ready);
  });

  const pendingRef = useRef(false);
  const handlePendingChange = useStableCallback((changedPath: string, pending: boolean) => {
    pendingRef.current = pending;
    setPendingChanges(pending);
    onPendingChange(changedPath, pending);
  });

  useFileSaveSession({ environmentId, cwd, relativePath }, handlePendingChange, {
    revisionPolicy: "required",
    debounceMs: 1500,
  });

  const hasServerRevision = readCanvasDocumentRevision(environmentId, cwd, relativePath) !== null;
  const effectiveCanWrite = canWriteFiles && hasServerRevision;

  const handleChange = (
    elements: readonly ExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ) => {
    if (!effectiveCanWrite) return;
    const decision = guard.evaluate({ elements, files, appState });
    if (!decision.changed) return;
    const serialized = serializeExcalidrawScene({ elements, files, appState });
    // A file past the read ceiling could never be opened again; keep the edit in the
    // editor only, and say so instead of writing an unreadable canvas.
    if (!excalidrawWithinWriteLimit(serialized)) {
      writeBlockedRef.current = true;
      setWriteBlocked(true);
      // The oversized draft lives only in the editor; tab close and page unload
      // must still see it until a later edit fits the write ceiling. It is
      // discarded when this surface unmounts, so the exit prompt says so.
      setBlockedFileDraft({ environmentId, cwd, relativePath }, serialized, {
        discardOnExit: true,
      });
      return;
    }
    writeBlockedRef.current = false;
    setWriteBlocked(false);
    setBlockedFileDraft({ environmentId, cwd, relativePath }, null);
    // The optimistic cache is what the confirm step compares against; without it a
    // successful write looks like another editor's newer draft and pending never clears.
    setProjectFileQueryData(environmentId, cwd, relativePath, serialized);
    changeFileSaveSession({ environmentId, cwd, relativePath }, serialized);
  };

  // The host hands over the server revision after an external clean update. Never replace the
  // scene while a local draft is unsaved: the save session owns conflict resolution.
  const lastContentsRef = useRef(contents);
  const baseShaRef = useRef(readCanvasDocumentRevision(environmentId, cwd, relativePath));
  // Read during render so a revision-only change (for example an external tool
  // adding a UTF-8 BOM) reruns the effect even when the decoded contents match.
  const documentRevision = readCanvasDocumentRevision(environmentId, cwd, relativePath);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes an external clean disk revision into the mounted Excalidraw instance, which owns its scene outside React.
  useEffect(() => {
    const queryRevision = readCanvasDocumentRevision(environmentId, cwd, relativePath);
    const contentsChanged = contents !== lastContentsRef.current;
    // An adopting host passes the digest read with these exact bytes. It wins over
    // the query cache, which a concurrent refresh may already have moved to a newer
    // revision; pairing those bytes with the newer digest would corrupt the session.
    const revision =
      contentsChanged && documentSha256 !== undefined && documentSha256 !== null
        ? documentSha256
        : queryRevision;
    const revisionChanged = revision !== null && revision !== baseShaRef.current;
    if (!contentsChanged && !revisionChanged) return;
    if (pendingRef.current || writeBlockedRef.current) {
      // A save in flight or an oversized local draft owns the scene; an external
      // read must not replace changes that are still only in this editor.
      lastContentsRef.current = contents;
      return;
    }
    if (contentsChanged) {
      lastContentsRef.current = contents;
      const external = parseExcalidrawFile(contents);
      if (!external.ok) return;
      if (api !== null) {
        guard.reset();
        if (externalFilesReplaced(api.getFiles(), external.scene.files)) {
          // The scene still references the same fileId with new bytes; remounting is
          // the only way to make `initialData.files` replace the cached binary.
          // oxlint-disable-next-line react/set-state-in-effect -- Excalidraw owns the file cache outside React and addFiles cannot replace an existing fileId.
          setCanvasMountKey((key) => key + 1);
        } else {
          const externalFiles = Object.values(external.scene.files);
          if (externalFiles.length > 0) {
            api.addFiles(externalFiles as unknown as BinaryFileData[]);
          }
          api.updateScene({
            elements: external.scene.elements as readonly ExcalidrawElement[],
            appState: {
              viewBackgroundColor: external.scene.appState.viewBackgroundColor ?? "#ffffff",
              gridSize: external.scene.appState.gridSize ?? 20,
            },
            // The disk revision replaces the scene; it must not enter the local undo stack.
            captureUpdate: "NEVER",
          });
        }
      }
      if (writeBlockedRef.current) {
        writeBlockedRef.current = false;
        setWriteBlocked(false);
        setBlockedFileDraft({ environmentId, cwd, relativePath }, null);
      }
    }
    // A revision-only change never touches the scene, but the save session must adopt
    // the new digest or the next write would report a conflict it created itself.
    if (revision !== null && revision !== baseShaRef.current) {
      baseShaRef.current = revision;
      syncExternalCleanRevision(
        { environmentId, cwd, relativePath },
        { contents, sha256: revision },
      );
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- documentRevision is read during render only so a digest-only external change reruns this sync effect.
  }, [contents, documentRevision, documentSha256, api, guard, environmentId, cwd, relativePath]);

  // A blocked oversized draft must stop guarding once the surface is gone.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the external blocked-draft registry entry when this surface unmounts.
  useEffect(
    () => () => setBlockedFileDraft({ environmentId, cwd, relativePath }, null),
    [environmentId, cwd, relativePath],
  );

  const confirmedRevision = () =>
    getConfirmedFileRevision({ environmentId, cwd, relativePath })?.sha256 ??
    readCanvasDocumentRevision(environmentId, cwd, relativePath);

  const handleSnapshot = async () => {
    if (api === null || snapshotStatus.kind === "sending") return;
    if (pendingRef.current || writeBlockedRef.current) {
      setSnapshotStatus({ kind: "failed", reason: "unsaved_changes" });
      return;
    }
    // Pin the revision before the async export: the PNG must describe one confirmed scene,
    // and a save that lands mid-export must not relabel the image with a newer digest.
    const revisionBefore = confirmedRevision();
    if (revisionBefore === null) {
      setSnapshotStatus({ kind: "failed", reason: "missing_revision" });
      return;
    }
    setSnapshotStatus({ kind: "sending" });
    try {
      const png = await exportExcalidrawPngBlob(readSceneFromApi(api));
      if (pendingRef.current || writeBlockedRef.current || confirmedRevision() !== revisionBefore) {
        setSnapshotStatus({ kind: "failed", reason: "unsaved_changes" });
        return;
      }
      const result = await deliverExcalidrawSnapshot({
        environmentId,
        threadRef,
        relativePath,
        documentRevision: revisionBefore,
        png,
      });
      setSnapshotStatus(result.ok ? { kind: "sent" } : { kind: "failed", reason: result.reason });
    } catch {
      setSnapshotStatus({ kind: "failed", reason: "export_failed" });
    }
  };

  // A mounted editor that holds unsaved changes keeps its scene even when the
  // external read arrives corrupt or truncated: replacing it with an error card
  // would discard the only copy of the draft. A mounted Excalidraw ignores
  // initialData changes, so the placeholder below cannot replace its scene.
  if (!parsed.ok && (api === null || !(pendingChanges || writeBlocked))) {
    return (
      <CanvasErrorCard
        reason={parsed.reason}
        contents={contents}
        environmentId={environmentId}
        cwd={cwd}
        relativePath={relativePath}
      />
    );
  }

  const initialData = parsed.ok
    ? {
        elements: parsed.scene.elements as readonly ExcalidrawElement[],
        appState: {
          viewBackgroundColor: parsed.scene.appState.viewBackgroundColor ?? "#ffffff",
          gridSize: parsed.scene.appState.gridSize ?? 20,
        },
        files: parsed.scene.files as unknown as BinaryFiles,
        scrollToContent: false,
      }
    : MOUNTED_SCENE_INITIAL_DATA;

  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex min-h-9 flex-wrap items-center justify-end gap-2 border-b border-border px-3 py-1.5">
        {snapshotStatus.kind === "sent" ? (
          <span
            role="status"
            data-linx-snapshot-status="sent"
            className="text-xs text-muted-foreground"
          >
            {m(msg("Snapshot added to the composer"))}
          </span>
        ) : null}
        {snapshotStatus.kind === "failed" ? (
          <span
            role="status"
            data-linx-snapshot-status={snapshotStatus.reason}
            className="max-w-64 text-xs text-destructive"
          >
            {snapshotFailureMessage(snapshotStatus.reason)}
          </span>
        ) : null}
        {writeBlocked ? (
          <span
            role="status"
            data-linx-canvas-write-error
            className="max-w-64 text-xs text-destructive"
          >
            {m(
              msg(
                "This canvas is larger than the 10 MiB save limit, so changes are not being written to disk.",
              ),
            )}
          </span>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={
            api === null || snapshotStatus.kind === "sending" || pendingChanges || writeBlocked
          }
          onClick={() => void handleSnapshot()}
        >
          {snapshotStatus.kind === "sending"
            ? m(msg("Sending snapshot…"))
            : m(msg("Send PNG snapshot to composer"))}
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              {m(msg("Opening canvas…"))}
            </div>
          }
        >
          <LazyExcalidraw
            key={canvasMountKey}
            initialData={initialData}
            viewModeEnabled={!effectiveCanWrite}
            excalidrawAPI={handleApiReady}
            onChange={handleChange}
          />
        </Suspense>
      </div>
    </div>
  );
}
