import { Schema, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  AnnotationDecorationPlugin,
  annotationDecorationPluginKey,
  createAnnotationDecorationPlugin,
  findAnnotationSpanAtPosition,
  proseMirrorRangeForSourceOffsets,
  resolveAnnotationSpans,
  type AnnotationSpan,
} from "../AnnotationDecorationPlugin.ts";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", 0],
    },
    heading: {
      group: "block",
      content: "inline*",
      attrs: { level: { default: 1 } },
      parseDOM: [{ tag: "h1" }],
      toDOM: () => ["h1", 0],
    },
    text: { group: "inline" },
  },
  marks: {
    strong: { toDOM: () => ["strong", 0] },
  },
});

function documentFromParagraphs(paragraphs: ReadonlyArray<string>): ProseMirrorNode {
  return schema.node(
    "doc",
    null,
    paragraphs.map((text) => schema.node("paragraph", null, text ? [schema.text(text)] : [])),
  );
}

function decorationAttrs(span: AnnotationSpan) {
  return {
    class: span.selected
      ? "linx-annotation-highlight linx-annotation-highlight-selected"
      : "linx-annotation-highlight",
    "data-linx-annotation-id": span.id,
  } as const;
}

function inlineAttrs(decoration: unknown): Record<string, string> {
  return (decoration as { readonly type: { readonly attrs: Record<string, string> } }).type.attrs;
}

describe("resolveAnnotationSpans", () => {
  it("maps a unique quote to its ProseMirror range", () => {
    const doc = documentFromParagraphs(["Alpha", "Beta gamma"]);
    const [span] = resolveAnnotationSpans(doc, [{ id: "a", exact: "gamma" }]);

    expect(span).toMatchObject({ id: "a", selected: false });
    expect(doc.textBetween(span?.from ?? 0, span?.to ?? 0)).toBe("gamma");
  });

  it("finds a quote that spans multiple text nodes", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("Run "),
        schema.text("this", [schema.marks.strong.create()]),
        schema.text(" now"),
      ]),
    ]);
    const [span] = resolveAnnotationSpans(doc, [{ id: "a", exact: "Run this now" }]);

    expect(span).toBeDefined();
    expect(doc.textBetween(span?.from ?? 0, span?.to ?? 0)).toBe("Run this now");
  });

  it("skips repeated quotes instead of picking the first match", () => {
    const doc = documentFromParagraphs(["target", "target"]);

    expect(resolveAnnotationSpans(doc, [{ id: "a", exact: "target" }])).toEqual([]);
  });

  it("uses an explicit ProseMirror range when the host already resolved one", () => {
    const doc = documentFromParagraphs(["Alpha beta"]);

    expect(
      resolveAnnotationSpans(doc, [{ id: "a", exact: "does not match", from: 1, to: 6 }]),
    ).toEqual([{ id: "a", from: 1, to: 6, selected: false }]);
  });

  it("keeps the selected flag from the source", () => {
    const doc = documentFromParagraphs(["Alpha"]);

    expect(resolveAnnotationSpans(doc, [{ id: "a", exact: "Alpha", selected: true }])).toEqual([
      { id: "a", from: 1, to: 6, selected: true },
    ]);
  });
});

describe("proseMirrorRangeForSourceOffsets", () => {
  it("ignores duplicate quote bytes in a link target when counting occurrences", () => {
    const markdown = "[label](alpha) alpha alpha\n";
    const doc = documentFromParagraphs(["label alpha alpha"]);
    const firstVisible = markdown.indexOf("alpha", markdown.indexOf(")") + 1);

    const range = proseMirrorRangeForSourceOffsets(doc, markdown, firstVisible, "alpha");

    expect(range).not.toBeNull();
    expect(doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe("alpha");
    // The first visible quote follows the link label, not the second visible quote.
    expect(range).toEqual({ from: 7, to: 12 });
  });

  it("counts overlapping quote occurrences the same way the editor does", () => {
    const doc = documentFromParagraphs(["aaaa"]);
    const range = proseMirrorRangeForSourceOffsets(doc, "aaaa\n", 2, "aa");

    expect(range).toEqual({ from: 3, to: 5 });
    expect(doc.textBetween(range?.from ?? 0, range?.to ?? 0)).toBe("aa");
  });
});

describe("findAnnotationSpanAtPosition", () => {
  const spans: ReadonlyArray<AnnotationSpan> = [
    { id: "a", from: 1, to: 6, selected: false },
    { id: "b", from: 8, to: 12, selected: false },
  ];

  it("matches the inclusive start and exclusive end of a span", () => {
    expect(findAnnotationSpanAtPosition(spans, 1)?.id).toBe("a");
    expect(findAnnotationSpanAtPosition(spans, 5)?.id).toBe("a");
    expect(findAnnotationSpanAtPosition(spans, 6)).toBeNull();
    expect(findAnnotationSpanAtPosition(spans, 12)).toBeNull();
    expect(findAnnotationSpanAtPosition(spans, 0)).toBeNull();
  });
});

describe("annotation decoration plugin", () => {
  it("renders inline decorations with annotation attributes", () => {
    const plugin = createAnnotationDecorationPlugin({
      getSpans: () => [{ id: "a", from: 1, to: 6, selected: false }],
    });
    const state = EditorState.create({
      schema,
      doc: documentFromParagraphs(["Alpha"]),
      plugins: [plugin],
    });

    const decorations = annotationDecorationPluginKey.getState(state)?.find() ?? [];

    expect(decorations).toHaveLength(1);
    expect(decorations[0]).toMatchObject({ from: 1, to: 6 });
    expect(inlineAttrs(decorations[0]!)).toEqual(decorationAttrs({ id: "a", from: 1, to: 6 }));
  });

  it("marks the selected annotation", () => {
    const plugin = createAnnotationDecorationPlugin({
      getSpans: () => [{ id: "a", from: 1, to: 6, selected: true }],
    });
    const state = EditorState.create({
      schema,
      doc: documentFromParagraphs(["Alpha"]),
      plugins: [plugin],
    });

    const [decoration] = annotationDecorationPluginKey.getState(state)?.find() ?? [];
    expect(inlineAttrs(decoration!)["class"]).toContain("linx-annotation-highlight-selected");
  });

  it("never writes decorations into the document", () => {
    const doc = documentFromParagraphs(["Alpha"]);
    const plugin = createAnnotationDecorationPlugin({
      getSpans: () => [{ id: "a", from: 1, to: 6, selected: false }],
    });
    const state = EditorState.create({ schema, doc, plugins: [plugin] });

    state.doc.content.forEach((node) => {
      expect(node.marks).toHaveLength(0);
    });
    expect(state.doc.toJSON()).toEqual(doc.toJSON());
  });

  it("rebuilds decorations after a refresh transaction", () => {
    let spans: ReadonlyArray<AnnotationSpan> = [{ id: "a", from: 1, to: 6, selected: false }];
    const plugin = createAnnotationDecorationPlugin({ getSpans: () => spans });
    const state = EditorState.create({
      schema,
      doc: documentFromParagraphs(["Alpha"]),
      plugins: [plugin],
    });

    spans = [{ id: "b", from: 1, to: 3, selected: false }];
    const refreshed = state.apply(
      state.tr.setMeta(annotationDecorationPluginKey, { type: "refresh" }),
    );

    const decorations = annotationDecorationPluginKey.getState(refreshed)?.find() ?? [];
    expect(decorations).toHaveLength(1);
    expect(inlineAttrs(decorations[0]!)).toEqual(decorationAttrs({ id: "b", from: 1, to: 3 }));
  });

  it("reports clicks inside a span and leaves the click unhandled", () => {
    const onSelect = vi.fn();
    const plugin = createAnnotationDecorationPlugin({
      getSpans: () => [{ id: "a", from: 1, to: 6, selected: false }],
      onSelect,
    });

    const handled = (
      plugin.props.handleClick as (
        view: unknown,
        pos: number,
        event: unknown,
      ) => boolean | undefined
    )(undefined, 3, undefined);

    expect(onSelect).toHaveBeenCalledWith("a");
    expect(handled).toBe(false);
  });

  it("exposes a Tiptap extension named for the Linx annotation surface", () => {
    expect(AnnotationDecorationPlugin.name).toBe("linxAnnotationDecoration");
  });
});
