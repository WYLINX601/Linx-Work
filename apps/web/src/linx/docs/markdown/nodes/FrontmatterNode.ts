import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { RawBlockNodeView } from "./MarkdownNodeViews";

/** YAML frontmatter stays raw text; editing it never touches another block. */
export const FrontmatterNode = Node.create({
  name: "frontmatter",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-linx-raw-block="frontmatter"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-raw-block": "frontmatter", ...HTMLAttributes }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});
