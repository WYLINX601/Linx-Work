// oxlint-disable shadcn/no-unknown-classes -- document typography classes are defined in ../styles/doc-typography.css.
import { AuthOrchestrationOperateScope, type Sha256Hex } from "@t3tools/contracts";
import type { Editor, Extension } from "@tiptap/core";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EditorContent, useEditor } from "@tiptap/react";
import { msg } from "gt-react";
import { AlertTriangle, Wifi, WifiOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import {
  changeFileSaveSession,
  resolveConflict as resolveFileSaveConflict,
  setBlockedFileDraft,
  syncExternalCleanRevision,
  useFileSaveSession,
} from "~/components/files/fileSaveSessions";
import {
  clearProjectFileQueryData,
  getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData,
  useProjectEntriesQuery,
} from "~/components/files/projectFilesQueryState";
import { Button } from "~/components/ui/button";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { documentSelectionContextRecord } from "~/lib/composerContextRecords";
import { randomUUID } from "~/lib/utils";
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
import { MarkdownEditorToolbar, type MarkdownSurfaceMode } from "./MarkdownEditorToolbar";
import {
  ReadonlyMarkdownBlockError,
  type MarkdownEditorSerialization,
} from "./MarkdownPatchSerializer";
import {
  evaluateProtectedRanges,
  repairProtectedRanges,
  type MarkdownProtectedViolation,
} from "./MarkdownProtectedRangeGuard";
import { decideMarkdownSaveProbe, type MarkdownDiskRevision } from "./MarkdownSaveController";
import {
  markdownSelectionSnapshot,
  type MarkdownSelectionSnapshot,
} from "./MarkdownSelectionContext";
import { markdownWritability, type MarkdownReadOnlyReason } from "./MarkdownSyntaxPolicy";

export interface LinxMarkdownSurfaceProps extends LinxDocPreviewProps {
  /** Server digest from the host; falls back to the server-confirmed read query. */
  readonly documentSha256?: string | null;
  /** Stage 3 appends `AnnotationDecorationPlugin` here. Read once at mount. */
  readonly extraExtensions?: ReadonlyArray<Extension>;
  /** Stage 3 renders `AnnotationRail` beside the editor. */
  readonly rightRailSlot?: ReactNode;
  readonly onEditorReady?: (editor: Editor | null) => void;
  readonly onSelectionChange?: (selection: MarkdownSelectionSnapshot | null) => void;
  /** Wiki links open workspace paths; heading fragments are passed separately. */
  readonly onOpenDocumentLink?: (target: {
    readonly relativePath: string;
    readonly heading: string | null;
  }) => void;
  /** Tests shorten the stalled-save probe; production waits for a slow network. */
  readonly conflictProbeDelayMs?: number;
  readonly readDiskRevision?: (target: {
    readonly environmentId: LinxDocPreviewProps["environmentId"];
    readonly cwd: string;
    readonly relativePath: string;
  }) => Promise<MarkdownDiskRevision | null>;
}

interface MarkdownConflictState {
  readonly baseContents: string;
  readonly localContents: string;
  readonly diskContents: string;
  readonly actualSha256: string;
}

interface GuardWarning {
  readonly violations: ReadonlyArray<MarkdownProtectedViolation>;
  readonly unresolved: boolean;
}

interface CachedSelectionDocument {
  readonly text: string;
  readonly document: MarkdownDocument;
}

const DEFAULT_CONFLICT_PROBE_DELAY_MS = 4_000;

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
    rightRailSlot,
    onEditorReady,
    onSelectionChange,
    onOpenDocumentLink,
    conflictProbeDelayMs,
    readDiskRevision,
  } = props;

  const [typography, setTypography] = useDocTypographyPreferences();
  const [mode, setMode] = useState<MarkdownSurfaceMode>(() =>
    renderMarkdown === false ? "source" : "wysiwyg",
  );
  const [baseDocument, setBaseDocument] = useState<MarkdownDocument>(() =>
    parseMarkdownDocument(contents),
  );
  const [markdownText, setMarkdownText] = useState(contents);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [partialPending, setPartialPending] = useState(false);
  const [conflict, setConflict] = useState<MarkdownConflictState | null>(null);
  const [guardWarning, setGuardWarning] = useState<GuardWarning | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selection, setSelection] = useState<MarkdownSelectionSnapshot | null>(null);

  const serverRevision = readServerRevision(environmentId, cwd, relativePath);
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

  const target = { environmentId, cwd, relativePath };
  const editorContent = buildMarkdownEditorContent(baseDocument);

  const markdownTextRef = useRef(markdownText);
  const guardBaseRef = useRef(baseDocument);
  const selectionDocRef = useRef<CachedSelectionDocument | null>(null);
  const serializationRef = useRef<MarkdownEditorSerialization | null>(null);
  const pendingRef = useRef(false);
  const baseShaRef = useRef<string | null>(sha256);
  const lastCleanRef = useRef({ contents, sha256 });
  const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const sourceRef = useRef<HTMLTextAreaElement | null>(null);

  const entries = useProjectEntriesQuery(environmentId, cwd, undefined, workspaceMutationId);
  const wikiTargets = (entries.data?.entries ?? [])
    .filter((entry) => entry.kind === "file" && /\.mdx?$/iu.test(entry.path))
    .map((entry) => entry.path);

  const handleWikiLinkOpen = useStableCallback((linkTarget: string) => {
    const [path, heading] = linkTarget.split("#", 2);
    onOpenDocumentLink?.({ relativePath: path ?? linkTarget, heading: heading ?? null });
  });
  const getWikiSuggestions = useStableCallback(() => wikiTargets);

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
    }),
  );

  const readDisk = useStableCallback(async (): Promise<MarkdownDiskRevision | null> => {
    if (readDiskRevision !== undefined) return readDiskRevision(target);
    const result = await executeAtomQuery(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, cwd, relativePath),
      { label: "markdown.conflictProbe", refresh: true },
    );
    if (result._tag !== "Success") return null;
    return {
      contents: result.value.exists === false ? "" : result.value.contents,
      sha256: result.value.sha256 ?? null,
    };
  });

  const runConflictProbe = useStableCallback(async () => {
    if (!pendingRef.current || !writable || conflict !== null) return;
    const disk = await readDisk();
    const decision = decideMarkdownSaveProbe({
      baseSha256: baseShaRef.current,
      localContents: markdownTextRef.current,
      disk,
    });
    if (decision.kind === "conflict" && disk !== null) {
      setConflict({
        baseContents: lastCleanRef.current.contents,
        localContents: markdownTextRef.current,
        diskContents: disk.contents,
        actualSha256: decision.actualSha256,
      });
      return;
    }
    if (decision.kind === "retry") setSessionEpoch((epoch) => epoch + 1);
  });

  const scheduleProbe = useStableCallback(() => {
    if (probeTimerRef.current !== null) clearTimeout(probeTimerRef.current);
    probeTimerRef.current = setTimeout(() => {
      probeTimerRef.current = null;
      void runConflictProbe();
    }, conflictProbeDelayMs ?? DEFAULT_CONFLICT_PROBE_DELAY_MS);
  });

  const handlePendingChange = useStableCallback(
    (path: string, pending: boolean, _sessionEpoch: number) => {
      void _sessionEpoch;
      pendingRef.current = pending;
      setPartialPending(pending);
      onPendingChange(path, pending);
      if (pending) {
        scheduleProbe();
        return;
      }
      if (probeTimerRef.current !== null) {
        clearTimeout(probeTimerRef.current);
        probeTimerRef.current = null;
      }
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
    const range = editorSelectionRange(editor, serializationRef.current, text);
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
    },
    onUpdate: ({ editor: current }) => handleEditorUpdate(current),
    onSelectionUpdate: ({ editor: current }) => updateSelection(current),
    onCreate: ({ editor: current }) => handleEditorReady(current),
    onDestroy: () => handleEditorReady(null),
  });

  // The host's render/source control follows the raw preference without remounting the
  // editor, so undo history and the required-revision save session survive the switch.
  // The adjustment runs during render because the control changed outside this component.
  const [hostRendered, setHostRendered] = useState(renderMarkdown !== false);
  if ((renderMarkdown !== false) !== hostRendered) {
    setHostRendered(renderMarkdown !== false);
    setMode(renderMarkdown !== false ? "wysiwyg" : "source");
  }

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tiptap owns editability outside React; the editor stays mounted through a WS drop.
  useEffect(() => {
    if (editor === null) return;
    editor.setEditable(writable && mode === "wysiwyg");
  }, [editor, writable, mode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies a server-confirmed disk revision from the host query, which lives outside React.
  useEffect(() => {
    if (conflict !== null || pendingRef.current) return;
    const revision = readServerRevision(environmentId, cwd, relativePath);
    // A stale query answer still carries the save session's base digest; only a
    // different digest can be an external revision.
    if (revision.sha256 === null || revision.sha256 === baseShaRef.current) return;
    if (revision.exists && revision.contents !== markdownText && contents !== markdownText) {
      const next = parseMarkdownDocument(revision.contents);
      // oxlint-disable-next-line react/set-state-in-effect -- the disk revision is the external system this effect mirrors.
      setBaseDocument(next);
      guardBaseRef.current = next;
      markdownTextRef.current = revision.contents;
      setMarkdownText(revision.contents);
      editor?.commands.setContent(
        { type: "doc", content: [...buildMarkdownEditorContent(next).content] },
        { emitUpdate: false },
      );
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
    // The write was confirmed (or the disk already matched); adopt the new base.
    baseShaRef.current = revision.sha256;
    lastCleanRef.current = { contents: markdownText, sha256: revision.sha256 };
  }, [contents, editor, environmentId, cwd, relativePath, conflict, markdownText]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-arms the stalled-save probe when write access returns while a draft is pending.
  useEffect(() => {
    if (writable && pendingRef.current) scheduleProbe();
  }, [writable, scheduleProbe]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the conflict-probe timer when the surface unmounts.
  useEffect(
    () => () => {
      if (probeTimerRef.current !== null) clearTimeout(probeTimerRef.current);
    },
    [],
  );

  const toggleMode = () => {
    if (mode === "source") {
      const next = parseMarkdownDocument(markdownTextRef.current);
      setBaseDocument(next);
      editor?.commands.setContent(
        { type: "doc", content: [...buildMarkdownEditorContent(next).content] },
        { emitUpdate: false },
      );
      setMode("wysiwyg");
      return;
    }
    setMode("source");
  };

  const handleSourceChange = (next: string) => {
    markdownTextRef.current = next;
    setMarkdownText(next);
    const guard = evaluateProtectedRanges(guardBaseRef.current.source, next);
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
    const repaired = repairProtectedRanges(guardBaseRef.current.source, markdownTextRef.current);
    markdownTextRef.current = repaired.text;
    setMarkdownText(repaired.text);
    if (repaired.unresolved.length > 0) {
      setBlockedFileDraft(target, repaired.text);
      setProjectFileQueryData(environmentId, cwd, relativePath, repaired.text);
      setGuardWarning({ violations: guardWarning?.violations ?? [], unresolved: true });
      return;
    }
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

  const handleAddSelectionToComposer = () => {
    if (selection === null) return;
    const revision = baseShaRef.current ?? sha256;
    if (revision === null) {
      setNotice(
        m(msg("The server did not return a document revision, so this selection cannot be added.")),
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
    if (conflict === null) return;
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    setBlockedFileDraft(target, null);
    const next = parseMarkdownDocument(conflict.diskContents);
    setBaseDocument(next);
    guardBaseRef.current = next;
    markdownTextRef.current = conflict.diskContents;
    setMarkdownText(conflict.diskContents);
    editor?.commands.setContent(
      { type: "doc", content: [...buildMarkdownEditorContent(next).content] },
      { emitUpdate: false },
    );
    baseShaRef.current = conflict.actualSha256;
    lastCleanRef.current = { contents: conflict.diskContents, sha256: conflict.actualSha256 };
    await resolveFileSaveConflict(target, "reload_disk");
    setConflict(null);
    setSessionEpoch((epoch) => epoch + 1);
  };

  const keepLocal = async () => {
    if (conflict === null) return;
    setProjectFileQueryData(environmentId, cwd, relativePath, markdownTextRef.current);
    baseShaRef.current = conflict.actualSha256;
    lastCleanRef.current = { contents: conflict.diskContents, sha256: conflict.actualSha256 };
    await resolveFileSaveConflict(target, "keep_local");
    setConflict(null);
    setSessionEpoch((epoch) => epoch + 1);
  };

  const saveCopy = async (copyPath: string): Promise<boolean> => {
    if (copyPath.trim().length === 0) return false;
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: {
        cwd,
        relativePath: copyPath.trim(),
        contents: conflict?.localContents ?? markdownTextRef.current,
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
    >
      <MarkdownEditorToolbar
        mode={mode}
        onToggleMode={toggleMode}
        editor={editor}
        editable={writable}
        typography={typography}
        onTypographyChange={setTypography}
        selection={selection}
        outline={outlineOf(baseDocument)}
        onNavigateOutline={handleNavigateOutline}
        {...(writable && selection !== null && sha256 !== null
          ? { onAddSelectionToComposer: handleAddSelectionToComposer }
          : {})}
      />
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
      <div className="flex min-h-0 flex-1">
        <div className="linx-md-page flex min-h-0 flex-1 flex-col overflow-auto">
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
        {rightRailSlot === undefined ? null : (
          <aside className="hidden w-80 shrink-0 border-l border-border md:block">
            {rightRailSlot}
          </aside>
        )}
      </div>
      <FileRevisionConflictDialog
        key={relativePath}
        open={conflict !== null}
        filePath={relativePath}
        baseContents={conflict?.baseContents ?? ""}
        localContents={conflict?.localContents ?? ""}
        diskContents={conflict?.diskContents ?? ""}
        onAdoptDisk={adoptDisk}
        onKeepLocal={keepLocal}
        onSaveCopy={saveCopy}
      />
      {partialPending ? <span className="sr-only" data-testid="linx-markdown-pending" /> : null}
    </section>
  );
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

function editorSelectionRange(
  editor: Editor,
  serialization: MarkdownEditorSerialization | null,
  markdown: string,
): { readonly start: number; readonly end: number } | null {
  const selection = editor.state.selection;
  if (selection.empty) return null;
  const quote = editor.state.doc.textBetween(selection.from, selection.to, "\n");
  if (quote.trim().length === 0) return null;

  let index = 0;
  let topLevelIndex = -1;
  editor.state.doc.forEach((node, offset) => {
    if (selection.from >= offset && selection.from <= offset + node.nodeSize) {
      topLevelIndex = index;
    }
    index += 1;
  });
  const range = serialization?.blockRanges[topLevelIndex];
  if (range === undefined) {
    const search = markdown.indexOf(quote);
    return search === -1 ? null : { start: search, end: search + quote.length };
  }
  const blockText = markdown.slice(range.start, range.end);
  const within = blockText.indexOf(quote);
  const start = within === -1 ? range.start : range.start + within;
  return {
    start,
    end: Math.min(markdown.length, start + quote.length),
  };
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
