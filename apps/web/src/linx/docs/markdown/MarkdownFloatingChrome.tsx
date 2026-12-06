import type { Editor } from "@tiptap/core";
import { msg } from "gt-react";
import {
  CheckIcon,
  Code2Icon,
  CopyIcon,
  EyeIcon,
  FileCode2Icon,
  FileText,
  FolderOpen,
  FolderTree,
  Globe2,
  Link2Icon,
  ListIcon,
  MessageSquare,
  MoreHorizontal,
  SendIcon,
  TableProperties,
  TextIcon,
  WrapTextIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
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

  const host = props.hostActions;

  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-[10px] z-20 flex flex-col items-end gap-1.5 px-3"
      data-testid="linx-markdown-floating-chrome"
    >
      <div className="pointer-events-auto flex max-w-full items-center gap-1.5">
        {props.mode === "source" ? <SourceEscapeCapsule onReturn={props.onToggleMode} /> : null}
        <div
          role="toolbar"
          aria-label={m(msg("Document tools"))}
          className="surface-glass flex h-8 w-fit items-center gap-0.5 rounded-full border border-border/70 px-1 shadow-sm"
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
          {host?.onToggleExplorer === undefined ? null : (
            <CapsuleButton
              label={
                host.explorerOpen ? m(msg("Hide file explorer")) : m(msg("Show file explorer"))
              }
              pressed={host.explorerOpen === true}
              onClick={host.onToggleExplorer}
            >
              <FolderTree className="size-3.5" />
            </CapsuleButton>
          )}
          <Divider />
          {props.annotation === null ? null : (
            <AnnotationCapsuleButton annotation={props.annotation} />
          )}
          <MoreMenu {...props} />
        </div>
      </div>
      {formatsAvailable && formatBarOpen ? (
        <div
          role="toolbar"
          aria-label={m(msg("Text formatting"))}
          className="pointer-events-auto surface-glass flex h-8 w-fit max-w-full items-center gap-0.5 overflow-x-auto rounded-full border border-border/70 px-1 shadow-sm [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <UndoRedoButtons editor={props.editor} disabled={!formatsAvailable} />
          <Divider />
          <InlineMarkButtons editor={props.editor} disabled={!formatsAvailable} />
          <Divider />
          <BlockStyleButtons editor={props.editor} disabled={!formatsAvailable} />
        </div>
      ) : null}
    </div>
  );
}

function AnnotationCapsuleButton({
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
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-expanded={annotation.drawerOpen}
            data-testid="linx-markdown-annotations"
            onClick={annotation.toggleDrawer}
            className={
              annotation.totalCount === 0
                ? "relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none data-[active=true]:bg-accent"
                : "relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full px-2 text-xs text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none data-[active=true]:bg-accent"
            }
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
                className="absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-2 ring-popover"
              />
            ) : null}
          </button>
        }
      />
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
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
      <PopoverPopup side="bottom" align="end" width="sm" padding="compact">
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

function MoreIconButton({
  label,
  tooltip,
  shortcut,
  disabled,
  pressed,
  testId,
  onClick,
  children,
}: {
  readonly label: string;
  readonly tooltip?: string;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly pressed?: boolean;
  readonly testId?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex">
            <Button
              type="button"
              size="icon-sm"
              variant={pressed === true ? "secondary" : "ghost"}
              aria-label={label}
              aria-pressed={pressed}
              data-testid={testId}
              disabled={disabled}
              onClick={onClick}
            >
              {children}
              <span className="sr-only">{label}</span>
            </Button>
          </span>
        }
      />
      <TooltipPopup side="top">
        <span className="inline-flex items-center gap-1.5">
          <span>{tooltip ?? label}</span>
          {shortcut === undefined ? null : (
            <kbd className="font-mono text-2xs opacity-70">{shortcut}</kbd>
          )}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

function MoreMenu(props: MarkdownFloatingChromeProps) {
  const [open, setOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"contents" | "relative" | "absolute" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the transient copy-feedback timer on unmount.
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const flashCopied = (key: "contents" | "relative" | "absolute") => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1500);
  };

  const host = props.hostActions;
  const canInsertFrontmatter = props.writable && props.mode === "wysiwyg" && !props.hasFrontmatter;
  const canAddSelection =
    props.canAddSelectionToComposer && props.onAddSelectionToComposer !== undefined;
  const externalEditor = host?.renderOpenInPicker === undefined ? null : host.renderOpenInPicker();
  const absolutePath = host?.absolutePath ?? null;
  const projectName = host?.projectName ?? null;
  const breadcrumbTrail = host?.breadcrumbTrail ?? null;
  const folder = breadcrumbTrail === null ? null : topFolderOf(breadcrumbTrail);

  const frontmatterTooltip = canInsertFrontmatter
    ? m(msg("Add document properties"))
    : props.hasFrontmatter
      ? m(msg("Document properties already added"))
      : m(msg("Available in editable view"));
  const selectionTooltip = canAddSelection
    ? m(msg("Add selection to composer"))
    : m(msg("Select text to add to conversation"));
  const modeLabel =
    props.mode === "source" ? m(msg("Return to editor")) : m(msg("Switch to Markdown source"));

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={m(msg("More document actions"))}
            data-testid="linx-markdown-more"
          >
            <MoreHorizontal className="size-3.5" />
          </Button>
        }
      />
      <MenuPopup align="end" className="w-[252px]">
        <div
          role="toolbar"
          aria-label={m(msg("Quick document actions"))}
          className="flex items-center justify-between gap-1 px-1 py-1"
        >
          <MoreIconButton
            label={modeLabel}
            shortcut={shortcutLabel()}
            pressed={props.mode === "source"}
            testId="linx-markdown-mode-toggle"
            onClick={() => {
              props.onToggleMode();
              setOpen(false);
            }}
          >
            {props.mode === "source" ? (
              <EyeIcon className="size-3.5" />
            ) : (
              <FileCode2Icon className="size-3.5" />
            )}
          </MoreIconButton>
          <MoreIconButton
            label={m(msg("Add document properties"))}
            tooltip={frontmatterTooltip}
            disabled={!canInsertFrontmatter}
            testId="linx-markdown-add-frontmatter"
            onClick={() => {
              props.onInsertFrontmatter();
              setOpen(false);
            }}
          >
            <TableProperties className="size-3.5" />
          </MoreIconButton>
          <MoreIconButton
            label={m(msg("Add selection to composer"))}
            tooltip={selectionTooltip}
            disabled={!canAddSelection}
            onClick={() => {
              props.onAddSelectionToComposer?.();
              setOpen(false);
            }}
          >
            <SendIcon className="size-3.5" />
          </MoreIconButton>
          <MoreIconButton
            label={m(msg("Copy contents"))}
            tooltip={copiedKey === "contents" ? m(msg("Copied")) : m(msg("Copy contents"))}
            disabled={host?.onCopyContents === undefined}
            onClick={() => {
              host?.onCopyContents?.(fullTextOf(props.editor));
              flashCopied("contents");
            }}
          >
            {copiedKey === "contents" ? (
              <CheckIcon className="size-3.5 text-success" />
            ) : (
              <CopyIcon className="size-3.5" />
            )}
          </MoreIconButton>
          {externalEditor === null ? null : (
            <div
              className="flex shrink-0 items-center [&_button]:border-transparent [&_button]:bg-transparent [&_button]:shadow-none [&_button]:hover:bg-accent"
              data-testid="linx-markdown-external-editor"
            >
              {externalEditor}
            </div>
          )}
        </div>

        <MenuSeparator />

        <div
          aria-label={m(msg("Document path"))}
          className="flex items-center gap-1.5 px-1.5 py-1.5"
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                  <FileText className="size-3.5 shrink-0 opacity-75" />
                  <span className="truncate font-mono text-2xs">{props.relativePath}</span>
                </div>
              }
            />
            <TooltipPopup side="left" className="max-w-72">
              <div className="flex flex-col gap-0.5 text-2xs">
                {projectName === null ? null : (
                  <span className="text-muted-foreground">{projectName}</span>
                )}
                <span className="break-all font-mono">{props.relativePath}</span>
                {absolutePath === null ? null : (
                  <span className="break-all font-mono opacity-75">{absolutePath}</span>
                )}
              </div>
            </TooltipPopup>
          </Tooltip>
          <div className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={m(msg("Copy relative path"))}
                    onClick={() => {
                      void navigator.clipboard?.writeText(props.relativePath);
                      flashCopied("relative");
                    }}
                  >
                    {copiedKey === "relative" ? (
                      <CheckIcon className="size-3 text-success" />
                    ) : (
                      <CopyIcon className="size-3" />
                    )}
                  </Button>
                }
              />
              <TooltipPopup side="top">
                {copiedKey === "relative" ? m(msg("Copied")) : m(msg("Copy relative path"))}
              </TooltipPopup>
            </Tooltip>
            {absolutePath === null ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={m(msg("Copy absolute path"))}
                      onClick={() => {
                        void navigator.clipboard?.writeText(absolutePath);
                        flashCopied("absolute");
                      }}
                    >
                      {copiedKey === "absolute" ? (
                        <CheckIcon className="size-3 text-success" />
                      ) : (
                        <Link2Icon className="size-3" />
                      )}
                    </Button>
                  }
                />
                <TooltipPopup side="top">
                  {copiedKey === "absolute" ? m(msg("Copied")) : m(msg("Copy absolute path"))}
                </TooltipPopup>
              </Tooltip>
            )}
            {folder === null || host?.onNavigateFolder === undefined ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={m(msg("Show in folder"))}
                      onClick={() => {
                        host.onNavigateFolder?.(folder);
                        setOpen(false);
                      }}
                    >
                      <FolderOpen className="size-3" />
                    </Button>
                  }
                />
                <TooltipPopup side="top">{m(msg("Show in folder"))}</TooltipPopup>
              </Tooltip>
            )}
            {host?.canOpenInBrowser === true && host.onOpenInBrowser !== undefined ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={m(msg("Open file in preview browser"))}
                      onClick={() => {
                        host.onOpenInBrowser?.();
                        setOpen(false);
                      }}
                    >
                      <Globe2 className="size-3" />
                    </Button>
                  }
                />
                <TooltipPopup side="top">{m(msg("Open file in preview browser"))}</TooltipPopup>
              </Tooltip>
            ) : null}
          </div>
        </div>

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
