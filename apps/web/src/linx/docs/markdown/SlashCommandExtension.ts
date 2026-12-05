import { Extension } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { m } from "~/i18n/messages";
import { msg } from "gt-react";

export interface SlashCommandItem {
  /** The `Enter` label and the only text the filter matches against. */
  readonly label: string;
  /** Extra aliases, so `list` finds "Task list". */
  readonly keywords: ReadonlyArray<string>;
  readonly run: (editor: Editor, range: { readonly from: number; readonly to: number }) => void;
}

interface SlashState {
  /** The range covering `/query`, or null when the menu is closed. */
  readonly query: { readonly from: number; readonly to: number; readonly text: string } | null;
  readonly index: number;
}

const SLASH_KEY = new PluginKey<SlashState>("linxSlashCommand");
const SLASH_PATTERN = /^\/([^\s/]*)$/u;

export function slashCommandItems(): ReadonlyArray<SlashCommandItem> {
  const deleteQuery = (editor: Editor, range: { from: number; to: number }) =>
    editor.chain().focus().deleteRange(range).run();
  return [
    {
      label: m(msg("Heading 1")),
      keywords: ["h1", "title"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().setHeading({ level: 1 }).run();
      },
    },
    {
      label: m(msg("Heading 2")),
      keywords: ["h2"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().setHeading({ level: 2 }).run();
      },
    },
    {
      label: m(msg("Heading 3")),
      keywords: ["h3"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().setHeading({ level: 3 }).run();
      },
    },
    {
      label: m(msg("Bullet list")),
      keywords: ["ul", "unordered", "list"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().toggleBulletList().run();
      },
    },
    {
      label: m(msg("Numbered list")),
      keywords: ["ol", "ordered", "list"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().toggleOrderedList().run();
      },
    },
    {
      label: m(msg("Task list")),
      keywords: ["todo", "checkbox", "list"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().toggleTaskList().run();
      },
    },
    {
      label: m(msg("Quote")),
      keywords: ["blockquote"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().toggleBlockquote().run();
      },
    },
    {
      label: m(msg("Code block")),
      keywords: ["pre", "fence"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().toggleCodeBlock().run();
      },
    },
    {
      label: m(msg("Table")),
      keywords: ["grid", "gfm"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        const cell = { type: "linxTableCell", content: [{ type: "paragraph" }] };
        editor
          .chain()
          .focus()
          .insertContent({
            type: "linxTable",
            attrs: { align: ["none", "none", "none"] },
            content: Array.from({ length: 3 }, () => ({
              type: "linxTableRow",
              content: Array.from({ length: 3 }, () => cell),
            })),
          })
          .run();
      },
    },
    {
      label: m(msg("Callout")),
      keywords: ["note", "tip"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor
          .chain()
          .focus()
          .insertContent({
            type: "callout",
            attrs: { calloutType: "note", title: "", fold: "" },
            content: [{ type: "paragraph" }],
          })
          .run();
      },
    },
    {
      label: m(msg("Mermaid diagram")),
      keywords: ["chart", "graph"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor
          .chain()
          .focus()
          .insertContent({ type: "mermaid", attrs: { code: "" } })
          .run();
      },
    },
    {
      label: m(msg("Divider")),
      keywords: ["hr", "rule", "separator"],
      run: (editor, range) => {
        deleteQuery(editor, range);
        editor.chain().focus().setHorizontalRule().run();
      },
    },
  ];
}

export function filterSlashItems(
  items: ReadonlyArray<SlashCommandItem>,
  query: string,
): ReadonlyArray<SlashCommandItem> {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return items;
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(needle) ||
      item.keywords.some((keyword) => keyword.includes(needle)),
  );
}

/**
 * A `/` block menu built from `@tiptap/pm` alone. `@tiptap/suggestion` would add a dependency
 * and its own keyboard plumbing, which the wiki-link plugin already shows is unnecessary here.
 */
export const SlashCommandExtension = Extension.create<{
  /** Read at command time so the menu never holds a stale editor. */
  readonly getItems?: () => ReadonlyArray<SlashCommandItem>;
}>({
  name: "linxSlashCommand",

  addProseMirrorPlugins() {
    const editor = this.editor;
    const items = () => this.options.getItems?.() ?? slashCommandItems();

    const close = () => {
      const state = SLASH_KEY.getState(editor.state);
      if (state?.query == null) return false;
      const tr = editor.state.tr.setMeta(SLASH_KEY, { type: "close" });
      editor.view.dispatch(tr);
      return true;
    };

    return [
      new Plugin<SlashState>({
        key: SLASH_KEY,
        state: {
          init: () => ({ query: null, index: 0 }),
          apply: (tr, value) => {
            const meta = tr.getMeta(SLASH_KEY) as
              | { type: "close" }
              | { type: "move"; delta: number }
              | undefined;
            if (meta?.type === "close") return { query: null, index: 0 };
            if (meta?.type === "move") {
              return { ...value, index: Math.max(0, value.index + meta.delta) };
            }
            const { selection } = tr;
            if (!selection.empty) return value.query === null ? value : { query: null, index: 0 };
            // A slash inside an existing paragraph would rewrite that text on Enter; the menu
            // belongs to an empty block only.
            const { $from } = selection;
            if ($from.parent.content.size > 0) {
              return value.query === null ? value : { query: null, index: 0 };
            }
            const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
            const match = SLASH_PATTERN.exec(before);
            if (match === null) return value.query === null ? value : { query: null, index: 0 };
            const text = match[1] ?? "";
            const from = $from.start() + (before.length - match[0].length);
            const to = $from.pos;
            const sameQuery =
              value.query !== null && value.query.text === text && value.query.from === from;
            return { query: { from, to, text }, index: sameQuery ? value.index : 0 };
          },
        },
        props: {
          decorations: (state) => {
            if (!editor.isEditable) return null;
            const decorations: Decoration[] = [];
            const slash = SLASH_KEY.getState(state);
            if (slash?.query != null && !editor.view.composing) {
              const matches = filterSlashItems(items(), slash.query.text);
              if (matches.length > 0) {
                const selected = Math.min(slash.index, matches.length - 1);
                const dom = document.createElement("div");
                dom.className = "linx-md-slash-menu";
                dom.contentEditable = "false";
                for (const [index, item] of matches.entries()) {
                  const row = document.createElement("button");
                  row.type = "button";
                  row.textContent = item.label;
                  row.dataset.linxSlashIndex = String(index);
                  if (index === selected) row.dataset.selected = "true";
                  row.addEventListener("mousedown", (event) => {
                    event.preventDefault();
                    const current = SLASH_KEY.getState(editor.state)?.query;
                    if (current == null) return;
                    item.run(editor, current);
                  });
                  dom.append(row);
                }
                try {
                  const coords = editor.view.coordsAtPos(slash.query.from);
                  dom.style.position = "fixed";
                  dom.style.left = `${coords.left}px`;
                  dom.style.top = `${coords.bottom + 4}px`;
                } catch {
                  // The view can be between mounts; the inline fallback still works.
                }
                decorations.push(Decoration.widget(slash.query.to, dom, { side: 1 }));
              }
            }
            // The empty-paragraph hint is a decoration, never document text, so the file's
            // bytes stay identical until the user actually types.
            if (state.selection.empty) {
              const { $from } = state.selection;
              const parent = $from.parent;
              if (parent.type.name === "paragraph" && parent.content.size === 0) {
                decorations.push(
                  Decoration.node($from.before($from.depth), $from.after($from.depth), {
                    class: "linx-md-empty-placeholder",
                    "data-placeholder": m(msg("Type / for commands, [[ to link a doc...")),
                  }),
                );
              }
            }
            return DecorationSet.create(state.doc, decorations);
          },
          handleKeyDown: (view, event) => {
            // Composition owns the keyboard; the menu must never intercept an IME candidate.
            if (view.composing || event.isComposing) return false;
            const slash = SLASH_KEY.getState(editor.state);
            if (slash?.query == null) return false;
            const matches = filterSlashItems(items(), slash.query.text);
            if (matches.length === 0) return false;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const delta = event.key === "ArrowDown" ? 1 : -1;
              const next = (slash.index + delta + matches.length) % matches.length;
              editor.view.dispatch(
                editor.state.tr.setMeta(SLASH_KEY, { type: "move", delta: next - slash.index }),
              );
              return true;
            }
            if (event.key === "Enter") {
              event.preventDefault();
              const chosen = matches[Math.min(slash.index, matches.length - 1)];
              if (chosen !== undefined) chosen.run(editor, slash.query);
              return true;
            }
            if (event.key === "Escape") {
              // Consume the event: an Escape meant for the menu must never also close the
              // annotation overlay behind it.
              event.preventDefault();
              close();
              return true;
            }
            return false;
          },
        },
      }),
    ];
  },
});
