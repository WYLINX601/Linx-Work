import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { RawBlockNodeView } from "./MarkdownNodeViews";

/** Syntax the editor cannot model safely is preserved as a read-only raw block. */
export const OpaqueBlockNode = Node.create({
  name: "opaqueBlock",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-linx-raw-block="opaqueBlock"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-raw-block": "opaqueBlock", ...HTMLAttributes }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});
