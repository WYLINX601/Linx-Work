// oxlint-disable shadcn/no-unknown-classes -- document typography classes are defined in ../styles/doc-typography.css.
import { AuthOrchestrationOperateScope, type Sha256Hex } from "@t3tools/contracts";
import type { Editor, Extension } from "@tiptap/core";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EditorContent, useEditor } from "@tiptap/react";
import { msg } from "gt-react";
import { AlertTriangle, Wifi, WifiOff } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import {
  changeFileSaveSession,
  flush as flushFileSaveSession,
  getConfirmedFileRevision,
  resolveConflict as resolveFileSaveConflict,
  setBlockedFileDraft,
  syncExternalCleanRevision,
  useFileSaveConflict,
  useFileSaveSession,
} from "~/components/files/fileSaveSessions";
import {
  getProjectFileConflictReadAtom,
  getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData,
  submitConfirmedProjectFileQueryData,
  useProjectEntriesQuery,
} from "~/components/files/projectFilesQueryState";
import { Button } from "~/components/ui/button";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { documentSelectionContextRecord } from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";

import {
  importWorkspaceImage,
  type WorkspaceImageImportFailure,
} from "../assets/importWorkspaceImage";
import "../styles/doc-typography.css";
import type { LinxDocPreviewProps } from "../types";
import { docSurfaceStyle, useDocTypographyPreferences } from "./DocTypography";
import { FileRevisionConflictDialog } from "./FileRevisionConflictDialog";
import { buildMarkdownEditorContent, serializeMarkdownEditorContent } from "./MarkdownCodec";
import { outlineOf, parseMarkdownDocument, type MarkdownDocument } from "./MarkdownDocument";
import { createMarkdownEditorExtensions } from "./MarkdownEditorExtensions";
import { MarkdownFloatingChrome } from "./MarkdownFloatingChrome";
import { SelectionBubbleMenu } from "./SelectionBubbleMenu";
import type { MarkdownSurfaceMode } from "./MarkdownEditorToolbar";
import {
  ReadonlyMarkdownBlockError,
  type MarkdownEditorSerialization,
} from "./MarkdownPatchSerializer";
import {
  evaluateProtectedRanges,
  repairProtectedRanges,
  type MarkdownProtectedViolation,
} from "./MarkdownProtectedRangeGuard";
import { resetMarkdownEditorContent } from "./MarkdownReadonlyBlockGuard";
import { markdownSourceRangeForEditorSelection } from "./MarkdownSelectionMapping";
import {
  markdownSelectionSnapshot,
  type MarkdownSelectionSnapshot,
} from "./MarkdownSelectionContext";
import { normalizeRawSourceLineEndings } from "./MarkdownSourceMap";
import { markdownWritability, type MarkdownReadOnlyReason } from "./MarkdownSyntaxPolicy";

/** One read of the file on disk, used to review a conflict before resolving it. */
export interface MarkdownDiskRevision {
  readonly contents: string;
  readonly sha256: string | null;
  readonly exists?: boolean;
  readonly truncated?: boolean;
}

export interface LinxMarkdownSurfaceProps extends LinxDocPreviewProps {
  /** Server digest from the host; falls back to the server-confirmed read query. */
  readonly documentSha256?: string | null;
  /** Stage 3 appends `AnnotationDecorationPlugin` here. Read once at mount. */
  readonly extraExtensions?: ReadonlyArray<Extension>;
  /** The host's annotation drawer, already wired to its own sidecar. */
  readonly annotationDrawer?: ReactNode;
  /** Counters and verbs the canvas chrome calls; the host owns every value. */
  readonly annotationControl?: AnnotationSurfaceControl;
  readonly onEditorReady?: (editor: Editor | null) => void;
  readonly onSelectionChange?: (selection: MarkdownSelectionSnapshot | null) => void;
  /** Wiki links open workspace paths; heading fragments are passed separately. */
  readonly onOpenDocumentLink?: (target: {
    readonly relativePath: string;
    readonly heading: string | null;
  }) => void;
  /** Tests read the disk version through this hook; production reads the file query. */
  readonly readDiskRevision?: (target: {
    readonly environmentId: LinxDocPreviewProps["environmentId"];
    readonly cwd: string;
    readonly relativePath: string;
  }) => Promise<MarkdownDiskRevision | null>;
}

/** The annotation surface's whole contract with the canvas; no sidecar access crosses it. */
export interface AnnotationSurfaceControl {
  readonly totalCount: number;
  /** Unresolved anchors plus a sidecar conflict; a positive value lights the capsule dot. */
  readonly attentionCount: number;
  readonly drawerOpen: boolean;
  readonly drawerPinned: boolean;
  readonly canCreate: boolean;
  readonly disabledReason: string | null;
  /** Increments after a quick note saves, so the capsule can acknowledge it. */
  readonly pulseToken: number;
  readonly toggleDrawer: () => void;
  readonly closeDrawer: () => void;
  readonly togglePin: () => void;
  readonly focusNewComposer: () => void;
  readonly createQuickAnnotation: (input: {
    readonly body: string;
    readonly selection: MarkdownSelectionSnapshot;
  }) => void;
  /** A card click: the host marks the note selected and the canvas scrolls to it. */
  readonly onSelectAnnotation?: (annotationId: string) => void;
}

interface GuardWarning {
  readonly violations: ReadonlyArray<MarkdownProtectedViolation>;
  readonly unresolved: boolean;
}

interface CachedSelectionDocument {
  readonly text: string;
  readonly document: MarkdownDocument;
}

type ConflictDiskState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly disk: MarkdownDiskRevision }
  | { readonly kind: "failed" };

/**
 * The Markdown document surface: WYSIWYG by default, a raw-source escape hatch,
 * block-level patches, protected-block guarding, and the revision conflict
 * dialog. Mounted by `LinxDocPreviewDispatch` in Stage 3.
 */
export function LinxMarkdownSurface(props: LinxMarkdownSurfaceProps) {
  // A different file is a different document: reset editor state and undo history.
  return (
    <LinxMarkdownSurfaceContent
      key={`${props.environmentId}\u0000${props.cwd}\u0000${props.relativePath}`}
      {...props}
    />
  );
}

function LinxMarkdownSurfaceContent(props: LinxMarkdownSurfaceProps) {
  const {
    environmentId,
    cwd,
    relativePath,
    threadRef,
    contents,
    workspaceMutationId,
    canWriteFiles,
    onPendingChange,
    documentSha256,
    renderMarkdown,
    revealLine,
    revealRequestId,
    extraExtensions,
    annotationDrawer,
    annotationControl,
    onEditorReady,
    onSelectionChange,
    onOpenDocumentLink,
    hostActions,
    readDiskRevision,
  } = props;

  const [typography, setTypography] = useDocTypographyPreferences();
  // The protected-block baseline is the last server-confirmed read, never the optimistic
  // draft a reopened tab may carry: a block damaged before the close must stay blocked.
  const serverRevision = readServerRevision(environmentId, cwd, relativePath);
  const serverConfirmedContents = serverRevision.exists ? serverRevision.contents : null;
  const [initialGuardBase] = useState(() =>
    parseMarkdownDocument(serverConfirmedContents ?? contents),
  );
  const [initialGuardResult] = useState(() =>
    evaluateProtectedRanges(initialGuardBase.source, contents),
  );
  const initiallyBlocked = !initialGuardResult.ok;
  const [mode, setMode] = useState<MarkdownSurfaceMode>(() =>
    renderMarkdown === false || initiallyBlocked ? "source" : "wysiwyg",
  );
  const [baseDocument, setBaseDocument] = useState<MarkdownDocument>(() =>
    parseMarkdownDocument(contents),
  );
  const [markdownText, setMarkdownText] = useState(contents);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [partialPending, setPartialPending] = useState(false);
  const [guardBaseDocument, setGuardBaseDocument] = useState(initialGuardBase);
  const [guardWarning, setGuardWarning] = useState<GuardWarning | null>(() =>
    initiallyBlocked ? { violations: initialGuardResult.violations, unresolved: false } : null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [selection, setSelection] = useState<MarkdownSelectionSnapshot | null>(null);
  const [surfaceWidth, setSurfaceWidth] = useState(0);
  const [hasFrontmatterNode, setHasFrontmatterNode] = useState(false);
  const [selectionDragging, setSelectionDragging] = useState(false);
  const surfaceAnchorRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [conflictDiskState, setConflictDiskState] = useState<{
    readonly forConflict: NonNullable<ReturnType<typeof useFileSaveConflict>>;
    readonly status: ConflictDiskState;
  } | null>(null);

  const sha256 = documentSha256 !== undefined ? documentSha256 : serverRevision.sha256;
  const byteLength = new TextEncoder().encode(contents).byteLength;
  const writability = markdownWritability({
    canWriteFiles,
    byteLength,
    sha256,
    truncated: false,
  });
  const writable = writability.writable;
  // A document that opened read-only shows the read-only notice; a mounted
  // writer that loses its write scope shows the connection banner instead.
  const [everWritable] = useState(writable);
  const connectionReadOnly = !canWriteFiles && everWritable;
  const canImportImages =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && writable;

  // The buffer follows the box the document is drawn in, never the reading column: `.linx-md-page`
  // is capped at `--doc-max-width`, so measuring it would leave a wide panel on the narrow layout.
  // The anchor is that box and also the drawer's dock container, so one width serves both rules.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observeResize reports layout from outside React.
  useLayoutEffect(() => {
    const anchor = surfaceAnchorRef.current;
    if (anchor === null) return;
    const sync = () => setSurfaceWidth(anchor.clientWidth);
    sync();
    return observeResize(anchor, sync);
  }, []);
  const needsTopBuffer = (surfaceWidth > 0 && surfaceWidth < 780) || typography.maxWidth === "full";
  // Sending the selection to the composer only needs a confirmed revision, not write access:
  // a reader may still ask the agent about a passage. Formatting does need write access.
  const canAddSelectionToComposer = selection !== null && sha256 !== null;
  const breadcrumbTrail = hostActions?.breadcrumbTrail ?? null;
  const documentHeader = splitDocumentHeader(breadcrumbTrail ?? relativePath);
  const showsDocumentHeader = mode === "wysiwyg" && documentHeader !== null;
  // Only WYSIWYG has a ProseMirror selection worth acting on, and only a real user gesture
  // should summon the bubble.
  // A press inside the canvas's own chrome must not count as "selecting text": hiding the
  // bubble on the button's mousedown would unmount it before its click ever fired.
  const handleSurfaceMouseDown = useStableCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(
        '[data-testid="linx-markdown-floating-chrome"], [data-testid="linx-selection-bubble"], [data-testid="linx-selection-quick-annotation"]',
      ) !== null
    ) {
      return;
    }
    setSelectionDragging(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the window mouseup that ends a drag-select.
  useEffect(() => {
    if (!selectionDragging) return;
    const done = () => setSelectionDragging(false);
    window.addEventListener("mouseup", done);
    return () => window.removeEventListener("mouseup", done);
  }, [selectionDragging]);

  const target = { environmentId, cwd, relativePath };
  const editorContent = buildMarkdownEditorContent(baseDocument);

  const markdownTextRef = useRef(markdownText);
  const selectionDocRef = useRef<CachedSelectionDocument | null>(null);
  const serializationRef = useRef<MarkdownEditorSerialization | null>(null);
  const pendingRef = useRef(false);
  const baseShaRef = useRef<string | null>(sha256);
  // A reopened tab may have no server-confirmed read yet; until one arrives the guard
  // baseline is only the draft a previous session left behind.
  const guardBaseConfirmedRef = useRef(serverRevision.exists);
  const lastCleanRef = useRef({ contents, sha256 });
  const editorRef = useRef<Editor | null>(null);
  const sourceRef = useRef<HTMLTextAreaElement | null>(null);
  const frontmatterFlushHandlersRef = useRef<Set<() => boolean>>(new Set());

  const entries = useProjectEntriesQuery(environmentId, cwd, undefined, workspaceMutationId);
  const wikiTargets = (entries.data?.entries ?? [])
    .filter((entry) => entry.kind === "file" && /\.mdx?$/iu.test(entry.path))
    .map((entry) => entry.path);

  const handleWikiLinkOpen = useStableCallback((linkTarget: string) => {
    const [path, heading] = linkTarget.split("#", 2);
    onOpenDocumentLink?.({ relativePath: path ?? linkTarget, heading: heading ?? null });
  });
  const handleFrontmatterUrlOpen = useStableCallback((url: string) => {
    void readLocalApi()
      ?.shell.openExternal(url)
      .catch(() => undefined);
  });
  const handleFrontmatterRelativePathOpen = useStableCallback((linkTarget: string) => {
    const [path, heading] = linkTarget.split("#", 2);
    onOpenDocumentLink?.({ relativePath: path ?? linkTarget, heading: heading ?? null });
  });
  const getFrontmatterDocKey = useStableCallback(
    () => `${environmentId}\u0000${cwd}\u0000${relativePath}`,
  );
  const registerFrontmatterFlushHandler = useStableCallback((flush: () => boolean) => {
    frontmatterFlushHandlersRef.current.add(flush);
    return () => {
      frontmatterFlushHandlersRef.current.delete(flush);
    };
  });
  const flushFrontmatterDrafts = useStableCallback((): boolean => {
    let flushedAll = true;
    for (const flush of frontmatterFlushHandlersRef.current) {
      if (!flush()) {
        flushedAll = false;
      }
    }
    return flushedAll;
  });
  const getWikiSuggestions = useStableCallback(() => wikiTargets);
  const getWikiHeadings = useStableCallback(() =>
    baseDocument.headings.map((heading) => heading.text),
  );
  const getWikiCurrentPath = useStableCallback(() => relativePath);

  const [extensions] = useState(() =>
    createMarkdownEditorExtensions({
      ...(extraExtensions === undefined ? {} : { extraExtensions }),
      imageContext: {
        environmentId,
        threadRef,
        cwd,
        relativePath,
        workspaceMutationId,
      },
      onOpenWikiLink: handleWikiLinkOpen,
      getWikiSuggestions,
      getWikiHeadings,
      getWikiCurrentPath,
      getFrontmatterDocKey,
      onOpenFrontmatterUrl: handleFrontmatterUrlOpen,
      onOpenFrontmatterRelativePath: handleFrontmatterRelativePathOpen,
      registerFrontmatterFlushHandler,
    }),
  );

  const readDisk = useStableCallback(async (): Promise<MarkdownDiskRevision | null> => {
    if (readDiskRevision !== undefined) return readDiskRevision(target);
    const result = await executeAtomQuery(
      appAtomRegistry,
      getProjectFileConflictReadAtom(environmentId, cwd, relativePath),
      { label: "markdown.conflictProbe", refresh: true },
    );
    if (result._tag !== "Success") return null;
    return {
      contents: result.value.exists === false ? "" : result.value.contents,
      sha256: result.value.sha256 ?? null,
      exists: result.value.exists !== false,
      truncated: result.value.truncated,
    };
  });

  // The conflict dialog follows the file's real save session: a CAS rejection pauses the
  // session and notifies here, including a deleted file (actualSha256 null). A separate
  // timer used to guess at conflicts and could disagree with the paused session.
  const sessionConflict = useFileSaveConflict(target);
  const conflictDisk: ConflictDiskState | null =
    sessionConflict === null
      ? null
      : conflictDiskState?.forConflict === sessionConflict
        ? conflictDiskState.status
        : { kind: "loading" };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the disk version is an external system read when a conflict appears.
  useEffect(() => {
    if (sessionConflict === null) return;
    let cancelled = false;
    void readDisk().then((disk) => {
      if (cancelled) return;
      setConflictDiskState({
        forConflict: sessionConflict,
        status: disk === null ? { kind: "failed" } : { kind: "ready", disk },
      });
    });
    return () => {
      cancelled = true;
    };
  }, [sessionConflict, readDisk]);

  const handlePendingChange = useStableCallback(
    (path: string, pending: boolean, _sessionEpoch: number) => {
      void _sessionEpoch;
      pendingRef.current = pending;
      setPartialPending(pending);
      onPendingChange(path, pending);
      if (pending) return;
      const revision = readServerRevision(environmentId, cwd, relativePath);
      if (revision.sha256 !== null) baseShaRef.current = revision.sha256;
      lastCleanRef.current = {
        contents: markdownTextRef.current,
        sha256: revision.sha256 ?? baseShaRef.current,
      };
    },
  );

  // oxlint-disable-next-line t3code/no-manual-memo -- a new listener identity is how the shared save session is released and re-acquired at a new base revision.
  const pendingListener = useCallback(
    (path: string, pending: boolean) => handlePendingChange(path, pending, sessionEpoch),
    [handlePendingChange, sessionEpoch],
  );

  useFileSaveSession(target, pendingListener, { revisionPolicy: "required" });

  const notifyBlockedDraft = useStableCallback(() => {
    setBlockedFileDraft({ environmentId, cwd, relativePath }, markdownTextRef.current);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a reopened draft whose protected block is already damaged stays visible to tab-close and unload guards until repaired.
  useEffect(() => {
    if (initiallyBlocked) notifyBlockedDraft();
  }, [initiallyBlocked, notifyBlockedDraft]);

  const handleEditorUpdate = useStableCallback((editor: Editor) => {
    if (!writable) return;
    let serialization: MarkdownEditorSerialization;
    try {
      serialization = serializeMarkdownEditorContent(
        baseDocument,
        editor.getJSON().content ?? [],
        editorContent.baseNodes,
      );
    } catch (error) {
      if (error instanceof ReadonlyMarkdownBlockError) {
        setNotice(
          m(
            msg("A protected block cannot be edited. Use the raw source to change text around it."),
          ),
        );
        return;
      }
      throw error;
    }
    // Tiptap emits an update for the initial content; only real text changes save.
    if (serialization.markdown === markdownTextRef.current) {
      serializationRef.current = serialization;
      return;
    }
    const guard = evaluateProtectedRanges(guardBaseDocument.source, serialization.markdown);
    if (!guard.ok) {
      setBlockedFileDraft(target, serialization.markdown);
      setGuardWarning({ violations: guard.violations, unresolved: false });
      return;
    }
    serializationRef.current = serialization;
    markdownTextRef.current = serialization.markdown;
    setMarkdownText(serialization.markdown);
    setProjectFileQueryData(environmentId, cwd, relativePath, serialization.markdown);
    changeFileSaveSession(target, serialization.markdown);
  });

  const updateSelection = useStableCallback((editor: Editor) => {
    const selectionState = editor.state.selection;
    if (selectionState.empty) {
      setSelection(null);
      onSelectionChange?.(null);
      return;
    }
    const text = markdownTextRef.current;
    let cached = selectionDocRef.current;
    if (cached === null || cached.text !== text) {
      cached = { text, document: parseMarkdownDocument(text) };
      selectionDocRef.current = cached;
    }
    // No serialization map exists before the first edit; derive it from the editor
    // instead of falling back to a whole-document text search.
    const serialization =
      serializationRef.current ??
      serializeMarkdownEditorContent(
        baseDocument,
        editor.getJSON().content ?? [],
        editorContent.baseNodes,
      );
    serializationRef.current = serialization;
    const range = markdownSourceRangeForEditorSelection(
      editor.state.doc,
      { from: selectionState.from, to: selectionState.to },
      serialization,
      text,
    );
    if (range === null) {
      setSelection(null);
      onSelectionChange?.(null);
      return;
    }
    const snapshot = markdownSelectionSnapshot(cached.document, range.start, range.end);
    setSelection(snapshot);
    onSelectionChange?.(snapshot);
  });

  const handleEditorReady = useStableCallback((ready: Editor | null) => {
    editorRef.current = ready;
    onEditorReady?.(ready);
  });

  const insertWorkspaceImages = useStableCallback(async (files: ReadonlyArray<File>) => {
    const insertTarget = editorRef.current;
    if (!canImportImages || insertTarget === null) return;
    for (const file of files) {
      const result = await importWorkspaceImage({
        environmentId,
        cwd,
        documentPath: relativePath,
        file,
      });
      if (!result.ok) {
        setNotice(imageImportFailureMessage(result.reason));
        continue;
      }
      insertTarget
        .chain()
        .focus()
        .insertContent({
          type: "image",
          attrs: { src: result.markdownSrc, alt: imageAltText(file.name), title: null },
        })
        .run();
      setNotice(null);
    }
  });

  const editor = useEditor({
    extensions,
    content: { type: "doc", content: [...editorContent.content] },
    editable: writable && mode === "wysiwyg",
    editorProps: {
      attributes: {
        class: "linx-md-editor",
        role: "textbox",
        "aria-label": m(msg("Document editor")),
        "aria-multiline": "true",
      },
      handlePaste: (_view, event) => {
        const files = filesFromTransfer(event.clipboardData);
        if (files.length === 0) return false;
        event.preventDefault();
        void insertWorkspaceImages(files);
        return true;
      },
      handleDrop: (_view, event) => {
        const files = filesFromTransfer(event.dataTransfer);
        if (files.length === 0) return false;
        event.preventDefault();
        void insertWorkspaceImages(files);
        return true;
      },
      // A pasted block carries the source document's id; keeping it would make the
      // patch serializer look up a block this document does not have.
      transformPastedHTML: (html) =>
        html.replace(/\sdata-block-id\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, ""),
    },
    onUpdate: ({ editor: current }) => handleEditorUpdate(current),
    onSelectionUpdate: ({ editor: current }) => updateSelection(current),
    onCreate: ({ editor: current }) => handleEditorReady(current),
    onDestroy: () => handleEditorReady(null),
  });

  const selectionBubbleVisible = mode === "wysiwyg" && editor !== null && selection !== null;

  // The host's render/source control follows the raw preference without remounting the
  // editor, so undo history and the required-revision save session survive the switch.
  const [hostRendered, setHostRendered] = useState(renderMarkdown !== false);
  /**
   * The last preference the host actually stated. `renderMarkdown: undefined` means "no
   * opinion", so it must not be read as `true`: doing that turns the surface's own toggle into
   * an apparent external change and snaps the user straight back.
   */
  const hostPreferenceRef = useRef(renderMarkdown);
  // Adopting the host's preference must reparse before paint, so it stays a layout effect.
  /**
   * Adopts a host preference that changed under this mount. It cannot be derived during render:
   * the switch must reparse the raw text and reset ProseMirror before the next paint, or the
   * hidden editor document would overwrite the source the user is returning from.
   */
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- adopts an externally owned prop into editor state before paint.
  useLayoutEffect(() => {
    /* oxlint-disable react/set-state-in-effect -- the reparse must land before paint */
    if (hostPreferenceRef.current === renderMarkdown) return;
    hostPreferenceRef.current = renderMarkdown;
    if (renderMarkdown === undefined) return;
    if ((renderMarkdown !== false) === hostRendered) return;
    const hostWantsWysiwyg = renderMarkdown !== false;
    setHostRendered(hostWantsWysiwyg);
    if (!hostWantsWysiwyg) {
      setMode("source");
      return;
    }
    // Switching back to WYSIWYG must parse the raw text first, exactly like the menu toggle,
    // or the hidden ProseMirror document would overwrite it.
    const guard = evaluateProtectedRanges(guardBaseDocument.source, markdownTextRef.current);
    if (!guard.ok) {
      setGuardWarning({ violations: guard.violations, unresolved: false });
      setMode("source");
      return;
    }
    setGuardWarning(null);
    setBaseDocument(parseMarkdownDocument(markdownTextRef.current));
    setMode("wysiwyg");
    /* oxlint-enable react/set-state-in-effect */
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- readiness is compared by value each run; re-running on it would loop.
  }, [renderMarkdown, hostRendered]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads whether the ProseMirror document has a frontmatter node; that document lives outside React.
  useLayoutEffect(() => {
    if (editor === null) return;
    const read = () => {
      let found = false;
      editor.state.doc.descendants((node) => {
        if (node.type.name === "frontmatter") {
          found = true;
          return false;
        }
        return true;
      });
      setHasFrontmatterNode(found);
    };
    read();
    editor.on("update", read);
    // A silent `setContent` never emits `update`; the transaction still fires, so the menu
    // item follows a disk revision that added or removed the block.
    editor.on("transaction", read);
    return () => {
      editor.off("update", read);
      editor.off("transaction", read);
    };
  }, [editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ProseMirror is imperative and must adopt a newly parsed base before the next paint after every source/mode/revision sync.
  useLayoutEffect(() => {
    if (editor === null) return;
    resetMarkdownEditorContent(editor, buildMarkdownEditorContent(baseDocument).content);
  }, [editor, baseDocument]);

  // A line-number link can only land on the raw source. The textarea mounts once the host
  // preference switches to source; its ref callback scrolls the requested line into view.
  const handledRevealRef = useRef<string | null>(null);
  const attachSource = (node: HTMLTextAreaElement | null) => {
    sourceRef.current = node;
    if (node === null || revealLine == null) return;
    const request = `${revealLine}:${revealRequestId ?? 0}`;
    if (handledRevealRef.current === request) return;
    handledRevealRef.current = request;
    const text = markdownTextRef.current;
    let offset = 0;
    let line = 1;
    while (line < revealLine && offset < text.length) {
      const newline = text.indexOf("\n", offset);
      if (newline === -1) {
        offset = text.length;
        break;
      }
      offset = newline + 1;
      line += 1;
    }
    node.focus();
    node.setSelectionRange(offset, offset);
    const lineHeight = Number.parseFloat(getComputedStyle(node).lineHeight) || 20;
    node.scrollTop = Math.max(0, (line - 1) * lineHeight - node.clientHeight / 2);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tiptap owns editability outside React; flush frontmatter drafts before locking WYSIWYG to source.
  useLayoutEffect(() => {
    if (editor === null) return;
    if (writable && mode === "source" && editor.isEditable) {
      flushFrontmatterDrafts();
    }
    editor.setEditable(writable && mode === "wysiwyg");
  }, [editor, writable, mode, flushFrontmatterDrafts]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes pending frontmatter drafts before EditorContent detaches NodeViews on unmount.
  useLayoutEffect(() => {
    return () => {
      flushFrontmatterDrafts();
    };
  }, [flushFrontmatterDrafts]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies a server-confirmed disk revision from the host query, which lives outside React.
  useEffect(() => {
    if (sessionConflict !== null || pendingRef.current) return;
    const revision = readServerRevision(environmentId, cwd, relativePath);
    if (revision.sha256 === null) return;
    // A stale query answer still carries the save session's base digest; only a
    // different digest can be an external revision. A late first confirmation can
    // arrive with the same digest as the host prop and still must verify the draft.
    const digestMoved = revision.sha256 !== baseShaRef.current;
    const lateConfirmation = !guardBaseConfirmedRef.current && revision.exists;
    if (!digestMoved && !lateConfirmation) return;
    // A blocked protected-block draft owns the visible text. Adopting the disk
    // bytes would discard it, and adopting the disk digest would let the draft
    // land on a revision the user never saw; saving must surface a real CAS
    // conflict instead of silently overwriting the external edit.
    const blockedDraft = guardWarning !== null;
    if (
      !blockedDraft &&
      digestMoved &&
      revision.exists &&
      revision.contents !== markdownText &&
      contents !== markdownText
    ) {
      const next = parseMarkdownDocument(revision.contents);
      setBaseDocument(next);
      setGuardBaseDocument(next);
      guardBaseConfirmedRef.current = true;
      markdownTextRef.current = revision.contents;
      setMarkdownText(revision.contents);
      baseShaRef.current = revision.sha256;
      lastCleanRef.current = { contents: revision.contents, sha256: revision.sha256 };
      syncExternalCleanRevision(
        { environmentId, cwd, relativePath },
        {
          contents: revision.contents,
          sha256: revision.sha256,
        },
      );
      setSessionEpoch((epoch) => epoch + 1);
      return;
    }
    // A late server-confirmed read replaces the draft-based guard baseline even when
    // the bytes match what is displayed: a block damaged before the tab closed must
    // be judged against the disk, not against the reopened draft.
    if (lateConfirmation) {
      guardBaseConfirmedRef.current = true;
      const confirmed = parseMarkdownDocument(revision.contents);
      setGuardBaseDocument(confirmed);
      const guard = evaluateProtectedRanges(confirmed.source, markdownTextRef.current);
      if (!guard.ok) {
        setBlockedFileDraft({ environmentId, cwd, relativePath }, markdownTextRef.current);
        setGuardWarning({ violations: guard.violations, unresolved: false });
        setMode("source");
      }
    }
    if (!digestMoved || blockedDraft) return;
    // The write was confirmed (or the disk already matched); adopt the new base. A
    // same-text revision (for example a BOM-only external edit) still moves the
    // session digest, or the next save would report a conflict with itself.
    baseShaRef.current = revision.sha256;
    lastCleanRef.current = { contents: markdownText, sha256: revision.sha256 };
    syncExternalCleanRevision(
      { environmentId, cwd, relativePath },
      { contents: revision.contents, sha256: revision.sha256 },
    );
  }, [
    contents,
    environmentId,
    cwd,
    relativePath,
    sessionConflict,
    markdownText,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- sha256 is read during render so a digest-only external edit reruns this sync effect.
    sha256,
    guardWarning,
  ]);

  const toggleMode = () => {
    const nextMode: MarkdownSurfaceMode = mode === "source" ? "wysiwyg" : "source";
    if (nextMode === "wysiwyg") {
      const guard = evaluateProtectedRanges(guardBaseDocument.source, markdownTextRef.current);
      if (!guard.ok) {
        setGuardWarning({ violations: guard.violations, unresolved: false });
        return;
      }
    } else if (!flushFrontmatterDrafts()) {
      return;
    }
    // Report the preference before it comes back down, or the host echo would look like a
    // second, external mode change and reparse the document.
    setHostRendered(nextMode === "wysiwyg");
    hostActions?.onRenderMarkdownChange?.(nextMode === "wysiwyg");
    if (nextMode === "wysiwyg") {
      setGuardWarning(null);
      setBaseDocument(parseMarkdownDocument(markdownTextRef.current));
    }
    setMode(nextMode);
  };

  const handleSourceChange = (raw: string) => {
    // A textarea reports LF regardless of the file's real line endings; restore the
    // confirmed document's style while keeping each controlled block's own bytes.
    const next = normalizeRawSourceLineEndings(guardBaseDocument.source, raw);
    markdownTextRef.current = next;
    setMarkdownText(next);
    const guard = evaluateProtectedRanges(guardBaseDocument.source, next);
    if (guard.ok) {
      setGuardWarning(null);
      setBlockedFileDraft(target, null);
      setProjectFileQueryData(environmentId, cwd, relativePath, next);
      changeFileSaveSession(target, next);
      return;
    }
    // Keep the draft visible and closable, but never let the save session adopt it around
    // the protected-block guard; the tab close and page unload guards can still see it.
    setBlockedFileDraft(target, next);
    setProjectFileQueryData(environmentId, cwd, relativePath, next);
    setGuardWarning({ violations: guard.violations, unresolved: false });
  };

  const handleRepairProtected = () => {
    const repaired = repairProtectedRanges(guardBaseDocument.source, markdownTextRef.current);
    if (repaired.unresolved.length > 0) {
      setGuardWarning({ violations: guardWarning?.violations ?? [], unresolved: true });
      return;
    }
    markdownTextRef.current = repaired.text;
    setMarkdownText(repaired.text);
    setBlockedFileDraft(target, null);
    setGuardWarning(null);
    setProjectFileQueryData(environmentId, cwd, relativePath, repaired.text);
    changeFileSaveSession(target, repaired.text);
  };

  const handleNavigateOutline = (blockId: string) => {
    if (editor === null) return;
    const heading = baseDocument.headings.find((entry) => entry.blockId === blockId);
    if (heading === undefined) return;
    let found: number | null = null;
    editor.state.doc.descendants((node, position) => {
      if (found !== null) return false;
      if (node.type.name === "heading" && node.textContent === heading.text) {
        found = position;
        return false;
      }
      return true;
    });
    if (found !== null)
      editor
        .chain()
        .focus()
        .setTextSelection(found + 1)
        .run();
  };

  const handleAddSelectionToComposer = async () => {
    if (selection === null) return;
    // A selection is only meaningful against a confirmed revision. Flush first so the
    // offsets, the frozen quote, and the digest all describe the same bytes.
    if (pendingRef.current || sessionConflict !== null || guardWarning !== null) {
      const outcome = await flushFileSaveSession(target);
      if (outcome !== "saved") {
        setNotice(m(msg("Save the document before adding this selection to the composer.")));
        return;
      }
    }
    const confirmed = getConfirmedFileRevision(target);
    const contents = confirmed?.contents ?? null;
    const revision = confirmed?.sha256 ?? null;
    if (
      contents === null ||
      revision === null ||
      contents !== markdownTextRef.current ||
      contents.slice(selection.startOffset, selection.endOffset) !== selection.quote
    ) {
      setNotice(
        m(
          msg(
            "The saved document no longer matches this selection. Select the text again to add it.",
          ),
        ),
      );
      return;
    }
    const record = documentSelectionContextRecord({
      id: randomUUID(),
      filePath: relativePath,
      headingPath: selection.headingPath,
      startOffset: selection.startOffset,
      endOffset: selection.endOffset,
      rangeLabel: selection.rangeLabel,
      contentSnapshot: selection.quote,
      documentRevision: revision as Sha256Hex,
    });
    useComposerDraftStore.getState().addDocumentSelection(threadRef, record);
    setNotice(m(msg("Selection added to the composer.")));
  };

  const adoptDisk = async () => {
    if (sessionConflict === null) return;
    const disk = conflictDisk?.kind === "ready" ? conflictDisk.disk : null;
    if (disk === null || disk.truncated === true) return;
    const diskRevision = {
      contents: disk.contents,
      sha256: disk.sha256,
      exists: disk.exists ?? disk.sha256 !== null,
    };
    const resolved = await resolveFileSaveConflict(target, "reload_disk", undefined, diskRevision);
    if (!resolved) {
      setNotice(m(msg("The document could not be reloaded from disk. Try again.")));
      return;
    }
    submitConfirmedProjectFileQueryData(
      environmentId,
      cwd,
      relativePath,
      diskRevision.contents,
      diskRevision.sha256,
      diskRevision.exists,
    );
    setBlockedFileDraft(target, null);
    setGuardWarning(null);
    const next = parseMarkdownDocument(disk.contents);
    setBaseDocument(next);
    setGuardBaseDocument(next);
    guardBaseConfirmedRef.current = true;
    markdownTextRef.current = disk.contents;
    setMarkdownText(disk.contents);
    baseShaRef.current = disk.sha256;
    lastCleanRef.current = disk;
    setSessionEpoch((epoch) => epoch + 1);
  };

  const keepLocal = async () => {
    if (sessionConflict === null) return;
    setProjectFileQueryData(environmentId, cwd, relativePath, markdownTextRef.current);
    const resolved = await resolveFileSaveConflict(target, "keep_local");
    if (!resolved) {
      // The write hit another disk revision. Keep the dialog open and refresh the
      // version it is showing, rather than closing over a still-paused session.
      const disk = await readDisk();
      if (disk !== null) {
        setConflictDiskState({ forConflict: sessionConflict, status: { kind: "ready", disk } });
      }
      return;
    }
    const confirmed = getConfirmedFileRevision(target);
    const sha256 = confirmed?.sha256 ?? sessionConflict.actualSha256;
    baseShaRef.current = sha256;
    lastCleanRef.current = { contents: markdownTextRef.current, sha256 };
  };

  const saveCopy = async (copyPath: string): Promise<boolean> => {
    if (copyPath.trim().length === 0) return false;
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: {
        cwd,
        relativePath: copyPath.trim(),
        contents: markdownTextRef.current,
        expectedSha256: null,
      },
    });
    return result._tag === "Success";
  };

  return (
    <section
      className="linx-doc-surface h-full min-h-0"
      style={docSurfaceStyle(typography)}
      data-linx-markdown-surface
      data-linx-markdown-mode={mode}
      data-linx-markdown-writable={writable ? "true" : "false"}
      onKeyDown={(event) => {
        if (
          !event.nativeEvent.isComposing &&
          (event.metaKey || event.ctrlKey) &&
          event.shiftKey &&
          !event.altKey &&
          event.key.toLowerCase() === "m"
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat) return;
          toggleMode();
        }
      }}
    >
      {connectionReadOnly ? (
        <div
          role="status"
          data-testid="linx-markdown-connection-banner"
          className="flex items-center gap-2 border-b border-warning/32 bg-warning-surface px-3 py-1.5 text-xs text-warning-foreground"
        >
          <WifiOff className="size-3.5" />
          {m(
            msg(
              "Connection lost. The editor stays open and keeps your undo history; saving resumes when the connection returns.",
            ),
          )}
        </div>
      ) : null}
      {guardWarning === null ? null : (
        <div
          role="alert"
          data-testid="linx-markdown-protected-warning"
          className="flex flex-wrap items-center gap-2 border-b border-destructive/32 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="size-3.5" />
          <span>
            {guardWarning.unresolved
              ? m(
                  msg(
                    "A protected block is damaged and could not be restored automatically. Undo the edit around its markers.",
                  ),
                )
              : m(
                  msg(
                    "A protected block was modified. Saving is blocked until the block is restored.",
                  ),
                )}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto"
            data-testid="linx-markdown-restore-protected"
            onClick={handleRepairProtected}
          >
            {m(msg("Restore protected blocks"))}
          </Button>
        </div>
      )}
      {!writable && !connectionReadOnly ? (
        <div
          role="status"
          data-testid="linx-markdown-readonly-banner"
          className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
        >
          <Wifi className="size-3.5" />
          {readOnlyReasonCopy(writability.reason)}
        </div>
      ) : null}
      {notice === null ? null : (
        <div
          role="status"
          className="border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
        >
          {notice}
        </div>
      )}
      <div
        className="relative flex min-h-0 flex-1"
        ref={surfaceAnchorRef}
        onMouseDownCapture={handleSurfaceMouseDown}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <MarkdownFloatingChrome
            mode={mode}
            editor={editor}
            writable={writable}
            onToggleMode={toggleMode}
            typography={typography}
            onTypographyChange={setTypography}
            outline={outlineOf(baseDocument)}
            onNavigateOutline={handleNavigateOutline}
            relativePath={relativePath}
            hostActions={hostActions}
            hasFrontmatter={hasFrontmatterNode}
            onInsertFrontmatter={() =>
              void editor
                ?.chain()
                .focus()
                .insertFrontmatter(guardBaseDocument.source.newline === "crlf" ? "\r\n" : "\n")
                .run()
            }
            canAddSelectionToComposer={canAddSelectionToComposer}
            onAddSelectionToComposer={
              canAddSelectionToComposer ? handleAddSelectionToComposer : undefined
            }
            annotation={
              annotationControl === null || annotationControl === undefined
                ? null
                : {
                    totalCount: annotationControl.totalCount,
                    attentionCount: annotationControl.attentionCount,
                    drawerOpen: annotationControl.drawerOpen,
                    pulseToken: annotationControl.pulseToken,
                    toggleDrawer: annotationControl.toggleDrawer,
                  }
            }
          />
          {needsTopBuffer ? (
            <div
              aria-hidden
              data-testid="linx-markdown-top-fade"
              className="pointer-events-none absolute inset-x-0 top-0 z-10 h-12"
              style={{
                background:
                  "linear-gradient(to bottom, var(--background) 0%, color-mix(in srgb, var(--background) 78%, transparent) 42%, transparent 100%)",
              }}
            />
          ) : null}
          <div
            className="linx-md-page flex min-h-0 flex-1 flex-col overflow-auto"
            ref={canvasRef}
            data-has-doc-header={showsDocumentHeader ? "true" : undefined}
            style={{ paddingTop: needsTopBuffer ? 52 : 20 }}
          >
            {showsDocumentHeader ? (
              <header
                className="linx-md-doc-header shrink-0"
                data-wide-top-offset={!needsTopBuffer ? "true" : undefined}
                data-testid="linx-markdown-scroll-path"
              >
                {documentHeader.parentDir === null ? null : (
                  <p className="mb-1.5 truncate text-xs leading-4 text-muted-foreground/75">
                    {documentHeader.parentDir}
                  </p>
                )}
                <h1 className="linx-md-doc-title">{documentHeader.title}</h1>
              </header>
            ) : null}
            <div className={mode === "wysiwyg" ? "min-h-0 flex-1" : "hidden"}>
              <div data-testid="linx-markdown-wysiwyg">
                <EditorContent editor={editor} />
              </div>
            </div>
            {mode === "source" ? (
              <textarea
                ref={attachSource}
                className="linx-md-source min-h-0 flex-1"
                data-testid="linx-markdown-source"
                aria-label={m(msg("Raw Markdown source"))}
                spellCheck={false}
                value={markdownText}
                readOnly={!writable}
                onChange={(event) => handleSourceChange(event.target.value)}
              />
            ) : null}
            {!writable && writability.reason === "missing_revision" ? (
              <p className="px-4 pb-4 text-xs text-muted-foreground">
                {m(
                  msg(
                    "The workspace server did not return a content digest for this file, so Linx cannot save it safely. Update the server to edit documents.",
                  ),
                )}
              </p>
            ) : null}
          </div>
        </div>
        {selectionBubbleVisible ? (
          <SelectionBubbleMenu
            editor={editor}
            containerRef={surfaceAnchorRef}
            mode={mode}
            writable={writable}
            selection={selection}
            pointerSelecting={selectionDragging}
            onAddToComposer={canAddSelectionToComposer ? handleAddSelectionToComposer : undefined}
            annotation={{
              canCreate: annotationControl?.canCreate ?? false,
              disabledReason: annotationControl?.disabledReason ?? null,
              drawerOpen: annotationControl?.drawerOpen ?? false,
              createQuickAnnotation: (input: {
                readonly body: string;
                readonly selection: MarkdownSelectionSnapshot;
              }) =>
                annotationControl?.createQuickAnnotation({
                  body: input.body,
                  selection: input.selection,
                }) ?? {
                  ok: false as const,
                  reason: m(msg("Annotations are unavailable for this file.")),
                },
              focusNewComposer: () => annotationControl?.focusNewComposer(),
            }}
          />
        ) : null}
        {annotationDrawer === undefined || annotationDrawer === null ? null : (
          <AnnotationDrawerSlot
            control={annotationControl ?? null}
            surfaceWidth={surfaceWidth}
            onClose={() => annotationControl?.closeDrawer()}
          >
            {annotationDrawer}
          </AnnotationDrawerSlot>
        )}
      </div>
      <FileRevisionConflictDialog
        key={relativePath}
        open={sessionConflict !== null}
        filePath={relativePath}
        baseContents={sessionConflict?.baseContents ?? ""}
        localContents={sessionConflict?.localContents ?? ""}
        diskContents={
          conflictDisk?.kind === "ready" && conflictDisk.disk.truncated !== true
            ? conflictDisk.disk.contents
            : ""
        }
        notice={conflictDiskNotice(conflictDisk)}
        adoptDisabled={conflictDisk?.kind !== "ready" || conflictDisk.disk.truncated === true}
        onAdoptDisk={adoptDisk}
        onKeepLocal={keepLocal}
        onSaveCopy={saveCopy}
      />
      {partialPending ? <span className="sr-only" data-testid="linx-markdown-pending" /> : null}
    </section>
  );
}

/**
 * The drawer is a sibling of the canvas, not a wrapper around it: it can dock beside the text
 * or float over it. Both modes render into the same container, so crossing the breakpoint does
 * not remount the drawer and discard a half-written note.
 */
function AnnotationDrawerSlot({
  control,
  surfaceWidth,
  onClose,
  children,
}: {
  readonly control: AnnotationSurfaceControl | null;
  readonly surfaceWidth: number;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  if (control === null) return null;
  const docked = surfaceWidth >= 780 && control.drawerPinned;

  // Escape is consumed here only when it was not already handled by the editor or a popup, so
  // the drawer is the last layer to close, never the first.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  // An overlay is dismissed by a press on the document behind it; a dock is always visible.
  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (docked) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (sheetRef.current?.contains(target) === true) return;
    if (bodyRef.current?.parentElement?.contains(target) === true) return;
    onClose();
  };

  return (
    <div
      className={cn(
        "relative flex min-h-0",
        docked ? "w-[288px] shrink-0" : "absolute inset-y-0 right-0 z-30 w-[304px]",
      )}
      data-linx-drawer-mode={docked ? "dock" : "overlay"}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
    >
      {docked ? null : <div aria-hidden className="absolute inset-0 -left-[9999px]" />}
      <div ref={bodyRef} className="contents">
        <div
          ref={sheetRef}
          className={cn(
            "flex min-h-0 flex-1 flex-col border-l border-border",
            docked ? "bg-background" : "surface-glass shadow-lg",
          )}
        >
          <AnnotationDrawerSlotBody>{children}</AnnotationDrawerSlotBody>
        </div>
      </div>
    </div>
  );
}

/** Kept as its own component so the drawer subtree stays mounted across dock/overlay changes. */
function AnnotationDrawerSlotBody({ children }: { readonly children: ReactNode }) {
  return <>{children}</>;
}

interface DocumentHeaderInfo {
  readonly parentDir: string | null;
  readonly title: string;
}

function splitDocumentHeader(path: string | null): DocumentHeaderInfo | null {
  if (path === null) return null;
  const cleaned = path.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned.length === 0) return null;
  const segments = cleaned.split("/").filter((segment) => segment.length > 0);
  const fileName = segments.pop();
  if (fileName === undefined) return null;
  const stripped = fileName.replace(/\.(md|mdx|markdown)$/iu, "");
  return {
    parentDir: segments.length === 0 ? null : segments.join(" / "),
    title: stripped.length > 0 ? stripped : fileName,
  };
}

interface ServerRevision {
  readonly contents: string;
  readonly sha256: string | null;
  readonly exists: boolean;
}

function readServerRevision(
  environmentId: LinxDocPreviewProps["environmentId"],
  cwd: string,
  relativePath: string,
): ServerRevision {
  const data = getServerConfirmedProjectFileQueryData(environmentId, cwd, relativePath);
  if (data === null) return { contents: "", sha256: null, exists: false };
  return {
    contents: data.exists === false ? "" : data.contents,
    sha256: data.sha256 ?? null,
    exists: data.exists !== false,
  };
}

function conflictDiskNotice(state: ConflictDiskState | null): string | null {
  if (state === null) return null;
  switch (state.kind) {
    case "loading":
      return m(msg("Reading the disk version..."));
    case "failed":
      return m(msg("The disk version could not be read. Keep local or save a copy."));
    case "ready":
      if (state.disk.truncated === true) {
        return m(
          msg(
            "The disk file exceeds the read limit. Save a copy of your draft or open the disk file in an external editor.",
          ),
        );
      }
      return (state.disk.exists ?? state.disk.sha256 !== null)
        ? null
        : m(msg("The file was deleted on disk."));
  }
}

function filesFromTransfer(transfer: DataTransfer | null): File[] {
  if (transfer === null) return [];
  return [...transfer.files].filter((file) => file.type.startsWith("image/"));
}

function imageAltText(name: string): string {
  return name.replace(/\.[^./\\]*$/u, "").trim();
}

function imageImportFailureMessage(reason: WorkspaceImageImportFailure): string {
  switch (reason) {
    case "unsupported_mime":
      return m(msg("Only PNG, JPEG, WebP and GIF images can be inserted. SVG is not supported."));
    case "too_large":
      return m(msg("The image is larger than 10 MiB."));
    case "upload_failed":
      return m(msg("The image could not be uploaded. Check the connection and try again."));
    case "import_failed":
      return m(msg("The image could not be copied into the workspace. Try another file name."));
    case "empty_name":
      return m(msg("The image has no usable file name."));
  }
}

function readOnlyReasonCopy(reason: MarkdownReadOnlyReason | null): string {
  switch (reason) {
    case "no_write_scope":
      return m(msg("This connection can open the document, but not save it."));
    case "too_large":
      return m(msg("This document is larger than 1 MiB and opens read-only."));
    case "missing_revision":
      return m(
        msg(
          "The server did not return a revision digest for this file, so Linx opened it read-only.",
        ),
      );
    case "truncated":
      return m(msg("Only part of this file could be read, so it opens read-only."));
    default:
      return m(msg("This document opened read-only."));
  }
}
