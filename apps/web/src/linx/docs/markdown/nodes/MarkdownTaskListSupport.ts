import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";

/** GFM task lists; checked state reaches the source through the shared single-character edit. */
export const MarkdownTaskList = TaskList;

/**
 * A list that mixes plain and task items is modelled as one task list, so a plain
 * item still needs a marker: without it the checkbox ordinal would count the plain
 * item and toggle the wrong source line.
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
    };
  },
}).configure({ nested: true });
