import { Node, nodeInputRule } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { ObsidianCommentNodeView } from "./MarkdownNodeViews";

/** `%%...%%` renders as a chip and keeps its raw delimiters when edited. */
export const ObsidianCommentNode = Node.create({
  name: "obsidianComment",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-linx-obsidian-comment]" }];
  },

  renderHTML({ node }) {
    const raw = typeof node.attrs.raw === "string" ? node.attrs.raw : "";
    return ["span", { "data-linx-obsidian-comment": "" }, raw];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ObsidianCommentNodeView);
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /%%([^%\n]+)%%$/u,
        type: this.type,
        getAttributes: (match) => ({ raw: match[0] }),
      }),
    ];
  },
});
