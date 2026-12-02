// oxlint-disable shadcn/no-unknown-classes -- linx-md-* classes are styled by ../styles/doc-typography.css.
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { msg } from "gt-react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  Footprints,
  Lock,
  MessageSquareOff,
  Workflow,
} from "lucide-react";
import { Suspense, useState } from "react";

import { MermaidDiagram } from "~/components/chat/MermaidDiagram";
import { m } from "~/i18n/messages";

interface RawBlockConfig {
  readonly label: string;
  readonly editable: boolean;
  readonly icon: typeof FileText;
  readonly badge: string | null;
}

function rawBlockConfig(name: string, nodeName: string | undefined): RawBlockConfig {
  switch (name) {
    case "frontmatter":
      return { label: m(msg("Frontmatter")), editable: true, icon: FileCode2, badge: "YAML" };
    case "htmlComment":
      return {
        label: m(msg("HTML comment")),
        editable: true,
        icon: MessageSquareOff,
        badge: "HTML",
      };
    case "protectedBlock":
      return {
        label:
          nodeName === undefined
            ? m(msg("Protected block"))
            : m(msg("Protected block")) + ` · ${nodeName}`,
        editable: false,
        icon: Lock,
        badge: m(msg("Read-only")),
      };
    case "footnoteDefinition":
      return {
        label: nodeName === undefined ? m(msg("Footnote")) : `${m(msg("Footnote"))} · ${nodeName}`,
        editable: true,
        icon: Footprints,
        badge: null,
      };
    default:
      return {
        label: m(msg("Raw block")),
        editable: false,
        icon: FileText,
        badge: m(msg("Read-only")),
      };
  }
}

export function RawBlockNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const name = node.type.name;
  const nodeName =
    typeof node.attrs.name === "string"
      ? node.attrs.name
      : typeof node.attrs.label === "string"
        ? node.attrs.label
        : undefined;
  const config = rawBlockConfig(name, nodeName);
  const [open, setOpen] = useState(name === "frontmatter" || name === "htmlComment");
  const raw = typeof node.attrs.raw === "string" ? node.attrs.raw : "";
  const Icon = config.icon;
  const canEdit = config.editable && editor.isEditable;

  return (
    <NodeViewWrapper
      className="linx-md-raw-block my-3 overflow-hidden rounded-md border border-border bg-muted/25"
      data-linx-raw-block={name}
      contentEditable={false}
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <Icon className="size-3.5" />
          <span className="truncate">{config.label}</span>
        </button>
        {config.badge === null ? null : (
          <span className="rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
            {config.badge}
          </span>
        )}
      </div>
      {open ? (
        canEdit ? (
          <textarea
            className="block max-h-64 min-h-16 w-full resize-y border-t border-border bg-background/60 px-3 py-2 font-mono text-xs outline-none"
            spellCheck={false}
            value={raw}
            aria-label={config.label}
            onChange={(event) => updateAttributes({ raw: event.target.value })}
          />
        ) : (
          <pre className="max-h-64 overflow-auto border-t border-border px-3 py-2 text-xs whitespace-pre-wrap">
            {raw}
          </pre>
        )
      ) : null}
    </NodeViewWrapper>
  );
}

export function MermaidNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const code = typeof node.attrs.code === "string" ? node.attrs.code : "";
  const [editing, setEditing] = useState(false);

  return (
    <NodeViewWrapper
      className="linx-md-mermaid my-3 overflow-hidden rounded-md border border-border"
      data-linx-mermaid
      contentEditable={false}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/25 px-3 py-1.5">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Workflow className="size-3.5" />
          Mermaid
        </span>
        <button
          type="button"
          className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
          disabled={!editor.isEditable}
          onClick={() => setEditing((value) => !value)}
        >
          {editing ? m(msg("Show diagram")) : m(msg("Edit source"))}
        </button>
      </div>
      {editing ? (
        <textarea
          className="block min-h-28 w-full resize-y bg-background/60 px-3 py-2 font-mono text-xs outline-none"
          spellCheck={false}
          value={code}
          aria-label={m(msg("Mermaid source"))}
          onChange={(event) => updateAttributes({ code: event.target.value })}
        />
      ) : (
        <div className="overflow-auto p-3">
          <Suspense
            fallback={
              <pre className="text-xs whitespace-pre-wrap" aria-hidden>
                {code}
              </pre>
            }
          >
            <MermaidDiagram source={code} onExpand={() => undefined} />
          </Suspense>
        </div>
      )}
    </NodeViewWrapper>
  );
}

export function CalloutNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const calloutType = typeof node.attrs.calloutType === "string" ? node.attrs.calloutType : "note";
  const title = typeof node.attrs.title === "string" ? node.attrs.title : "";

  return (
    <NodeViewWrapper
      className="linx-md-callout my-3 rounded-md border border-border bg-muted/20"
      data-linx-callout={calloutType}
    >
      <div
        className="flex items-center gap-2 border-b border-border/60 px-3 py-1.5"
        contentEditable={false}
      >
        <span className="rounded bg-muted px-1.5 py-0.5 text-3xs font-semibold tracking-wide text-muted-foreground uppercase">
          {calloutType}
        </span>
        <input
          className="min-w-0 flex-1 bg-transparent text-sm font-medium outline-none placeholder:text-muted-foreground"
          value={title}
          placeholder={m(msg("Callout title"))}
          aria-label={m(msg("Callout title"))}
          disabled={!editor.isEditable}
          onChange={(event) => updateAttributes({ title: event.target.value })}
        />
      </div>
      <NodeViewContent className="linx-md-callout-body px-3 py-2" />
    </NodeViewWrapper>
  );
}

export function ObsidianCommentNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const raw = typeof node.attrs.raw === "string" ? node.attrs.raw : "";
  const [open, setOpen] = useState(false);

  return (
    <NodeViewWrapper
      as="span"
      className="linx-md-obsidian-comment"
      data-linx-obsidian-comment
      contentEditable={false}
    >
      <button
        type="button"
        className="rounded bg-muted px-1 py-0.5 text-3xs text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        aria-label={m(msg("Obsidian comment"))}
        onClick={() => setOpen((value) => !value)}
      >
        %%
      </button>
      {open ? (
        <textarea
          className="mx-1 inline-block max-h-32 min-h-12 w-64 resize-y rounded border border-border bg-background px-1.5 py-1 align-middle font-mono text-xs outline-none"
          value={raw}
          spellCheck={false}
          aria-label={m(msg("Obsidian comment source"))}
          disabled={!editor.isEditable}
          onChange={(event) => updateAttributes({ raw: event.target.value })}
        />
      ) : null}
    </NodeViewWrapper>
  );
}

export function WikiLinkNodeView({ node, extension }: NodeViewProps) {
  const target = typeof node.attrs.target === "string" ? node.attrs.target : "";
  const alias = typeof node.attrs.alias === "string" ? node.attrs.alias : null;
  const options = extension.options as { onOpen?: (target: string) => void };
  const label = alias ?? target;

  return (
    <NodeViewWrapper
      as="span"
      className="linx-md-wikilink text-primary underline decoration-primary/40 underline-offset-2"
      data-linx-wikilink={target}
      contentEditable={false}
    >
      <a
        href="#"
        onClick={(event) => {
          event.preventDefault();
          options.onOpen?.(target);
        }}
      >
        {label}
      </a>
    </NodeViewWrapper>
  );
}

export function FootnoteReferenceNodeView({ node }: NodeViewProps) {
  const label = typeof node.attrs.label === "string" ? node.attrs.label : "";
  return (
    <NodeViewWrapper
      as="sup"
      className="linx-md-footnote-ref text-xs text-muted-foreground"
      contentEditable={false}
    >
      [{label}]
    </NodeViewWrapper>
  );
}
