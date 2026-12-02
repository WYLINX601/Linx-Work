import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";

/** GFM task lists; checked state reaches the source through the shared single-character edit. */
export const MarkdownTaskList = TaskList;

function isPlainItem(node: { readonly attrs: Readonly<Record<string, unknown>> }): boolean {
  // A mixed list stores its plain items as task items without a checkbox.
  return node.attrs.taskMarker === false || node.attrs.taskMarker === null;
}

/**
 * A list that mixes plain and task items is modelled as one task list, so a plain
 * item still needs a marker: without it the checkbox ordinal would count the plain
 * item and toggle the wrong source line. `sourceMarker` keeps the item's original
 * delimiter (`*`, `-`, `+`, `1.`) through a full-list rewrite.
 */
export const MarkdownTaskItem = TaskItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      taskMarker: {
        default: true,
        parseHTML: () => true,
        renderHTML: () => ({}),
      },
      sourceMarker: {
        default: null,
        parseHTML: () => null,
        renderHTML: () => ({}),
      },
    };
  },

  addNodeView() {
    const parent = this.parent?.();
    if (parent === undefined || parent === null) return null;
    return (props: Parameters<typeof parent>[0]) => {
      const view = parent(props);
      // The stock node view always mounts a checkbox label; a plain item in a
      // mixed list must render like ordinary list content instead.
      if (isPlainItem(props.node)) view.dom.querySelector("label")?.remove();
      return view;
    };
  },
}).configure({ nested: true });
