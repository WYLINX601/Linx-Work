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
  /** Headings of the current document, offered after `[[#` or `[[path#`. */
  getHeadings: (() => ReadonlyArray<string>) | null;
  /** The current document's relative path, for `[[path#` completions. */
  getCurrentPath: (() => string | null) | null;
}

export interface WikiLinkSuggestion {
  readonly label: string;
  readonly target: string;
}

/**
 * File completions for `[[`, heading completions for `[[#fragment`, and
 * `path#fragment` completions when `path` names the current document. Another
 * file's headings are not loaded while the popup is open, so a cross-file
 * `[[other#` offers nothing rather than a wrong `[[other#CurrentHeading]]`.
 */
export function wikiLinkSuggestions(
  rawQuery: string,
  files: ReadonlyArray<string>,
  headings: ReadonlyArray<string>,
  currentPath: string | null = null,
): WikiLinkSuggestion[] {
  const query = rawQuery.trim();
  const hash = query.indexOf("#");
  if (hash !== -1) {
    const path = query.slice(0, hash);
    if (path.length > 0 && normalizeWikiPath(path) !== normalizeWikiPath(currentPath)) return [];
    const fragment = query
      .slice(hash + 1)
      .trim()
      .toLowerCase();
    return headings
      .filter((heading) => heading.toLowerCase().includes(fragment))
      .map((heading) => ({
        label: path.length === 0 ? `#${heading}` : `${path}#${heading}`,
        target: `${path}#${heading}`,
      }));
  }
  const lowered = query.toLowerCase();
  return files
    .filter((file) => file.toLowerCase().includes(lowered))
    .map((file) => ({ label: file, target: file }));
}

function normalizeWikiPath(path: string | null): string {
  if (path === null) return "";
  return path.replace(/^\.\//u, "").replace(/\/+$/u, "");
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
    return {
      onOpen: null,
      getSuggestions: null,
      getHeadings: null,
      getCurrentPath: null,
    };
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
    const getHeadings = this.options.getHeadings;
    const getCurrentPath = this.options.getCurrentPath;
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
            const suggestions = wikiLinkSuggestions(
              rawQuery,
              getSuggestions(),
              getHeadings?.() ?? [],
              getCurrentPath?.() ?? null,
            ).slice(0, 8);
            if (suggestions.length === 0) return null;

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
            for (const suggestion of suggestions) {
              const button = document.createElement("button");
              button.type = "button";
              button.textContent = suggestion.label;
              button.addEventListener("mousedown", (event) => {
                event.preventDefault();
                const start = from - rawQuery.length - 2;
                editor
                  .chain()
                  .focus()
                  .deleteRange({ from: start, to: from })
                  .insertContent([
                    {
                      type: "wikiLink",
                      attrs: {
                        target: suggestion.target,
                        alias: null,
                        raw: `[[${suggestion.target}]]`,
                      },
                    },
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
