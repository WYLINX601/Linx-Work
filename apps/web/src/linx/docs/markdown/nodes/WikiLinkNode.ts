import { Node, nodeInputRule } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ReactNodeViewRenderer } from "@tiptap/react";

import { WikiLinkNodeView } from "./MarkdownNodeViews";

export interface WikiLinkOptions {
  /** The host opens a `[[target]]` in the workspace; null keeps the link inert. */
  onOpen: ((target: string) => void) | null;
  /** Workspace files offered while the user types `[[`. */
  getSuggestions: (() => ReadonlyArray<string>) | null;
}

const WIKI_LINK_SUGGESTIONS_KEY = new PluginKey("linxWikiLinkSuggestions");

/**
 * `[[target|alias]]` is a single atom so the original syntax survives edits.
 * Typing the closing brackets creates one without going through Markdown.
 */
export const WikiLinkNode = Node.create<WikiLinkOptions>({
  name: "wikiLink",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return { onOpen: null, getSuggestions: null };
  },

  addAttributes() {
    return {
      target: { default: "", renderHTML: () => ({}) },
      alias: { default: null, renderHTML: () => ({}) },
      raw: { default: "", renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-linx-wikilink]" }];
  },

  renderHTML({ node }) {
    const target = typeof node.attrs.target === "string" ? node.attrs.target : "";
    const alias = typeof node.attrs.alias === "string" ? node.attrs.alias : null;
    return ["span", { "data-linx-wikilink": target }, alias ?? target];
  },

  addNodeView() {
    return ReactNodeViewRenderer(WikiLinkNodeView);
  },

  addInputRules() {
    return [
      nodeInputRule({
        find: /\[\[([^[\]\n]+)\]\]$/u,
        type: this.type,
        getAttributes: (match) => {
          const body = match[1] ?? "";
          const [target = "", alias] = body.split("|");
          return {
            target: target.trim(),
            alias: alias?.trim() ?? null,
            raw: match[0],
          };
        },
      }),
    ];
  },

  addProseMirrorPlugins() {
    const getSuggestions = this.options.getSuggestions;
    const editor = this.editor;
    if (getSuggestions === null) return [];
    return [
      new Plugin({
        key: WIKI_LINK_SUGGESTIONS_KEY,
        props: {
          decorations: (state) => {
            const { selection } = state;
            if (!selection.empty || !selection.$from.parent.isTextblock) return null;
            const before = selection.$from.parent.textBetween(
              0,
              selection.$from.parentOffset,
              undefined,
              "\ufffc",
            );
            const match = /\[\[([^[\]\n]*)$/u.exec(before);
            if (match === null) return null;
            const rawQuery = match[1] ?? "";
            const query = rawQuery.trim().toLowerCase();
            const targets = getSuggestions()
              .filter((target) => target.toLowerCase().includes(query))
              .slice(0, 8);
            if (targets.length === 0) return null;

            const from = selection.from;
            const dom = document.createElement("div");
            dom.className = "linx-md-wikilink-suggestions";
            dom.contentEditable = "false";
            try {
              const coords = editor.view.coordsAtPos(from);
              dom.style.position = "fixed";
              dom.style.left = `${coords.left}px`;
              dom.style.top = `${coords.bottom + 4}px`;
            } catch {
              // The view can be between mounts; the inline fallback still works.
            }
            for (const target of targets) {
              const button = document.createElement("button");
              button.type = "button";
              button.textContent = target;
              button.addEventListener("mousedown", (event) => {
                event.preventDefault();
                const start = from - rawQuery.length - 2;
                editor
                  .chain()
                  .focus()
                  .deleteRange({ from: start, to: from })
                  .insertContent([
                    { type: "wikiLink", attrs: { target, alias: null, raw: `[[${target}]]` } },
                    { type: "text", text: " " },
                  ])
                  .run();
              });
              dom.append(button);
            }
            return DecorationSet.create(state.doc, [Decoration.widget(from, dom, { side: 1 })]);
          },
        },
      }),
    ];
  },
});
