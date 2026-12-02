import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";

/** GFM task lists; checked state reaches the source through the shared single-character edit. */
export const MarkdownTaskList = TaskList;

export const MarkdownTaskItem = TaskItem.configure({ nested: true });
