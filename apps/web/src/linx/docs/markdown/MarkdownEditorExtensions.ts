import type { Extension, Extensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

import { CalloutNode } from "./nodes/CalloutNode";
import { FencedCodeBlock } from "./nodes/FencedCodeBlock";
import { FootnoteDefinitionNode, FootnoteReferenceNode } from "./nodes/FootnoteNode";
import { FrontmatterNode } from "./nodes/FrontmatterNode";
import { LinxTable, LinxTableCell, LinxTableRow } from "./nodes/GfmTable";
import { HighlightMark } from "./nodes/HighlightMark";
import { HtmlCommentNode } from "./nodes/HtmlCommentNode";
import { MarkdownBlockIdentity } from "./nodes/MarkdownBlockIdentity";
import { MarkdownImageNode, type MarkdownImageContext } from "./nodes/MarkdownImageNode";
import { MarkdownTaskItem, MarkdownTaskList } from "./nodes/MarkdownTaskListSupport";
import { MermaidNode } from "./nodes/MermaidNode";
import { ObsidianCommentNode } from "./nodes/ObsidianCommentNode";
import { OpaqueBlockNode } from "./nodes/OpaqueBlockNode";
import { ProtectedBlockNode } from "./nodes/ProtectedBlockNode";
import { ReferenceLinkNode } from "./nodes/ReferenceLinkNode";
import { WikiLinkNode } from "./nodes/WikiLinkNode";
import { MarkdownReadonlyBlockGuard } from "./MarkdownReadonlyBlockGuard";
import { SlashCommandExtension } from "./SlashCommandExtension";

export interface MarkdownEditorExtensionOptions {
  /** Stage 3 annotation surfaces append their plugins here. */
  readonly extraExtensions?: ReadonlyArray<Extension>;
  /** The document's workspace identity, so relative images resolve through signed asset URLs. */
  readonly imageContext?: MarkdownImageContext | null;
  readonly onOpenWikiLink?: ((target: string) => void) | null;
  readonly getWikiSuggestions?: (() => ReadonlyArray<string>) | null;
  readonly getWikiHeadings?: (() => ReadonlyArray<string>) | null;
  /** The document's relative path, so `[[path#` only offers its own headings for itself. */
  readonly getWikiCurrentPath?: (() => string | null) | null;
  readonly getFrontmatterDocKey?: (() => string) | null;
  readonly onOpenFrontmatterUrl?: ((url: string) => void) | null;
  readonly onOpenFrontmatterRelativePath?: ((path: string) => void) | null;
  readonly registerFrontmatterFlushHandler?: ((flush: () => boolean) => () => void) | null;
}

export function createMarkdownEditorExtensions(
  options: MarkdownEditorExtensionOptions = {},
): Extensions {
  return [
    StarterKit.configure({
      codeBlock: false,
      underline: false,
      trailingNode: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: false },
      heading: { levels: [1, 2, 3, 4, 5, 6] },
    }),
    FencedCodeBlock,
    MarkdownTaskList,
    MarkdownTaskItem,
    MarkdownBlockIdentity,
    MarkdownReadonlyBlockGuard,
    FrontmatterNode.configure({
      ...(options.getFrontmatterDocKey ? { getDocKey: options.getFrontmatterDocKey } : {}),
      ...(options.onOpenFrontmatterUrl ? { onOpenUrl: options.onOpenFrontmatterUrl } : {}),
      ...(options.onOpenWikiLink ? { onOpenWikiLink: options.onOpenWikiLink } : {}),
      ...(options.onOpenFrontmatterRelativePath
        ? { onOpenRelativePath: options.onOpenFrontmatterRelativePath }
        : {}),
      ...(options.registerFrontmatterFlushHandler
        ? { registerFlushHandler: options.registerFrontmatterFlushHandler }
        : {}),
    }),
    HtmlCommentNode,
    ProtectedBlockNode,
    OpaqueBlockNode,
    ObsidianCommentNode,
    WikiLinkNode.configure({
      onOpen: options.onOpenWikiLink ?? null,
      getSuggestions: options.getWikiSuggestions ?? null,
      getHeadings: options.getWikiHeadings ?? null,
      getCurrentPath: options.getWikiCurrentPath ?? null,
    }),
    ReferenceLinkNode,
    FootnoteDefinitionNode,
    FootnoteReferenceNode,
    HighlightMark,
    MermaidNode,
    CalloutNode,
    MarkdownImageNode.configure({ context: options.imageContext ?? null }),
    LinxTable,
    LinxTableRow,
    LinxTableCell,
    ...(options.extraExtensions ?? []),
    SlashCommandExtension,
  ];
}
