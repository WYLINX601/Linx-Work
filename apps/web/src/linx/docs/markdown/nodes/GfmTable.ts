import { Node } from "@tiptap/core";

/**
 * A minimal GFM table schema. Tiptap's table package is not a dependency here,
 * so cells stay contenteditable inline blocks while the serializer keeps the
 * original delimiter row's alignment.
 */
export const LinxTable = Node.create({
  name: "linxTable",
  group: "block",
  content: "linxTableRow+",
  isolating: true,

  addAttributes() {
    return {
      align: { default: [], renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "table[data-linx-table]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["table", { "data-linx-table": "", ...HTMLAttributes }, ["tbody", 0]];
  },
});

export const LinxTableRow = Node.create({
  name: "linxTableRow",
  content: "linxTableCell+",

  parseHTML() {
    return [{ tag: "tr" }];
  },

  renderHTML() {
    return ["tr", 0];
  },
});

export const LinxTableCell = Node.create({
  name: "linxTableCell",
  content: "inline*",

  addAttributes() {
    return {
      align: { default: null, renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "td" }, { tag: "th" }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const align = typeof node.attrs.align === "string" ? node.attrs.align : "none";
    return ["td", { "data-align": align, ...HTMLAttributes }, 0];
  },
});
