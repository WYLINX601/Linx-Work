/* oxlint-disable t3code/no-untranslated-copy -- Sidecar diagnostics are technical strings; AnnotationRail owns the localized UI copy. */
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { ProjectWriteFileError, type EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import {
  createAnnotationSidecarStore,
  type AnnotationSidecarStore,
  type AnnotationSidecarStoreDeps,
} from "./annotations/AnnotationSidecarStore";
import { probeAnnotationIgnored } from "./annotations/annotationGitIgnore";
import {
  AnnotationDecorationPlugin,
  proseMirrorRangeForSourceOffsets,
  type AnnotationSpanSource,
} from "./annotations/AnnotationDecorationPlugin";
import {
  resolveAnnotationAnchor,
  captureAnnotationAnchor,
  reanchorAnnotation,
} from "./annotations/AnnotationAnchorResolver";
import {
  type AnnotationRailItem,
  type AnnotationRailSelection,
  type AnnotationRailStatus,
} from "./annotations/AnnotationRail";
import { AnnotationDrawer } from "./annotations/AnnotationDrawer";
import {
  ANNOTATION_SIDECAR_VERSION,
  type AnnotationRecord,
  type AnnotationSidecar,
} from "./annotations/annotationSchema";
import { LinxMarkdownSurface, type AnnotationSurfaceControl } from "./markdown/LinxMarkdownSurface";
import type { MarkdownSelectionSnapshot } from "./markdown/MarkdownSelectionContext";
import type { LinxDocPreviewProps } from "./types";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useComposerDraftStore } from "~/composerDraftStore";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { msg } from "gt-react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { randomUUID } from "~/lib/utils";
import type { ReviewCommentContext } from "~/reviewCommentContext";

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

function annotationSidecarDeps(environmentId: EnvironmentId): AnnotationSidecarStoreDeps {
  return {
    readFile: async ({ cwd, relativePath, allowMissing }) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({
          environmentId,
          input: { cwd, relativePath, allowMissing },
        }),
        { label: "linx.annotations.read", refresh: true },
      );
      if (result._tag !== "Success") {
        return { _tag: "Failure", message: "The annotation file could not be read." };
      }
      return {
        _tag: "Success",
        file: {
          exists: result.value.exists !== false,
          contents: result.value.exists === false ? "" : result.value.contents,
          sha256: result.value.sha256 ?? null,
        },
      };
    },
    writeFile: async ({ cwd, relativePath, contents, expectedSha256 }) => {
      const result = await runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
        environmentId,
        input: { cwd, relativePath, contents, expectedSha256 },
      });
      if (result._tag === "Success") {
        return { _tag: "Success", sha256: result.value.sha256 ?? null };
      }
      const cause = Cause.squash(result.cause);
      const failure = isProjectWriteFileError(cause) ? cause : null;
      if (failure?.failure === "revision_conflict") {
        return {
          _tag: "Conflict",
          expectedSha256: failure.expectedSha256 ?? null,
          actualSha256: failure.actualSha256 ?? null,
        };
      }
      return {
        _tag: "Failure",
        message: failure === null ? "The annotation file could not be saved." : failure.message,
      };
    },
    probeGitIgnore: async ({ cwd, relativePath }) => {
      const [listed, gitignore] = await Promise.all([
        executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.listIgnoredFiles({
            environmentId,
            input: { cwd, query: ".linx/annotations" },
          }),
          { label: "linx.annotations.ignoreProbe", refresh: true },
        ),
        executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.readFile({
            environmentId,
            input: { cwd, relativePath: ".gitignore", allowMissing: true },
          }),
          { label: "linx.annotations.ignoreProbe", refresh: true },
        ),
      ]);
      return probeAnnotationIgnored(relativePath, {
        listIgnoredFiles: async () =>
          listed._tag === "Success" ? listed.value.files.map((file) => file.path) : null,
        readFile: async () =>
          gitignore._tag === "Success"
            ? {
                exists: gitignore.value.exists !== false,
                contents: gitignore.value.exists === false ? "" : gitignore.value.contents,
              }
            : null,
      });
    },
  };
}

function sidecarItems(
  sidecar: AnnotationSidecar | null,
  documentText: string,
): ReadonlyArray<AnnotationRailItem> {
  return (sidecar?.annotations ?? []).map((annotation) => ({
    annotation,
    resolution: resolveAnnotationAnchor(annotation, documentText),
  }));
}

function anchoredSpanSources(
  sidecar: AnnotationSidecar | null,
  documentText: string,
  selectedId: string | null,
  doc: ProseMirrorNode,
): ReadonlyArray<AnnotationSpanSource> {
  return sidecarItems(sidecar, documentText).flatMap((item) => {
    if (item.resolution.state !== "anchored") return [];
    const range = proseMirrorRangeForSourceOffsets(
      doc,
      documentText,
      item.resolution.startOffset,
      item.annotation.exact,
    );
    const id = item.annotation.id;
    const selected = selectedId === id;
    // The resolver picked one occurrence in the Markdown source; carrying that position
    // into the editor stops a duplicate quote elsewhere from swallowing the decoration.
    return [
      range === null
        ? { id, exact: item.annotation.exact, selected }
        : { id, exact: item.annotation.exact, selected, from: range.from, to: range.to },
    ];
  });
}

function loadRailStatus(reason: string, message: string): AnnotationRailStatus {
  return reason === "invalid_json" || reason === "invalid_schema"
    ? { kind: "invalid", message }
    : { kind: "error", message };
}

function railConflict(conflict: {
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
}): Extract<AnnotationRailStatus, { kind: "conflict" }> {
  return {
    kind: "conflict",
    conflict: {
      expectedSha256: conflict.expectedSha256,
      actualSha256: conflict.actualSha256,
    },
  };
}

/**
 * Hosts the Markdown WYSIWYG surface and its annotation rail. The sidecar lives in
 * `.linx/annotations/<relativePath>.json`; every write carries the digest of the sidecar it
 * replaces, and a conflict pauses writes until the user reloads, keeps local, or saves a copy.
 */
export interface LinxMarkdownDocumentHostProps extends LinxDocPreviewProps {
  /** Observes the mounted editor for toolbars and tests; the surface remounts per file. */
  readonly onEditorReady?: (editor: Editor | null) => void;
}

export function LinxMarkdownDocumentHost(props: LinxMarkdownDocumentHostProps) {
  return (
    <LinxMarkdownDocumentHostContent
      key={`${props.environmentId}\u0000${props.cwd}\u0000${props.relativePath}`}
      {...props}
    />
  );
}

function LinxMarkdownDocumentHostContent(props: LinxMarkdownDocumentHostProps) {
  const {
    environmentId,
    cwd,
    relativePath,
    threadRef,
    contents,
    onEditorReady: notifyEditorReady,
  } = props;
  const [store] = useState<AnnotationSidecarStore>(() =>
    createAnnotationSidecarStore(annotationSidecarDeps(environmentId)),
  );
  const [opened] = useState<{
    readonly handle: ReturnType<typeof store.open> | null;
    readonly error: string | null;
  }>(() => {
    try {
      return { handle: store.open({ cwd, documentPath: relativePath }), error: null };
    } catch (error) {
      return {
        handle: null,
        error:
          error instanceof Error ? error.message : "Annotations are unavailable for this path.",
      };
    }
  });
  const handle = opened.handle;
  const [sidecar, setSidecar] = useState<AnnotationSidecar | null>(null);
  const [status, setStatus] = useState<AnnotationRailStatus>(() =>
    opened.error === null ? { kind: "loading" } : { kind: "error", message: opened.error },
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerPinned, setDrawerPinned] = useLocalStorage(
    "linx.docs.annotationDrawerPinned",
    true,
    Schema.Boolean,
  );
  const [composerFocusToken, setComposerFocusToken] = useState(0);
  const [pulseToken, setPulseToken] = useState(0);
  /** The live drawer textarea is mirrored here so a quick note can reuse the same anchor path. */
  const [railSelection, setRailSelection] = useState<AnnotationRailSelection | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const latestSidecarRef = useRef<AnnotationSidecar | null>(null);
  /** The newest in-memory sidecar, including edits queued behind an in-flight save. */
  const sidecarRef = useRef<AnnotationSidecar | null>(null);
  /** `updateAnnotations` reads this instead of the render closure, which a toast callback would freeze. */
  const statusRef = useRef<AnnotationRailStatus>(status);
  /** Writes stay closed until the baseline read settles; an empty list is not a baseline. */
  const baselineLoadedRef = useRef(false);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingUndoRef = useRef<{
    readonly record: AnnotationRecord;
    readonly originalIndex: number;
    readonly toastId: string;
  } | null>(null);

  const commitStatus = (next: AnnotationRailStatus) => {
    statusRef.current = next;
    setStatus(next);
  };

  const [annotationExtension] = useState(() =>
    AnnotationDecorationPlugin.configure({
      onSelect: (annotationId: string) => {
        setSelectedId(annotationId);
        // A click on the body's highlight is a request to inspect the note beside it.
        setDrawerOpen(true);
      },
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the sidecar from the workspace, which lives outside React.
  useEffect(() => {
    if (handle === null) return;
    let cancelled = false;
    void handle.load().then((loaded) => {
      if (cancelled) return;
      if (!loaded.ok) {
        commitStatus(loadRailStatus(loaded.reason, loaded.message));
        return;
      }
      latestSidecarRef.current = loaded.sidecar;
      sidecarRef.current = loaded.sidecar;
      baselineLoadedRef.current = true;
      setSidecar(loaded.sidecar);
      commitStatus({ kind: "ready" });
      // Probe once so an ignored sidecar still gets its .linx ignore file created on first write.
      void handle.checkAnnotationsIgnored();
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `commitStatus` writes one ref and one setter; re-running on it would duplicate the load.
  }, [handle]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors resolved annotations into the ProseMirror plugin, which lives outside React.
  useEffect(() => {
    const current = editorRef.current;
    if (current === null || current !== editor) return;
    current.storage.linxAnnotationDecoration.sources = anchoredSpanSources(
      sidecar,
      contents,
      selectedId,
      current.state.doc,
    );
    current.commands.refreshAnnotationDecorations();
  }, [editor, sidecar, contents, selectedId, editorRef]);

  const items = sidecarItems(sidecar, contents);

  /** The one answer both the mutation entry and the queued write consult. */
  const sidecarWritable = () =>
    handle !== null &&
    baselineLoadedRef.current &&
    statusRef.current.kind !== "conflict" &&
    statusRef.current.kind !== "error";

  const persist = (next: AnnotationSidecar) => {
    if (handle === null || !baselineLoadedRef.current) return;
    sidecarRef.current = next;
    latestSidecarRef.current = next;
    setSidecar(next);
    saveQueueRef.current = saveQueueRef.current.then(async () => {
      const queued = latestSidecarRef.current;
      if (queued === null) return;
      latestSidecarRef.current = null;
      // A save that reported a conflict while this one was queued must not be followed by
      // another write against the disk revision the user has not resolved yet.
      if (!sidecarWritable()) return;
      const result = await handle.save(queued);
      if (!result.ok) {
        if (result.reason === "conflict") {
          commitStatus(railConflict(result.conflict));
        } else {
          commitStatus({ kind: "error", message: result.message });
        }
        return;
      }
      if (latestSidecarRef.current === null) {
        sidecarRef.current = result.sidecar;
        setSidecar(result.sidecar);
      }
    });
  };

  /**
   * The single write gate. Every path — create, edit, delete, undo, re-anchor — passes
   * through here, so a conflict pauses all of them rather than only disabling buttons.
   */
  const updateAnnotations = (annotations: ReadonlyArray<AnnotationRecord>): boolean => {
    if (handle === null || !baselineLoadedRef.current) return false;
    if (!sidecarWritable()) return false;
    persist({
      version: ANNOTATION_SIDECAR_VERSION,
      documentPath: handle.documentPath,
      annotations: [...annotations],
    });
    return true;
  };

  const currentAnnotations = () => sidecarRef.current?.annotations ?? [];

  const createAnnotation = ({
    body,
    selection: target,
  }: {
    readonly body: string;
    readonly selection: AnnotationRailSelection;
  }): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    let anchor;
    try {
      anchor = captureAnnotationAnchor(contents, target.startOffset, target.endOffset);
    } catch {
      return { ok: false, reason: m(msg("This selection is too long to annotate.")) };
    }
    const now = new Date().toISOString();
    const annotation: AnnotationRecord = {
      id: randomUUID(),
      body,
      ...anchor,
      createdAt: now,
      updatedAt: now,
    };
    if (handle === null)
      return { ok: false, reason: m(msg("Annotations are unavailable for this file.")) };
    if (!sidecarWritable()) {
      return { ok: false, reason: m(msg("Resolve the annotation conflict before adding notes.")) };
    }
    void handle.ensureLinxIgnoreFile();
    return updateAnnotations([...currentAnnotations(), annotation])
      ? { ok: true }
      : { ok: false, reason: m(msg("Annotations are unavailable for this file.")) };
  };

  const updateAnnotation = (annotationId: string, nextBody: string) => {
    const trimmed = nextBody.trim();
    if (trimmed.length === 0) return;
    const existing = currentAnnotations().find((entry) => entry.id === annotationId);
    if (existing === undefined || existing.body === trimmed) return;
    const now = new Date().toISOString();
    updateAnnotations(
      currentAnnotations().map((entry) =>
        entry.id === annotationId ? { ...entry, body: trimmed, updatedAt: now } : entry,
      ),
    );
  };

  const deleteAnnotation = (annotationId: string) => {
    const annotations = currentAnnotations();
    const originalIndex = annotations.findIndex((entry) => entry.id === annotationId);
    if (originalIndex === -1) return;
    const record = annotations[originalIndex];
    if (record === undefined) return;
    if (statusRef.current.kind === "conflict" || statusRef.current.kind === "error") return;
    updateAnnotations(annotations.filter((entry) => entry.id !== annotationId));
    if (selectedId === annotationId) setSelectedId(null);
    if (pendingUndoRef.current !== null) {
      toastManager.close(pendingUndoRef.current.toastId);
      pendingUndoRef.current = null;
    }
    // The toast callback reads refs only: a render closure would hold the list as it was
    // before the delete and write that stale array back on undo.
    const toastId = toastManager.add({
      type: "info",
      title: m(msg("Annotation deleted")),
      timeout: 5000,
      actionProps: {
        children: m(msg("Undo")),
        onClick: () => {
          const pending = pendingUndoRef.current;
          pendingUndoRef.current = null;
          if (pending === null) return;
          toastManager.close(pending.toastId);
          if (
            statusRef.current.kind === "conflict" ||
            statusRef.current.kind === "error" ||
            sidecarRef.current === null
          ) {
            return;
          }
          const current = sidecarRef.current.annotations;
          // A reload can bring the deleted record back; restoring the snapshot again would
          // persist two rows with the same id.
          if (current.some((entry) => entry.id === pending.record.id)) return;
          const restored = [...current];
          restored.splice(Math.min(pending.originalIndex, current.length), 0, pending.record);
          updateAnnotations(restored);
          setSelectedId(pending.record.id);
        },
      },
    });
    pendingUndoRef.current = { record, originalIndex, toastId };
  };

  // The host remounts per file; an undo aimed at the old handle must not survive that.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes an imperative toast owned by this mount on unmount.
  useEffect(() => {
    return () => {
      const pending = pendingUndoRef.current;
      pendingUndoRef.current = null;
      if (pending !== null) toastManager.close(pending.toastId);
    };
  }, []);

  const createQuickAnnotation = (input: {
    readonly body: string;
    readonly selection: MarkdownSelectionSnapshot | AnnotationRailSelection;
  }): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    const result = createAnnotation({
      body: input.body,
      selection: {
        startOffset: input.selection.startOffset,
        endOffset: input.selection.endOffset,
        quote: input.selection.quote,
      },
    });
    // Only a saved note earns the capsule's pulse; a refused one keeps the draft on screen.
    if (result.ok) setPulseToken((token) => token + 1);
    return result;
  };

  const reanchor = (annotationId: string, target: AnnotationRailSelection) => {
    const annotation = currentAnnotations().find((entry) => entry.id === annotationId);
    if (annotation === undefined) return;
    try {
      const next = reanchorAnnotation(
        annotation,
        contents,
        target.startOffset,
        target.endOffset,
        new Date().toISOString(),
      );
      updateAnnotations(
        currentAnnotations().map((entry) => (entry.id === annotationId ? next : entry)),
      );
    } catch {
      return;
    }
  };

  const resolveSidecarConflict = (resolution: "reload_disk" | "keep_local" | "save_copy") => {
    if (handle === null) return;
    void handle.resolveConflict(resolution).then((result) => {
      if (!result.ok) {
        if (resolution === "keep_local" && result.conflict !== undefined) {
          commitStatus(railConflict(result.conflict));
        } else {
          commitStatus(
            statusRef.current.kind === "conflict"
              ? { ...statusRef.current, errorMessage: result.message }
              : statusRef.current,
          );
        }
        return;
      }
      if (result.action === "save_copy") {
        commitStatus(
          statusRef.current.kind === "conflict"
            ? { kind: "conflict", conflict: statusRef.current.conflict }
            : statusRef.current,
        );
        return;
      }
      latestSidecarRef.current = result.sidecar;
      sidecarRef.current = result.sidecar;
      setSidecar(result.sidecar);
      commitStatus({ kind: "ready" });
    });
  };

  /** A card click selects the note here; the canvas scrolls to it through the same control. */
  const handleAnnotationSelect = (annotationId: string) => {
    setSelectedId(annotationId);
  };

  const deliverReviewComment = (comment: ReviewCommentContext) => {
    useComposerDraftStore.getState().addReviewComment(threadRef, comment);
  };

  const handleEditorReady = (ready: Editor | null) => {
    editorRef.current = ready;
    setEditor(ready);
    notifyEditorReady?.(ready);
  };

  const handleSelectionChange = (snapshot: MarkdownSelectionSnapshot | null) => {
    setRailSelection(
      snapshot === null
        ? null
        : {
            startOffset: snapshot.startOffset,
            endOffset: snapshot.endOffset,
            quote: snapshot.quote,
          },
    );
  };

  const attentionCount =
    unresolvedCount(items) + (status.kind === "conflict" || status.kind === "error" ? 1 : 0);
  const ready = status.kind === "ready";
  // The drawer renders only when the document is writable; a reader sees no dead controls.
  const writable = props.canWriteFiles;
  const annotationControl: AnnotationSurfaceControl = {
    totalCount: items.length,
    attentionCount,
    drawerOpen,
    drawerPinned,
    canCreate: ready && railSelection !== null && writable,
    disabledReason:
      status.kind === "loading"
        ? m(msg("Annotations are still loading."))
        : status.kind === "conflict"
          ? m(msg("Resolve the annotation conflict before adding notes."))
          : status.kind === "invalid" || status.kind === "error"
            ? m(msg("Annotations are unavailable for this file."))
            : null,
    pulseToken,
    toggleDrawer: () => setDrawerOpen((open) => !open),
    closeDrawer: () => setDrawerOpen(false),
    togglePin: () => setDrawerPinned(!drawerPinned),
    focusNewComposer: () => {
      setDrawerOpen(true);
      setComposerFocusToken((token) => token + 1);
    },
    createQuickAnnotation,
    onSelectAnnotation: setSelectedId,
  };

  const drawer =
    drawerOpen && handle !== null && writable ? (
      <AnnotationDrawer
        documentPath={relativePath}
        documentText={contents}
        items={items}
        selection={railSelection}
        selectedId={selectedId}
        status={status}
        writable={writable}
        composerFocusToken={composerFocusToken}
        onSelect={handleAnnotationSelect}
        onCreate={createAnnotation}
        onUpdate={updateAnnotation}
        onDelete={deleteAnnotation}
        onReanchor={reanchor}
        onDeliverReviewComment={deliverReviewComment}
        onResolveConflict={resolveSidecarConflict}
        onClose={() => setDrawerOpen(false)}
        onDiscardSelection={() => setRailSelection(null)}
        canPin
        pinned={drawerPinned}
        onTogglePin={() => setDrawerPinned(!drawerPinned)}
      />
    ) : null;

  return (
    <LinxMarkdownSurface
      {...props}
      extraExtensions={[annotationExtension]}
      onEditorReady={handleEditorReady}
      onSelectionChange={handleSelectionChange}
      annotationControl={annotationControl}
      annotationDrawer={drawer ?? undefined}
    />
  );
}

function unresolvedCount(items: ReadonlyArray<AnnotationRailItem>): number {
  return items.filter((item) => item.resolution.state !== "anchored").length;
}
