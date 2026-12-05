import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { msg } from "gt-react";
import {
  Bold,
  Code,
  Italic,
  Link2,
  MessageSquarePlus,
  SendIcon,
  Strikethrough,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { m } from "~/i18n/messages";

import type { MarkdownSelectionSnapshot } from "./MarkdownSelectionContext";

export interface SelectionBubbleMenuProps {
  readonly editor: Editor | null;
  readonly mode: "wysiwyg" | "source";
  readonly writable: boolean;
  readonly selection: MarkdownSelectionSnapshot | null;
  /** True while the pointer is down on text: the bubble waits for the release. */
  readonly pointerSelecting: boolean;
  readonly onAddToComposer: (() => void) | undefined;
  readonly annotation: {
    readonly canCreate: boolean;
    readonly disabledReason: string | null;
    readonly drawerOpen: boolean;
    readonly createQuickAnnotation: (input: {
      readonly body: string;
      readonly selection: MarkdownSelectionSnapshot;
    }) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
    readonly focusNewComposer: () => void;
  };
  /** The surface's own positioning root; the bubble is absolutely placed inside it. */
  readonly containerRef: { readonly current: HTMLElement | null };
}

type BubbleState =
  | { readonly kind: "hidden" }
  | { readonly kind: "toolbar"; readonly top: number; readonly left: number }
  | {
      readonly kind: "morph";
      readonly top: number;
      readonly left: number;
      readonly frozen: MarkdownSelectionSnapshot;
      readonly line: number;
    };

const BUBBLE_WIDTH = 344;
/** Below this the toolbar drops its format cluster instead of clipping. */
const BUBBLE_MIN_WIDTH = 232;
const MORPH_WIDTH = 300;
const SAFE_MARGIN = 12;

/**
 * One floating surface for three jobs: send the selection to the composer, annotate it, or
 * format it. The annotate route forks on the drawer: closed means the bubble becomes the
 * composer, open means the drawer's own composer takes over, never both at once.
 */
export function SelectionBubbleMenu(props: SelectionBubbleMenuProps) {
  const [state, setState] = useState<BubbleState>({ kind: "hidden" });
  const [draft, setDraft] = useState("");
  const [keyboardReady, setKeyboardReady] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const annotationReasonId = useId();
  const debounceRef = useRef<number | null>(null);

  const { editor, mode, selection, pointerSelecting } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- arms/clears the debounce timer for the editor's selection and drag state.
  useEffect(() => {
    const clearTimer = () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
    clearTimer();
    const selectable =
      mode === "wysiwyg" &&
      editor !== null &&
      selection !== null &&
      !pointerSelecting &&
      !editor.view.composing &&
      !(editor.state.selection instanceof NodeSelection);
    if (!selectable) {
      // A morph in progress keeps its draft even when the editor loses its selection to the
      // textarea the user is typing in.
      /* oxlint-disable react/set-state-in-effect -- the bubble's own anchor state, cleared from a subscription */
      setState((current) => (current.kind === "morph" ? current : { kind: "hidden" }));
      return;
    }
    // A keyboard selection arrives without a mouseup, so it waits out a short debounce; a
    // pointer release already proved intent.
    debounceRef.current = window.setTimeout(() => setKeyboardReady(true), 120);
    return clearTimer;
  }, [editor, mode, selection, pointerSelecting]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consumes the debounce timer that fires outside React.
  useLayoutEffect(() => {
    if (!keyboardReady) return;
    setKeyboardReady(false);
    // The debounce fired earlier; the live guards may have changed since, so recheck them now.
    if (editor === null || selection === null || props.containerRef.current === null) return;
    if (props.pointerSelecting || editor.view.composing) return;
    const rect = selectionRect(editor, props.containerRef.current);
    if (rect === null) {
      /* oxlint-disable react/set-state-in-effect -- hides the bubble when its anchor rect is gone */
      setState({ kind: "hidden" });
      return;
    }
    const containerWidth = props.containerRef.current.clientWidth;
    const width = BUBBLE_WIDTH;
    const centred = rect.left + rect.width / 2 - width / 2;
    const left = clamp(
      centred,
      SAFE_MARGIN,
      Math.max(SAFE_MARGIN, containerWidth - width - SAFE_MARGIN),
    );
    // A bubble within 56px of the top would sit on the capsules; flip it under the selection.
    const top = rect.top < 56 ? rect.bottom + 8 : rect.top - 44;
    setState({ kind: "toolbar", top, left });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the rect is derived from the selection the effect already depends on.
  }, [keyboardReady]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the window mouseup that ends a text selection.
  useEffect(() => {
    const onMouseUp = () => {
      if (editor === null || mode !== "wysiwyg") return;
      const current = editor.state.selection;
      if (current.empty || current instanceof NodeSelection) return;
      if (editor.view.composing) return;
      const container = props.containerRef.current;
      if (container === null) return;
      const rect = selectionRect(editor, container);
      if (rect === null) return;
      const left = clamp(
        rect.left + rect.width / 2 - BUBBLE_WIDTH / 2,
        SAFE_MARGIN,
        Math.max(SAFE_MARGIN, container.clientWidth - BUBBLE_WIDTH - SAFE_MARGIN),
      );
      const top = rect.top < 56 ? rect.bottom + 8 : rect.top - 44;
      setState((previous) =>
        previous.kind === "morph" ? previous : { kind: "toolbar", top, left },
      );
    };
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, [editor, mode, props.containerRef.current]);

  // Composition starting mid-debounce must abandon the pending show, not race it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the editor's compositionstart event.
  useEffect(() => {
    if (editor === null) return;
    const onCompositionStart = () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      setState((current) => (current.kind === "morph" ? current : { kind: "hidden" }));
    };
    editor.view.dom.addEventListener("compositionstart", onCompositionStart);
    return () => editor.view.dom.removeEventListener("compositionstart", onCompositionStart);
  }, [editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the scroll container to dismiss the floating card.
  useEffect(() => {
    if (state.kind !== "toolbar") return;
    const onScroll = () => setState({ kind: "hidden" });
    const scroller = props.containerRef.current?.querySelector(".linx-md-page");
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller?.removeEventListener("scroll", onScroll);
  }, [state.kind, props.containerRef.current]);

  if (state.kind === "hidden" || editor === null) return null;

  const beginMorph = () => {
    if (selection === null) return;
    if (props.annotation.drawerOpen) {
      setState({ kind: "hidden" });
      props.annotation.focusNewComposer();
      return;
    }
    if (!props.annotation.canCreate) return;
    const container = props.containerRef.current;
    if (container === null) return;
    const rect = selectionRect(editor, container);
    if (rect === null) return;
    const line = lineOf(editor, editor.state.selection.from);
    setDraft("");
    setState({
      kind: "morph",
      top: rect.top < 56 ? rect.bottom + 8 : rect.top - 44,
      left: clamp(
        rect.left,
        SAFE_MARGIN,
        Math.max(SAFE_MARGIN, container.clientWidth - MORPH_WIDTH - SAFE_MARGIN),
      ),
      frozen: selection,
      line,
    });
  };

  const submit = () => {
    if (state.kind !== "morph") return;
    const body = draft.trim();
    if (body.length === 0) return;
    const result = props.annotation.createQuickAnnotation({ body, selection: state.frozen });
    // A refused note keeps its text and states why, rather than closing over lost writing.
    if (result?.ok === false) {
      setRefusal(result.reason);
      return;
    }
    setRefusal(null);
    setDraft("");
    setState({ kind: "hidden" });
  };

  if (state.kind === "morph") {
    return (
      <div
        className="surface-glass absolute z-50 w-[300px] rounded-xl border border-border p-2.5 shadow-lg"
        style={{ top: state.top, left: state.left }}
        data-testid="linx-selection-quick-annotation"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setState({ kind: "hidden" });
          }
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        }}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          <span>L{state.line}</span>
          <button
            type="button"
            aria-label={m(msg("Close"))}
            className="rounded-sm p-0.5 hover:bg-accent"
            onClick={() => setState({ kind: "hidden" })}
          >
            ×
          </button>
        </div>
        <blockquote className="mb-1.5 line-clamp-2 border-l-2 border-linx-accent/70 pl-2 text-xs text-muted-foreground">
          {state.frozen.quote}
        </blockquote>
        <Textarea
          autoFocus
          size="sm"
          rows={3}
          value={draft}
          placeholder={m(msg("Write a note about the selected text..."))}
          onChange={(event) => {
            setRefusal(null);
            setDraft(event.target.value);
          }}
        />
        {refusal === null ? null : (
          <p role="alert" className="mt-1 text-2xs text-destructive">
            {refusal}
          </p>
        )}
        <div className="mt-1.5 flex justify-end">
          <Button type="button" size="sm" disabled={draft.trim().length === 0} onClick={submit}>
            {m(msg("Save annotation"))}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="toolbar"
      aria-label={m(msg("Selection actions"))}
      className="surface-glass absolute z-50 flex items-center gap-0.5 rounded-full border border-border/70 px-1 py-1 shadow-lg"
      style={{ top: state.top, left: state.left, width: bubbleWidth(props.containerRef.current) }}
      data-testid="linx-selection-bubble"
    >
      {props.writable && props.onAddToComposer !== undefined ? (
        <Button
          type="button"
          size="sm-pill"
          variant="secondary"
          onClick={() => {
            props.onAddToComposer?.();
            setState({ kind: "hidden" });
          }}
        >
          <SendIcon className="size-3" />
          {m(msg("Add to conversation"))}
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm-pill"
        variant="ghost"
        disabled={!props.annotation.canCreate}
        aria-describedby={annotationReasonId}
        onClick={beginMorph}
      >
        <MessageSquarePlus className="size-3" />
        {m(msg("Annotate"))}
      </Button>
      {props.annotation.disabledReason === null ? null : (
        <span id={annotationReasonId} className="sr-only">
          {props.annotation.disabledReason}
        </span>
      )}
      {props.writable ? (
        <>
          <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
          <FormatButton
            label={m(msg("Bold"))}
            onRun={() => editor.chain().focus().toggleBold().run()}
          >
            <Bold className="size-3" />
          </FormatButton>
          <FormatButton
            label={m(msg("Italic"))}
            onRun={() => editor.chain().focus().toggleItalic().run()}
          >
            <Italic className="size-3" />
          </FormatButton>
          <FormatButton
            label={m(msg("Strikethrough"))}
            onRun={() => editor.chain().focus().toggleStrike().run()}
          >
            <Strikethrough className="size-3" />
          </FormatButton>
          <FormatButton
            label={m(msg("Inline code"))}
            onRun={() => editor.chain().focus().toggleCode().run()}
          >
            <Code className="size-3" />
          </FormatButton>
          <FormatButton
            label={m(msg("Highlight"))}
            onRun={() => editor.chain().focus().toggleMark("highlight").run()}
          >
            <span className="text-2xs font-semibold">==</span>
          </FormatButton>
          <FormatButton
            label={m(msg("Link"))}
            onRun={() => {
              const href = window.prompt(m(msg("Link address")));
              if (href !== null && href.trim().length > 0) {
                editor.chain().focus().setLink({ href: href.trim() }).run();
              }
            }}
          >
            <Link2 className="size-3" />
          </FormatButton>
        </>
      ) : null}
    </div>
  );
}

function FormatButton({
  label,
  onRun,
  children,
}: {
  readonly label: string;
  readonly onRun: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={label}
            // Keeping focus in the editor is what preserves the selection the command applies
            // to; the click then fires for pointer and keyboard alike.
            onMouseDown={(event) => event.preventDefault()}
            onClick={onRun}
          >
            {children}
          </Button>
        }
      />
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

interface SelectionRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
}

function selectionRect(editor: Editor, container: HTMLElement): SelectionRect | null {
  try {
    const start = editor.view.coordsAtPos(editor.state.selection.from);
    const end = editor.view.coordsAtPos(editor.state.selection.to);
    const host = container.getBoundingClientRect();
    const top = Math.min(start.top, end.top) - host.top;
    const bottom = Math.max(start.bottom, end.bottom) - host.top;
    const left = Math.min(start.left, end.left) - host.left;
    const width = Math.max(Math.abs(end.left - start.left), 1);
    return { top, bottom, left, width };
  } catch {
    return null;
  }
}

function bubbleWidth(container: HTMLElement | null): number {
  const available = container === null ? BUBBLE_WIDTH : container.clientWidth - SAFE_MARGIN * 2;
  return Math.max(BUBBLE_MIN_WIDTH, Math.min(BUBBLE_WIDTH, available));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function lineOf(editor: Editor, position: number): number {
  const text = editor.state.doc.textBetween(0, position, "\n", "\n");
  let line = 1;
  for (const character of text) if (character === "\n") line += 1;
  return line;
}
