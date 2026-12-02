import { CodeBlock } from "@tiptap/extension-code-block";

/** Preserves the fence character, length and info string when a code block is edited. */
export const FencedCodeBlock = CodeBlock.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      fenceMarker: { default: "`", renderHTML: () => ({}) },
      fenceLength: { default: 3, renderHTML: () => ({}) },
    };
  },
});
