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
  Strikethrough,
  Undo2,
} from "lucide-react";
import type { ReactNode } from "react";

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

export type TypographyChange = (
  preferences:
    | DocTypographyPreferences
    | ((current: DocTypographyPreferences) => DocTypographyPreferences),
) => void;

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

export interface TypographyInlineControlsProps {
  readonly typography: DocTypographyPreferences;
  readonly onChange: TypographyChange;
}

/** The four typography knobs for the `···` menu; it renders state the surface owns. */
export function TypographyInlineControls({ typography, onChange }: TypographyInlineControlsProps) {
  const update = (patch: Partial<DocTypographyPreferences>) =>
    onChange((current) => clampDocTypography({ ...current, ...patch }));

  return (
    <div className="grid gap-2" data-testid="linx-markdown-typography">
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
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={typography.maxWidth === "full"}
            onChange={(event) => update({ maxWidth: event.target.checked ? "full" : "74ch" })}
          />
          {m(msg("Full width"))}
        </label>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="ml-auto"
          onClick={() => onChange(clampDocTypography(DOC_TYPOGRAPHY_DEFAULTS))}
        >
          {m(msg("Reset"))}
        </Button>
      </div>
    </div>
  );
}

export interface MarkdownInlineActionProps {
  readonly editor: Editor | null;
  readonly disabled: boolean;
}

function useEditorFlags(editor: Editor | null) {
  return (
    useEditorState({ editor, selector: (context) => selectFlags(context.editor) }) ?? EMPTY_FLAGS
  );
}

export function UndoRedoButtons({ editor, disabled }: MarkdownInlineActionProps) {
  const flags = useEditorFlags(editor);
  return (
    <>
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
    </>
  );
}

export function InlineMarkButtons({ editor, disabled }: MarkdownInlineActionProps) {
  const flags = useEditorFlags(editor);
  return (
    <>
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
    </>
  );
}

export function BlockStyleButtons({ editor, disabled }: MarkdownInlineActionProps) {
  const flags = useEditorFlags(editor);
  return (
    <>
      <select
        className="h-6 rounded-md border border-border bg-background px-1 text-xs text-foreground outline-none disabled:opacity-50"
        aria-label={m(msg("Block style"))}
        disabled={disabled}
        value={flags.heading === null ? "paragraph" : String(flags.heading)}
        onChange={(event) => {
          if (editor === null) return;
          const value = event.target.value;
          if (value === "paragraph") {
            editor.chain().focus().setParagraph().run();
            return;
          }
          editor
            .chain()
            .focus()
            .setHeading({ level: Number(value) as 1 | 2 | 3 | 4 | 5 | 6 })
            .run();
        }}
      >
        <option value="paragraph">{m(msg("Paragraph"))}</option>
        {[1, 2, 3].map((level) => (
          <option key={level} value={String(level)}>
            {`H${level}`}
          </option>
        ))}
      </select>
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
    </>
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
