import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { RawBlockNodeView } from "./MarkdownNodeViews";

/** A paired `<!-- NAME:START -->` / `<!-- NAME:END -->` block is never writable. */
export const ProtectedBlockNode = Node.create({
  name: "protectedBlock",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
      name: { default: "protected", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-linx-raw-block="protectedBlock"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-raw-block": "protectedBlock", ...HTMLAttributes }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});
