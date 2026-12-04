import { Node } from "@tiptap/core";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { createInitialFrontmatter, type FrontmatterNewline } from "../FrontmatterCodec";
import { FrontmatterPropertiesNodeView } from "./FrontmatterPropertiesNodeView";

export interface FrontmatterNodeOptions {
  readonly getDocKey?: () => string;
  readonly onOpenUrl?: (url: string) => void;
  readonly onOpenWikiLink?: (target: string) => void;
  readonly onOpenRelativePath?: (path: string) => void;
  /** Registers a synchronous flush handler invoked before WYSIWYG-to-source transitions; returns false if blocked. */
  readonly registerFlushHandler?: (flush: () => boolean) => () => void;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    frontmatter: {
      insertFrontmatter: (newline?: FrontmatterNewline) => ReturnType;
    };
  }
}

/** YAML frontmatter keeps `attrs.raw` as the single source of truth; sibling blocks never drift. */
export const FrontmatterNode = Node.create<FrontmatterNodeOptions>({
  name: "frontmatter",
  group: "block",
  atom: true,
  selectable: true,

  addOptions() {
    return {};
  },

  addAttributes() {
    return {
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-linx-raw-block="frontmatter"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", { "data-linx-raw-block": "frontmatter", ...HTMLAttributes }];
  },

  addCommands() {
    return {
      insertFrontmatter:
        (newline: FrontmatterNewline = "\n") =>
        ({ state, tr, dispatch }) => {
          let hasExistingFrontmatter = false;
          state.doc.descendants((node) => {
            if (node.type.name === "frontmatter") {
              hasExistingFrontmatter = true;
              return false;
            }
            return true;
          });
          if (hasExistingFrontmatter) {
            return false;
          }
          if (dispatch !== undefined) {
            const node = this.type.create({
              raw: createInitialFrontmatter([], newline),
            });
            dispatch(tr.insert(0, node));
          }
          return true;
        },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(FrontmatterPropertiesNodeView, {
      stopEvent: () => true,
      ignoreMutation: () => true,
    });
  },
});
