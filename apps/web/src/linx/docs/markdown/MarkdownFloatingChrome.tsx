import type { Editor } from "@tiptap/core";
import { msg } from "gt-react";
import {
  Code2Icon,
  CopyIcon,
  EyeIcon,
  FileCode2Icon,
  FolderTree,
  Globe2,
  ListIcon,
  MessageSquare,
  MoreHorizontal,
  PlusIcon,
  TextIcon,
  WrapTextIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { m } from "~/i18n/messages";

import type { LinxDocHostActions } from "../types";
import type { DocTypographyPreferences } from "./DocTypography";
import {
  BlockStyleButtons,
  InlineMarkButtons,
  type MarkdownSurfaceMode,
  TypographyInlineControls,
  type TypographyChange,
  UndoRedoButtons,
} from "./MarkdownEditorToolbar";

export interface MarkdownOutlineEntry {
  readonly blockId: string;
  readonly level: number;
  readonly text: string;
}

export interface MarkdownFloatingChromeProps {
  readonly mode: MarkdownSurfaceMode;
  readonly editor: Editor | null;
  readonly writable: boolean;
  readonly onToggleMode: () => void;
  readonly typography: DocTypographyPreferences;
  readonly onTypographyChange: TypographyChange;
  readonly outline: ReadonlyArray<MarkdownOutlineEntry>;
  readonly onNavigateOutline: (blockId: string) => void;
  readonly relativePath: string;
  readonly hostActions: LinxDocHostActions | undefined;
  readonly hasFrontmatter: boolean;
  readonly onInsertFrontmatter: () => void;
  /** The surface reports whether it has a selection so the menu can offer the composer action. */
  readonly canAddSelectionToComposer: boolean;
  readonly onAddSelectionToComposer: (() => void) | undefined;
  readonly annotation: {
    readonly totalCount: number;
    readonly attentionCount: number;
    readonly drawerOpen: boolean;
    readonly pulseToken: number;
    readonly toggleDrawer: () => void;
  } | null;
}

/**
 * Every piece of chrome the Markdown canvas owns: the two capsules, the on-demand format bar
 * and the one `···` menu. Keeping them together is what lets the host drop its own bar.
 */
export function MarkdownFloatingChrome(props: MarkdownFloatingChromeProps) {
  const [formatBarOpen, setFormatBarOpen] = useState(false);
  const formatsAvailable = props.writable && props.mode === "wysiwyg" && props.editor !== null;

  return (
    <>
      <div
        className="pointer-events-none absolute inset-x-0 top-[10px] z-20 flex items-start justify-between px-3"
        data-testid="linx-markdown-floating-chrome"
      >
        <div className="pointer-events-auto flex flex-col gap-1.5">
          <div
            role="toolbar"
            aria-label={m(msg("Document tools"))}
            className="surface-glass flex h-8 items-center gap-0.5 rounded-full border border-border/70 px-1 shadow-sm"
          >
            {formatsAvailable ? (
              <CapsuleButton
                label={m(msg("Text formatting"))}
                pressed={formatBarOpen}
                onClick={() => setFormatBarOpen((open) => !open)}
              >
                <TextIcon className="size-3.5" />
              </CapsuleButton>
            ) : null}
            <OutlinePopover outline={props.outline} onNavigate={props.onNavigateOutline} />
            <PathPopover
              relativePath={props.relativePath}
              absolutePath={props.hostActions?.absolutePath ?? null}
              projectName={props.hostActions?.projectName ?? null}
              breadcrumbTrail={props.hostActions?.breadcrumbTrail ?? null}
              onNavigateFolder={props.hostActions?.onNavigateFolder}
            />
          </div>
          {formatsAvailable && formatBarOpen ? (
            <div
              role="toolbar"
              aria-label={m(msg("Text formatting"))}
              className="surface-glass flex h-8 items-center gap-0.5 rounded-full border border-border/70 px-1 shadow-sm"
            >
              <UndoRedoButtons editor={props.editor} disabled={!formatsAvailable} />
              <Divider />
              <InlineMarkButtons editor={props.editor} disabled={!formatsAvailable} />
              <Divider />
              <BlockStyleButtons editor={props.editor} disabled={!formatsAvailable} />
            </div>
          ) : null}
        </div>

        <div className="pointer-events-auto flex items-center gap-1.5">
          {props.mode === "source" ? <SourceEscapeCapsule onReturn={props.onToggleMode} /> : null}
          {props.annotation === null ? null : <AnnotationCapsule annotation={props.annotation} />}
          <MoreMenu {...props} />
        </div>
      </div>
    </>
  );
}

function AnnotationCapsule({
  annotation,
}: {
  readonly annotation: NonNullable<MarkdownFloatingChromeProps["annotation"]>;
}) {
  const label =
    annotation.attentionCount > 0
      ? m(
          msg("Annotations: {count}, {attention} need attention", {
            count: annotation.totalCount,
            attention: annotation.attentionCount,
          }),
        )
      : m(msg("Annotations: {count}", { count: annotation.totalCount }));
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={annotation.drawerOpen}
      data-testid="linx-markdown-annotations"
      onClick={annotation.toggleDrawer}
      className="surface-glass relative flex h-8 items-center gap-1 rounded-full border border-border/70 px-2 text-xs text-foreground transition-colors hover:bg-accent data-[active=true]:bg-accent"
      data-active={annotation.drawerOpen}
    >
      <MessageSquare className="size-3.5" />
      {/* A count of zero is noise; the icon alone means "no notes yet". */}
      {annotation.totalCount === 0 ? null : (
        <span className="tabular-nums" key={annotation.pulseToken}>
          {annotation.totalCount}
        </span>
      )}
      {annotation.attentionCount > 0 ? (
        <span
          aria-hidden
          className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-popover"
        />
      ) : null}
    </button>
  );
}

function CapsuleButton({
  label,
  pressed,
  onClick,
  children,
}: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant={pressed === true ? "secondary" : "ghost"}
            aria-label={label}
            aria-pressed={pressed}
            onClick={onClick}
          >
            {children}
          </Button>
        }
      />
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

function Divider() {
  return <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />;
}

function OutlinePopover({
  outline,
  onNavigate,
}: {
  readonly outline: ReadonlyArray<MarkdownOutlineEntry>;
  readonly onNavigate: (blockId: string) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button type="button" size="icon-sm-pill" variant="ghost" aria-label={m(msg("Outline"))}>
            <ListIcon className="size-3.5" />
          </Button>
        }
      />
      <PopoverPopup side="bottom" align="start" width="sm" padding="compact">
        {outline.length === 0 ? (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">{m(msg("No headings yet."))}</p>
        ) : (
          <ScrollArea className="max-h-72" hideScrollbars>
            <ul className="flex flex-col">
              {outline.map((entry) => (
                <li key={entry.blockId}>
                  <button
                    type="button"
                    onClick={() => onNavigate(entry.blockId)}
                    className="block w-full truncate rounded-sm px-2 py-1 text-left text-xs text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
                    style={{ paddingInlineStart: `${8 + Math.min(entry.level - 1, 3) * 12}px` }}
                  >
                    {entry.text}
                  </button>
                </li>
              ))}
            </ul>
          </ScrollArea>
        )}
      </PopoverPopup>
    </Popover>
  );
}

function PathPopover({
  relativePath,
  absolutePath,
  projectName,
  breadcrumbTrail,
  onNavigateFolder,
}: {
  readonly relativePath: string;
  readonly absolutePath: string | null;
  readonly projectName: string | null;
  readonly breadcrumbTrail: string | null;
  readonly onNavigateFolder: ((relativeDir: string) => void) | undefined;
}) {
  const folder = breadcrumbTrail === null ? null : topFolderOf(breadcrumbTrail);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={m(msg("Document path"))}
          >
            <FolderTree className="size-3.5" />
          </Button>
        }
      />
      <PopoverPopup side="bottom" align="start" width="md" padding="compact">
        <div className="flex flex-col gap-2 px-2 py-1.5 text-xs">
          {projectName === null ? null : <p className="text-muted-foreground">{projectName}</p>}
          <p className="break-all text-foreground">{relativePath}</p>
          {absolutePath === null ? null : (
            <p className="break-all text-muted-foreground">{absolutePath}</p>
          )}
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => void navigator.clipboard?.writeText(relativePath)}
            >
              {m(msg("Copy relative path"))}
            </Button>
            {absolutePath === null ? null : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void navigator.clipboard?.writeText(absolutePath)}
              >
                {m(msg("Copy absolute path"))}
              </Button>
            )}
            {folder === null || onNavigateFolder === undefined ? null : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => onNavigateFolder(folder)}
              >
                {m(msg("Show in folder"))}
              </Button>
            )}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function SourceEscapeCapsule({ onReturn }: { readonly onReturn: () => void }) {
  return (
    <button
      type="button"
      onClick={onReturn}
      data-testid="linx-markdown-source-escape"
      className="surface-glass flex h-8 items-center gap-1.5 rounded-full border border-linx-accent/40 bg-linx-accent/12 px-2.5 text-xs font-medium text-linx-accent transition-colors hover:bg-linx-accent/20"
    >
      <Code2Icon className="size-3.5" />
      {m(msg("Source view · Return to editor"))}
    </button>
  );
}

function MoreMenu(props: MarkdownFloatingChromeProps) {
  const host = props.hostActions;
  const canInsertFrontmatter = props.writable && props.mode === "wysiwyg" && !props.hasFrontmatter;
  const externalEditor = host?.renderOpenInPicker === undefined ? null : host.renderOpenInPicker();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="glass"
            aria-label={m(msg("More document actions"))}
            data-testid="linx-markdown-more"
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        }
      />
      <MenuPopup align="end" className="w-[244px]">
        <MenuItem
          onClick={props.onToggleMode}
          data-testid="linx-markdown-mode-toggle"
          aria-pressed={props.mode === "source"}
        >
          {props.mode === "source" ? (
            <EyeIcon className="size-3.5" />
          ) : (
            <FileCode2Icon className="size-3.5" />
          )}
          {props.mode === "source"
            ? m(msg("Return to editor"))
            : m(msg("Switch to Markdown source"))}
          <MenuShortcut>{shortcutLabel()}</MenuShortcut>
        </MenuItem>
        {canInsertFrontmatter ? (
          <MenuItem onClick={props.onInsertFrontmatter} data-testid="linx-markdown-add-frontmatter">
            <PlusIcon className="size-3.5" />
            {m(msg("Add document properties"))}
          </MenuItem>
        ) : null}
        {props.canAddSelectionToComposer && props.onAddSelectionToComposer !== undefined ? (
          <MenuItem onClick={props.onAddSelectionToComposer}>
            <MessageSquare className="size-3.5" />
            {m(msg("Add selection to composer"))}
          </MenuItem>
        ) : null}
        {host?.onCopyContents === undefined ? null : (
          <MenuItem onClick={() => host.onCopyContents?.(fullTextOf(props.editor))}>
            <CopyIcon className="size-3.5" />
            {m(msg("Copy contents"))}
          </MenuItem>
        )}
        {externalEditor === null ? null : (
          <div className="px-1 py-1" data-testid="linx-markdown-external-editor">
            {externalEditor}
          </div>
        )}
        {host?.onToggleExplorer === undefined ? null : (
          <MenuItem onClick={host.onToggleExplorer}>
            <FolderTree className="size-3.5" />
            {host.explorerOpen ? m(msg("Hide file explorer")) : m(msg("Show file explorer"))}
          </MenuItem>
        )}
        {host?.canOpenInBrowser === true && host.onOpenInBrowser !== undefined ? (
          <MenuItem onClick={host.onOpenInBrowser}>
            <Globe2 className="size-3.5" />
            {m(msg("Open file in preview browser"))}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        <div className="px-1 py-1.5">
          <p className="mb-1.5 flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <WrapTextIcon className="size-3" />
            {m(msg("Reading typography"))}
          </p>
          <TypographyInlineControls
            typography={props.typography}
            onChange={props.onTypographyChange}
          />
        </div>
      </MenuPopup>
    </Menu>
  );
}

/** The host's absolute path is the only single source of the full file text on demand. */
function fullTextOf(editor: Editor | null): string {
  return editor?.getText({ blockSeparator: "\n" }) ?? "";
}

function shortcutLabel(): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.platform)
    ? "⌘⇧M"
    : "Ctrl+Shift+M";
}

function topFolderOf(trail: string): string | null {
  const cleaned = trail.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (cleaned.length === 0) return null;
  const segments = cleaned.split("/");
  segments.pop();
  return segments.length === 0 ? null : segments.join("/");
}
