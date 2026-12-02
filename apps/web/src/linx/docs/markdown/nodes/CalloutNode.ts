import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { CalloutNodeView } from "./MarkdownNodeViews";

/** An Obsidian callout keeps its type, title and body as separate editable parts. */
export const CalloutNode = Node.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,
  isolating: true,

  addAttributes() {
    return {
      calloutType: { default: "note", renderHTML: () => ({}) },
      title: { default: "", renderHTML: () => ({}) },
      fold: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-linx-callout]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-callout": "", ...HTMLAttributes }, 0];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CalloutNodeView);
  },
});
