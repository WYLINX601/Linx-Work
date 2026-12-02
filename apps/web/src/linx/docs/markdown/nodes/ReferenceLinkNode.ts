import { Node } from "@tiptap/core";

/**
 * A reference-style link or image (`[label][id]`, `[label][]`, `[label]`,
 * `![alt][id]`) kept as its exact source fragment. The definition lives in a
 * separate block, so editing surrounding text must never rewrite or drop it.
 */
export const ReferenceLinkNode = Node.create({
  name: "referenceLink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
      image: { default: false, renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-linx-reference]" }];
  },

  renderHTML({ node }) {
    return ["span", { "data-linx-reference": "" }, String(node.attrs.raw ?? "")];
  },
});
