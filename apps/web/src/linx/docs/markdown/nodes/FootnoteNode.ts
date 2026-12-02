import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { FootnoteReferenceNodeView, RawBlockNodeView } from "./MarkdownNodeViews";

/** A footnote definition (`[^id]: ...`) is edited as raw text so ids and order survive. */
export const FootnoteDefinitionNode = Node.create({
  name: "footnoteDefinition",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      label: { default: "", renderHTML: () => ({}) },
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-linx-raw-block="footnoteDefinition"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-raw-block": "footnoteDefinition", ...HTMLAttributes }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});

export const FootnoteReferenceNode = Node.create({
  name: "footnoteReference",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,

  addAttributes() {
    return {
      label: { default: "", renderHTML: () => ({}) },
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "sup[data-linx-footnote-reference]" }];
  },

  renderHTML({ node }) {
    return ["sup", { "data-linx-footnote-reference": "" }, `[${String(node.attrs.label)}]`];
  },

  addNodeView() {
    return ReactNodeViewRenderer(FootnoteReferenceNodeView);
  },
});
