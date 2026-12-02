import { Extension } from "@tiptap/core";

import { MARKDOWN_BLOCK_ID_ATTRIBUTE, MARKDOWN_BLOCK_NODE_TYPES } from "../MarkdownCodec";

/**
 * Every top-level block keeps the id it was parsed with, so an editor snapshot
 * can tell unchanged blocks from edited ones and reuse their original bytes.
 */

export const MarkdownBlockIdentity = Extension.create({
  name: "markdownBlockIdentity",

  addGlobalAttributes() {
    return [
      {
        types: [...MARKDOWN_BLOCK_NODE_TYPES],
        attributes: {
          [MARKDOWN_BLOCK_ID_ATTRIBUTE]: {
            default: null,
            parseHTML: (element: HTMLElement) => element.getAttribute("data-block-id"),
            renderHTML: (attributes: Record<string, unknown>) => {
              const blockId = attributes[MARKDOWN_BLOCK_ID_ATTRIBUTE];
              return typeof blockId === "string" && blockId.length > 0
                ? { "data-block-id": blockId }
                : {};
            },
          },
        },
      },
    ];
  },
});
