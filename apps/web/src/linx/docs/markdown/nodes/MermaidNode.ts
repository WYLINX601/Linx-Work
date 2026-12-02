import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { MermaidNodeView } from "./MarkdownNodeViews";

/**
 * Mermaid fences stay standard fenced blocks in the source; the node previews
 * them with the chat's lazy Mermaid renderer and never imports Mermaid.js here.
 */
export const MermaidNode = Node.create({
  name: "mermaid",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      code: { default: "", renderHTML: () => ({}) },
      fenceMarker: { default: "`", renderHTML: () => ({}) },
      fenceLength: { default: 3, renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-linx-mermaid]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-mermaid": "", ...HTMLAttributes }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MermaidNodeView);
  },
});
