import { Node } from "@tiptap/core";

/** Inline workspace images keep the Markdown link relative to the document. */
export const MarkdownImageNode = Node.create({
  name: "image",
  group: "inline",
  inline: true,
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      src: {
        default: "",
        renderHTML: (attributes: Record<string, unknown>) => ({ src: attributes.src }),
      },
      alt: {
        default: "",
        renderHTML: (attributes: Record<string, unknown>) => ({ alt: attributes.alt }),
      },
      title: { default: null, renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "img[src]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["img", { class: "linx-md-image", ...HTMLAttributes }];
  },
});
