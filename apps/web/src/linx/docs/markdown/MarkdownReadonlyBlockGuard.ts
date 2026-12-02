import { Extension, type Editor, type JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, type Transaction } from "@tiptap/pm/state";

const READONLY_BLOCK_NODE_TYPES: ReadonlySet<string> = new Set(["protectedBlock", "opaqueBlock"]);

/**
 * A protected or opaque block is opaque to editing: its atom view cannot be rewritten from
 * inside, and it must survive on exactly its original bytes. Any transaction that deletes,
 * replaces, duplicates, or reorders one is refused before it reaches the editor state, so a
 * select-all deletion or a cross-block replacement cannot splice the block out of the source.
 */
interface ReadonlyBlockSignature {
  readonly type: string;
  readonly blockId: string | null;
  readonly raw: string;
}

let allowReadonlyBlockReset = false;

function readonlyBlockSignatures(doc: ProseMirrorNode): ReadonlyBlockSignature[] {
  const signatures: ReadonlyBlockSignature[] = [];
  doc.forEach((node) => {
    if (!READONLY_BLOCK_NODE_TYPES.has(node.type.name)) return;
    const blockId = node.attrs.blockId;
    const raw = node.attrs.raw;
    signatures.push({
      type: node.type.name,
      blockId: typeof blockId === "string" && blockId.length > 0 ? blockId : null,
      raw: typeof raw === "string" ? raw : "",
    });
  });
  return signatures;
}

function sameReadonlyBlocks(
  left: ReadonlyArray<ReadonlyBlockSignature>,
  right: ReadonlyArray<ReadonlyBlockSignature>,
): boolean {
  if (left.length !== right.length) return false;
  return left.every((signature, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      signature.type === other.type &&
      signature.blockId === other.blockId &&
      signature.raw === other.raw
    );
  });
}

/** The ProseMirror `filterTransaction` hook: one veto point for every editor transaction. */
function allowMarkdownTransaction(transaction: Transaction): boolean {
  if (!transaction.docChanged || allowReadonlyBlockReset) return true;
  return sameReadonlyBlocks(
    readonlyBlockSignatures(transaction.before),
    readonlyBlockSignatures(transaction.doc),
  );
}

/**
 * A state-level plugin, not `editorProps.filterTransaction`: `EditorState.applyTransaction`
 * runs plugin filters for every dispatched transaction, including commands invoked from
 * code and paste/drop transactions that never pass through the view's own dispatcher.
 */
export const MarkdownReadonlyBlockGuard = Extension.create({
  name: "markdownReadonlyBlockGuard",

  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (transaction) => allowMarkdownTransaction(transaction),
      }),
    ];
  },
});

/**
 * Replaces the whole editor document while deliberately bypassing the guard. Only a confirmed
 * external revision or an explicit mode switch may do this; user transactions never can.
 */
export function resetMarkdownEditorContent(
  editor: Editor | null,
  content: ReadonlyArray<JSONContent>,
): void {
  if (editor === null) return;
  allowReadonlyBlockReset = true;
  try {
    editor.commands.setContent({ type: "doc", content: [...content] }, { emitUpdate: false });
  } finally {
    allowReadonlyBlockReset = false;
  }
}
