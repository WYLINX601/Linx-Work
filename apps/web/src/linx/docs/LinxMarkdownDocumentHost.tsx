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
  type GitIgnoreStatus,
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
  AnnotationRail,
  type AnnotationRailItem,
  type AnnotationRailSelection,
  type AnnotationRailStatus,
} from "./annotations/AnnotationRail";
import {
  ANNOTATION_SIDECAR_VERSION,
  type AnnotationRecord,
  type AnnotationSidecar,
} from "./annotations/annotationSchema";
import { LinxMarkdownSurface } from "./markdown/LinxMarkdownSurface";
import type { MarkdownSelectionSnapshot } from "./markdown/MarkdownSelectionContext";
import type { LinxDocPreviewProps } from "./types";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useComposerDraftStore } from "~/composerDraftStore";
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
  const [ignoreStatus, setIgnoreStatus] = useState<GitIgnoreStatus | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selection, setSelection] = useState<MarkdownSelectionSnapshot | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const latestSidecarRef = useRef<AnnotationSidecar | null>(null);
  /** The newest in-memory sidecar, including edits queued behind an in-flight save. */
  const sidecarRef = useRef<AnnotationSidecar | null>(null);
  /** Writes stay closed until the baseline read settles; an empty list is not a baseline. */
  const baselineLoadedRef = useRef(false);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  const [annotationExtension] = useState(() =>
    AnnotationDecorationPlugin.configure({
      onSelect: (annotationId: string) => setSelectedId(annotationId),
    }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the sidecar from the workspace, which lives outside React.
  useEffect(() => {
    if (handle === null) return;
    let cancelled = false;
    void handle.load().then((loaded) => {
      if (cancelled) return;
      if (!loaded.ok) {
        setStatus(loadRailStatus(loaded.reason, loaded.message));
        return;
      }
      latestSidecarRef.current = loaded.sidecar;
      sidecarRef.current = loaded.sidecar;
      baselineLoadedRef.current = true;
      setSidecar(loaded.sidecar);
      setStatus({ kind: "ready" });
      void handle.checkAnnotationsIgnored().then((ignored) => {
        if (!cancelled) setIgnoreStatus(ignored);
      });
    });
    return () => {
      cancelled = true;
    };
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
  }, [editor, sidecar, contents, selectedId]);

  const items = sidecarItems(sidecar, contents);
  const railSelection: AnnotationRailSelection | null =
    selection === null
      ? null
      : {
          startOffset: selection.startOffset,
          endOffset: selection.endOffset,
          quote: selection.quote,
        };

  const persist = (next: AnnotationSidecar) => {
    if (handle === null || !baselineLoadedRef.current) return;
    sidecarRef.current = next;
    latestSidecarRef.current = next;
    setSidecar(next);
    saveQueueRef.current = saveQueueRef.current.then(async () => {
      const queued = latestSidecarRef.current;
      if (queued === null) return;
      latestSidecarRef.current = null;
      const result = await handle.save(queued);
      if (!result.ok) {
        if (result.reason === "conflict") {
          setStatus(railConflict(result.conflict));
        } else {
          setStatus({ kind: "error", message: result.message });
        }
        return;
      }
      if (latestSidecarRef.current === null) {
        sidecarRef.current = result.sidecar;
        setSidecar(result.sidecar);
      }
    });
  };

  const updateAnnotations = (annotations: ReadonlyArray<AnnotationRecord>) => {
    if (handle === null || !baselineLoadedRef.current) return;
    persist({
      version: ANNOTATION_SIDECAR_VERSION,
      documentPath: handle.documentPath,
      annotations: [...annotations],
    });
  };

  const currentAnnotations = () => sidecarRef.current?.annotations ?? [];

  const createAnnotation = ({
    body,
    selection: target,
  }: {
    readonly body: string;
    readonly selection: AnnotationRailSelection;
  }) => {
    let anchor;
    try {
      anchor = captureAnnotationAnchor(contents, target.startOffset, target.endOffset);
    } catch {
      return;
    }
    const now = new Date().toISOString();
    const annotation: AnnotationRecord = {
      id: randomUUID(),
      body,
      ...anchor,
      createdAt: now,
      updatedAt: now,
    };
    if (handle === null) return;
    void handle.ensureLinxIgnoreFile();
    updateAnnotations([...currentAnnotations(), annotation]);
  };

  const deleteAnnotation = (annotationId: string) => {
    updateAnnotations(currentAnnotations().filter((annotation) => annotation.id !== annotationId));
    if (selectedId === annotationId) setSelectedId(null);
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
          setStatus(railConflict(result.conflict));
        } else {
          setStatus((current) =>
            current.kind === "conflict" ? { ...current, errorMessage: result.message } : current,
          );
        }
        return;
      }
      if (result.action === "save_copy") {
        setStatus((current) =>
          current.kind === "conflict" ? { kind: "conflict", conflict: current.conflict } : current,
        );
        return;
      }
      latestSidecarRef.current = result.sidecar;
      sidecarRef.current = result.sidecar;
      setSidecar(result.sidecar);
      setStatus({ kind: "ready" });
    });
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
    setSelection(snapshot);
  };

  return (
    <LinxMarkdownSurface
      {...props}
      extraExtensions={[annotationExtension]}
      onEditorReady={handleEditorReady}
      onSelectionChange={handleSelectionChange}
      rightRailSlot={
        <AnnotationRail
          documentPath={relativePath}
          documentText={contents}
          items={items}
          selection={railSelection}
          selectedId={selectedId}
          status={status}
          ignoreStatus={ignoreStatus}
          onSelect={setSelectedId}
          onCreate={createAnnotation}
          onDelete={deleteAnnotation}
          onReanchor={reanchor}
          onDeliverReviewComment={deliverReviewComment}
          onResolveConflict={resolveSidecarConflict}
        />
      }
    />
  );
}
