import { Mark, markInputRule } from "@tiptap/core";

/** `==highlight==`; the serializer writes the delimiters back around the text. */
export const HighlightMark = Mark.create({
  name: "highlight",
  inclusive: false,

  parseHTML() {
    return [{ tag: "mark[data-linx-highlight]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["mark", { "data-linx-highlight": "", ...HTMLAttributes }, 0];
  },

  addInputRules() {
    return [
      markInputRule({
        find: /==([^=\n]+)==$/u,
        type: this.type,
      }),
    ];
  },
});
