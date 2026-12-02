import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import {
  visibleTextContains,
  visibleTextOrdinalBefore,
  visibleTextRanges,
} from "../markdown/MarkdownSelectionMapping";

export interface AnnotationSpan {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly selected?: boolean;
}

export interface AnnotationSpanSource {
  readonly id: string;
  readonly exact: string;
  readonly from?: number;
  readonly to?: number;
  readonly selected?: boolean;
}

export interface AnnotationDecorationOptions {
  /** Optional custom span source; without it the extension resolves sources from its storage. */
  readonly getSpans?: () => ReadonlyArray<AnnotationSpan>;
  readonly onSelect?: (annotationId: string) => void;
}

export interface AnnotationDecorationStorage {
  sources: ReadonlyArray<AnnotationSpanSource>;
}

declare module "@tiptap/core" {
  interface Storage {
    linxAnnotationDecoration: AnnotationDecorationStorage;
  }
}

export const annotationDecorationPluginKey = new PluginKey<DecorationSet>(
  "linxAnnotationDecoration",
);

function annotationClass(selected: boolean | undefined): string {
  return selected === true
    ? "linx-annotation-highlight linx-annotation-highlight-selected"
    : "linx-annotation-highlight";
}

function buildDecorations(
  doc: ProseMirrorNode,
  spans: ReadonlyArray<AnnotationSpan>,
): DecorationSet {
  const decorations: Decoration[] = [];
  for (const span of spans) {
    if (span.from < 0 || span.to <= span.from || span.to > doc.content.size) continue;
    decorations.push(
      Decoration.inline(span.from, span.to, {
        class: annotationClass(span.selected),
        "data-linx-annotation-id": span.id,
      }),
    );
  }
  return DecorationSet.create(doc, decorations);
}

interface TextSegment {
  readonly start: number;
  readonly end: number;
  readonly from: number;
}

interface DocumentTextIndex {
  readonly text: string;
  readonly segments: ReadonlyArray<TextSegment>;
}

/**
 * Flattens the editor document to searchable text while keeping a map back to ProseMirror
 * positions. Block boundaries become newlines so a quote cannot match across paragraphs by
 * accident.
 */
function buildDocumentTextIndex(doc: ProseMirrorNode): DocumentTextIndex {
  let text = "";
  const segments: TextSegment[] = [];
  doc.descendants((node, pos) => {
    if (node.isText && node.text !== undefined) {
      const start = text.length;
      text += node.text;
      segments.push({ start, end: text.length, from: pos });
      return false;
    }
    if (node.isBlock && pos > 0 && text.length > 0 && !text.endsWith("\n")) {
      text += "\n";
      segments.push({ start: text.length - 1, end: text.length, from: pos });
    }
    return true;
  });
  return { text, segments };
}

function positionAt(index: number, segments: ReadonlyArray<TextSegment>): number | null {
  for (const segment of segments) {
    if (index >= segment.start && index < segment.end) {
      return segment.from + (index - segment.start);
    }
  }
  return null;
}

/**
 * Maps a Markdown source range onto the editor document. The anchor resolver already chose
 * the occurrence, so the quote's ordinal in the source picks the same occurrence here even
 * when the visible text is duplicated; the view never has to guess or skip.
 */
export function proseMirrorRangeForSourceOffsets(
  doc: ProseMirrorNode,
  markdownText: string,
  startOffset: number,
  exact: string,
): { readonly from: number; readonly to: number } | null {
  if (exact.length === 0) return null;
  // Count duplicates only among visible text: a link destination holding the same
  // bytes is not a second quote and must not shift the ordinal.
  const visibleRanges = visibleTextRanges(markdownText);
  if (!visibleTextContains(visibleRanges, startOffset, 1)) return null;
  const sourceOrdinal = visibleTextOrdinalBefore(markdownText, exact, startOffset, visibleRanges);

  const index = buildDocumentTextIndex(doc);
  let found = index.text.indexOf(exact);
  for (let remaining = sourceOrdinal; remaining > 0 && found !== -1; remaining -= 1) {
    found = index.text.indexOf(exact, found + 1);
  }
  if (found === -1) return null;
  const from = positionAt(found, index.segments);
  const to = positionAt(found + exact.length - 1, index.segments);
  if (from === null || to === null || to + 1 <= from) return null;
  return { from, to: to + 1 };
}

/**
 * Maps exact quotes to ProseMirror ranges. A quote that occurs more than once without an
 * explicit range is left undecorated: the anchor resolver decides ambiguity, never the view.
 */
export function resolveAnnotationSpans(
  doc: ProseMirrorNode,
  sources: ReadonlyArray<AnnotationSpanSource>,
): ReadonlyArray<AnnotationSpan> {
  const index = buildDocumentTextIndex(doc);
  const spans: AnnotationSpan[] = [];
  for (const source of sources) {
    if (
      source.from !== undefined &&
      source.to !== undefined &&
      Number.isInteger(source.from) &&
      Number.isInteger(source.to) &&
      source.from >= 0 &&
      source.to > source.from &&
      source.to <= doc.content.size
    ) {
      spans.push({
        id: source.id,
        from: source.from,
        to: source.to,
        selected: source.selected ?? false,
      });
      continue;
    }
    const first = index.text.indexOf(source.exact);
    if (first === -1) continue;
    if (index.text.indexOf(source.exact, first + 1) !== -1) continue;
    const from = positionAt(first, index.segments);
    const to = positionAt(first + source.exact.length - 1, index.segments);
    if (from === null || to === null) continue;
    spans.push({ id: source.id, from, to: to + 1, selected: source.selected ?? false });
  }
  return spans;
}

export function findAnnotationSpanAtPosition(
  spans: ReadonlyArray<AnnotationSpan>,
  position: number,
): AnnotationSpan | null {
  return spans.find((span) => position >= span.from && position < span.to) ?? null;
}

export function createAnnotationDecorationPlugin(options: AnnotationDecorationOptions): Plugin {
  const getSpans = options.getSpans ?? (() => []);
  const rebuild = (doc: ProseMirrorNode) => buildDecorations(doc, getSpans());

  return new Plugin({
    key: annotationDecorationPluginKey,
    state: {
      init: (_config, state) => rebuild(state.doc),
      apply: (transaction, value, _oldState, newState) =>
        transaction.docChanged || transaction.getMeta(annotationDecorationPluginKey) !== undefined
          ? rebuild(newState.doc)
          : value,
    },
    props: {
      decorations: (state) => annotationDecorationPluginKey.getState(state) ?? null,
      handleClick: (_view, position) => {
        const span = findAnnotationSpanAtPosition(getSpans(), position);
        if (span === null) return false;
        options.onSelect?.(span.id);
        // The click still places the caret; annotations only observe it.
        return false;
      },
    },
  });
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    linxAnnotationDecoration: {
      refreshAnnotationDecorations: () => ReturnType;
    };
  }
}

export const AnnotationDecorationPlugin = Extension.create<AnnotationDecorationOptions>({
  name: "linxAnnotationDecoration",
  addOptions() {
    return {};
  },
  addStorage() {
    return { sources: [] as ReadonlyArray<AnnotationSpanSource> };
  },
  addCommands() {
    return {
      refreshAnnotationDecorations:
        () =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            tr.setMeta(annotationDecorationPluginKey, { type: "refresh" });
            tr.setMeta("addToHistory", false);
          }
          return true;
        },
    };
  },
  addProseMirrorPlugins() {
    const extension = this;
    return [
      createAnnotationDecorationPlugin({
        getSpans: () =>
          extension.options.getSpans !== undefined
            ? extension.options.getSpans()
            : resolveAnnotationSpans(extension.editor.state.doc, extension.storage.sources),
        ...(extension.options.onSelect === undefined
          ? {}
          : { onSelect: extension.options.onSelect }),
      }),
    ];
  },
});
