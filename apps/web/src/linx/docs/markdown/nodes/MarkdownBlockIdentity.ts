import { Extension } from "@tiptap/core";
import { Plugin, type Transaction } from "@tiptap/pm/state";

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

  addProseMirrorPlugins() {
    return [
      new Plugin({
        /**
         * `splitBlock` (Enter) clones the node's attributes, so both halves would carry the
         * same block id and the patch serializer would rewrite one source range twice. The
         * first half keeps the original id; the split-off block becomes a new block.
         */
        appendTransaction: (transactions, _oldState, newState) => {
          if (!transactions.some((transaction) => transaction.docChanged)) return null;
          const seen = new Set<string>();
          let dedupe: Transaction | null = null;
          newState.doc.forEach((node, offset) => {
            const blockId = node.attrs[MARKDOWN_BLOCK_ID_ATTRIBUTE];
            if (typeof blockId !== "string" || blockId.length === 0) return;
            if (!seen.has(blockId)) {
              seen.add(blockId);
              return;
            }
            dedupe ??= newState.tr;
            dedupe.setNodeMarkup(offset, undefined, {
              ...node.attrs,
              [MARKDOWN_BLOCK_ID_ATTRIBUTE]: null,
            });
          });
          return dedupe;
        },
      }),
    ];
  },
});
