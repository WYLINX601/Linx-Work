import type { Editor } from "@tiptap/core";
import { msg } from "gt-react";
import {
  Bold,
  Code,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  Quote,
  Redo2,
  Settings2,
  Strikethrough,
  Undo2,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useEditorState } from "@tiptap/react";

import {
  clampDocTypography,
  DOC_FONT_SIZE_RANGE,
  DOC_LINE_HEIGHT_RANGE,
  DOC_SCALE_RANGE,
  DOC_TYPOGRAPHY_DEFAULTS,
  type DocTypographyPreferences,
} from "./DocTypography";
import type { MarkdownSelectionSnapshot } from "./MarkdownSelectionContext";

export type MarkdownSurfaceMode = "wysiwyg" | "source";

export interface MarkdownEditorToolbarProps {
  readonly mode: MarkdownSurfaceMode;
  readonly onToggleMode?: (() => void) | undefined;
  readonly editor: Editor | null;
  readonly editable: boolean;
  readonly typography: DocTypographyPreferences;
  readonly onTypographyChange: (
    preferences:
      | DocTypographyPreferences
      | ((current: DocTypographyPreferences) => DocTypographyPreferences),
  ) => void;
  readonly selection: MarkdownSelectionSnapshot | null;
  readonly onAddSelectionToComposer?: (() => void) | undefined;
  readonly outline?: ReadonlyArray<{
    readonly blockId: string;
    readonly level: number;
    readonly text: string;
  }>;
  readonly onNavigateOutline?: ((blockId: string) => void) | undefined;
}

interface EditorFlags {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly bulletList: boolean;
  readonly orderedList: boolean;
  readonly taskList: boolean;
  readonly blockquote: boolean;
  readonly codeBlock: boolean;
  readonly paragraph: boolean;
  readonly heading: number | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

const EMPTY_FLAGS: EditorFlags = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  codeBlock: false,
  paragraph: false,
  heading: null,
  canUndo: false,
  canRedo: false,
};

function selectFlags(editor: Editor | null): EditorFlags {
  if (editor === null) return EMPTY_FLAGS;
  const heading = ([1, 2, 3, 4, 5, 6] as const).find((level) =>
    editor.isActive("heading", { level }),
  );
  return {
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    strike: editor.isActive("strike"),
    code: editor.isActive("code"),
    bulletList: editor.isActive("bulletList"),
    orderedList: editor.isActive("orderedList"),
    taskList: editor.isActive("taskList"),
    blockquote: editor.isActive("blockquote"),
    codeBlock: editor.isActive("codeBlock"),
    paragraph: editor.isActive("paragraph"),
    heading: heading ?? null,
    canUndo: editor.can().undo(),
    canRedo: editor.can().redo(),
  };
}

export function MarkdownEditorToolbar({
  mode,
  onToggleMode,
  editor,
  editable,
  typography,
  onTypographyChange,
  selection,
  onAddSelectionToComposer,
  outline,
  onNavigateOutline,
}: MarkdownEditorToolbarProps) {
  const [typographyOpen, setTypographyOpen] = useState(false);
  const flags =
    useEditorState({ editor, selector: (context) => selectFlags(context.editor) }) ?? EMPTY_FLAGS;
  const disabled = !editable || mode !== "wysiwyg" || editor === null;

  const setHeading = (value: string) => {
    if (editor === null) return;
    if (value === "paragraph") {
      editor.chain().focus().setParagraph().run();
      return;
    }
    const level = Number(value) as 1 | 2 | 3 | 4 | 5 | 6;
    editor.chain().focus().setHeading({ level }).run();
  };

  return (
    <div
      className="flex flex-wrap items-center gap-1 border-b border-border bg-background/95 px-2 py-1"
      data-testid="linx-markdown-toolbar"
    >
      <ToolbarButton
        label={m(msg("Undo"))}
        disabled={disabled || !flags.canUndo}
        onClick={() => editor?.chain().focus().undo().run()}
      >
        <Undo2 />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Redo"))}
        disabled={disabled || !flags.canRedo}
        onClick={() => editor?.chain().focus().redo().run()}
      >
        <Redo2 />
      </ToolbarButton>
      <Separator />
      <ToolbarButton
        label={m(msg("Bold"))}
        pressed={flags.bold}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleBold().run()}
      >
        <Bold />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Italic"))}
        pressed={flags.italic}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleItalic().run()}
      >
        <Italic />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Strikethrough"))}
        pressed={flags.strike}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleStrike().run()}
      >
        <Strikethrough />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Inline code"))}
        pressed={flags.code}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleCode().run()}
      >
        <Code />
      </ToolbarButton>
      <Separator />
      <select
        className="h-7 rounded-md border border-border bg-background px-1.5 text-xs text-foreground outline-none disabled:opacity-50"
        aria-label={m(msg("Block style"))}
        disabled={disabled}
        value={flags.heading === null ? "paragraph" : String(flags.heading)}
        onChange={(event) => setHeading(event.target.value)}
      >
        <option value="paragraph">{m(msg("Paragraph"))}</option>
        {[1, 2, 3, 4, 5, 6].map((level) => (
          <option key={level} value={String(level)}>
            {`H${level}`}
          </option>
        ))}
      </select>
      <Separator />
      <ToolbarButton
        label={m(msg("Bulleted list"))}
        pressed={flags.bulletList}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleBulletList().run()}
      >
        <List />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Numbered list"))}
        pressed={flags.orderedList}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleOrderedList().run()}
      >
        <ListOrdered />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Task list"))}
        pressed={flags.taskList}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleTaskList().run()}
      >
        <ListChecks />
      </ToolbarButton>
      <ToolbarButton
        label={m(msg("Blockquote"))}
        pressed={flags.blockquote}
        disabled={disabled}
        onClick={() => editor?.chain().focus().toggleBlockquote().run()}
      >
        <Quote />
      </ToolbarButton>
      {outline === undefined || outline.length === 0 || onNavigateOutline === undefined ? null : (
        <>
          <Separator />
          <select
            className="h-7 max-w-40 rounded-md border border-border bg-background px-1.5 text-xs text-foreground outline-none"
            aria-label={m(msg("Outline"))}
            value=""
            onChange={(event) => {
              if (event.target.value.length > 0) onNavigateOutline(event.target.value);
            }}
          >
            <option value="">{m(msg("Outline"))}</option>
            {outline.map((heading) => (
              <option key={heading.blockId} value={heading.blockId}>
                {`${"  ".repeat(Math.min(heading.level - 1, 3))}${heading.text}`}
              </option>
            ))}
          </select>
        </>
      )}
      <Separator />
      <ToolbarButton
        label={m(msg("Typography"))}
        pressed={typographyOpen}
        disabled={false}
        onClick={() => setTypographyOpen((open) => !open)}
      >
        <Settings2 />
      </ToolbarButton>
      {selection === null || onAddSelectionToComposer === undefined ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-1"
          data-testid="linx-markdown-add-selection"
          onClick={onAddSelectionToComposer}
        >
          {m(msg("Add selection to composer"))}
        </Button>
      )}
      <div className="ml-auto flex items-center gap-1">
        <span className="hidden text-2xs text-muted-foreground sm:inline">
          {selection === null ? "" : selection.rangeLabel}
        </span>
        {onToggleMode === undefined ? null : (
          <Button
            type="button"
            size="sm"
            variant={mode === "source" ? "secondary" : "outline"}
            data-testid="linx-markdown-mode-toggle"
            aria-pressed={mode === "source"}
            onClick={onToggleMode}
          >
            {mode === "source" ? "WYSIWYG" : "</>"}
          </Button>
        )}
      </div>
      {typographyOpen ? (
        <TypographyPanel
          typography={typography}
          onChange={onTypographyChange}
          onReset={() => onTypographyChange(clampDocTypography(DOC_TYPOGRAPHY_DEFAULTS))}
        />
      ) : null}
    </div>
  );
}

function ToolbarButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Button
      type="button"
      size="icon-xs"
      variant={pressed === true ? "secondary" : "ghost"}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function Separator() {
  return <span aria-hidden className="mx-0.5 h-5 w-px bg-border" />;
}

function TypographyPanel({
  typography,
  onChange,
  onReset,
}: {
  readonly typography: DocTypographyPreferences;
  readonly onChange: MarkdownEditorToolbarProps["onTypographyChange"];
  readonly onReset: () => void;
}) {
  const update = (patch: Partial<DocTypographyPreferences>) =>
    onChange((current) => clampDocTypography({ ...current, ...patch }));

  return (
    <div
      className="basis-full rounded-md border border-border bg-muted/30 px-3 py-2"
      data-testid="linx-markdown-typography"
    >
      <div className="grid gap-2 sm:grid-cols-3">
        <RangeControl
          label={m(msg("Font size"))}
          value={typography.fontSize}
          min={DOC_FONT_SIZE_RANGE.min}
          max={DOC_FONT_SIZE_RANGE.max}
          step={1}
          suffix="px"
          onChange={(fontSize) => update({ fontSize })}
        />
        <RangeControl
          label={m(msg("Heading scale"))}
          value={typography.scale}
          min={DOC_SCALE_RANGE.min}
          max={DOC_SCALE_RANGE.max}
          step={0.05}
          suffix="×"
          onChange={(scale) => update({ scale })}
        />
        <RangeControl
          label={m(msg("Line height"))}
          value={typography.lineHeight}
          min={DOC_LINE_HEIGHT_RANGE.min}
          max={DOC_LINE_HEIGHT_RANGE.max}
          step={0.05}
          suffix=""
          onChange={(lineHeight) => update({ lineHeight })}
        />
      </div>
      <div className="mt-2 flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={typography.maxWidth === "full"}
            onChange={(event) => update({ maxWidth: event.target.checked ? "full" : "74ch" })}
          />
          {m(msg("Full width"))}
        </label>
        <Button type="button" size="xs" variant="ghost" className="ml-auto" onClick={onReset}>
          {m(msg("Reset"))}
        </Button>
      </div>
    </div>
  );
}

function RangeControl({
  label,
  value,
  min,
  max,
  step,
  suffix,
  onChange,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly suffix: string;
  readonly onChange: (value: number) => void;
}) {
  return (
    <label className={cn("flex flex-col gap-1 text-xs text-muted-foreground")}>
      <span className="flex items-center justify-between">
        <span>{label}</span>
        <span className="tabular-nums text-foreground">
          {value}
          {suffix}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
      />
    </label>
  );
}
