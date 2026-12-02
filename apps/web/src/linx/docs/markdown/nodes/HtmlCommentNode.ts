import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { RawBlockNodeView } from "./MarkdownNodeViews";

/** A standalone HTML comment is editable; its boundary markers stay raw. */
export const HtmlCommentNode = Node.create({
  name: "htmlComment",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-linx-raw-block="htmlComment"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-raw-block": "htmlComment", ...HTMLAttributes }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});
