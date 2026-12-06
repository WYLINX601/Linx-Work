import { msg } from "gt-react";
import { ArrowUpRightIcon, PencilIcon, SearchIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { m } from "~/i18n/messages";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import type { AnnotationResolution } from "./AnnotationAnchorResolver.ts";
import {
  annotationReviewComment,
  type AnnotationRailStatus,
  type AnnotationRailSelection,
} from "./AnnotationRail.tsx";
import type { AnnotationRecord } from "./annotationSchema.ts";

export interface AnnotationDrawerItem {
  readonly annotation: AnnotationRecord;
  readonly resolution: AnnotationResolution;
}

export type AnnotationCreateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface AnnotationDrawerProps {
  readonly documentPath: string;
  readonly documentText: string;
  readonly items: ReadonlyArray<AnnotationDrawerItem>;
  /** The live selection the composer would anchor to; null hides the composer card. */
  readonly selection: AnnotationRailSelection | null;
  readonly selectedId: string | null;
  readonly status: AnnotationRailStatus;
  readonly writable: boolean;
  /** Bumped by the surface when the bubble reroutes the selection here. */
  readonly composerFocusToken: number;
  readonly onSelect: (annotationId: string) => void;
  readonly onCreate: (input: {
    readonly body: string;
    readonly selection: AnnotationRailSelection;
  }) => AnnotationCreateResult;
  readonly onUpdate: (annotationId: string, body: string) => void;
  readonly onDelete: (annotationId: string) => void;
  readonly onReanchor: (annotationId: string, selection: AnnotationRailSelection) => void;
  readonly onDeliverReviewComment: (
    comment: import("~/reviewCommentContext").ReviewCommentContext,
  ) => void;
  readonly onResolveConflict: (resolution: "reload_disk" | "keep_local" | "save_copy") => void;
  readonly onClose: () => void;
  readonly onDiscardSelection: () => void;
  /** Only a docked drawer can be pinned; an overlay is transient by definition. */
  readonly canPin: boolean;
  readonly pinned: boolean;
  readonly onTogglePin: () => void;
}

/**
 * The annotation sidecar's whole UI: search, filters, the composer, and every card action.
 * It owns no state the host needs; the surface decides where it docks or floats.
 */
export function AnnotationDrawer(props: AnnotationDrawerProps) {
  const [draft, setDraft] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "anchored" | "unresolved">("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [bodyHeight, setBodyHeight] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the drawer body height so the centered empty state fades cleanly if a very short viewport would collide with the top selection composer.
  useEffect(() => {
    const element = bodyRef.current;
    if (element === null) return;
    const sync = () => setBodyHeight(element.clientHeight);
    sync();
    return observeResize(element, sync);
  }, []);

  const ready = props.status.kind === "ready";
  const writable = ready && props.writable;
  const unresolved = props.items.filter((item) => item.resolution.state !== "anchored");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the host-requested composer, a DOM node outside React.
  useEffect(() => {
    if (props.composerFocusToken === 0) return;
    const input = composerRef.current;
    if (input === null) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, [props.composerFocusToken]);

  const visible = props.items.filter((item) => {
    if (filter === "anchored" && item.resolution.state !== "anchored") return false;
    if (filter === "unresolved" && item.resolution.state === "anchored") return false;
    if (query.trim().length === 0) return true;
    const needle = query.trim().toLowerCase();
    return (
      item.annotation.body.toLowerCase().includes(needle) ||
      item.annotation.exact.toLowerCase().includes(needle) ||
      item.annotation.headingPath.join(" ").toLowerCase().includes(needle)
    );
  });

  const submitNew = () => {
    const body = draft.trim();
    if (!writable || props.selection === null || body.length === 0) return;
    const result = props.onCreate({ body, selection: props.selection });
    // A host that reports no result still accepted the note; only an explicit refusal keeps it.
    if (result?.ok === false) {
      setRefusal(result.reason);
      return;
    }
    setRefusal(null);
    setDraft("");
  };

  return (
    <aside
      aria-label={m(msg("Annotations"))}
      data-linx-annotation-drawer
      className="flex h-full min-h-0 flex-col gap-2 p-3 text-sm"
    >
      <header className="flex items-center gap-1.5">
        <h2 className="text-sm font-medium text-foreground">{m(msg("Annotations"))}</h2>
        <span className="text-xs text-muted-foreground tabular-nums">{props.items.length}</span>
        <div className="ms-auto flex items-center gap-1">
          {props.canPin ? (
            <Button
              type="button"
              size="compact"
              variant={props.pinned ? "secondary" : "ghost"}
              aria-pressed={props.pinned}
              onClick={props.onTogglePin}
            >
              {props.pinned ? m(msg("Dock")) : m(msg("Float"))}
            </Button>
          ) : null}
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={m(msg("Close annotations"))}
            onClick={props.onClose}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </header>

      {props.status.kind === "loading" ? (
        <p className="text-muted-foreground">{m(msg("Loading annotations..."))}</p>
      ) : null}

      {props.status.kind === "conflict" ? (
        <section
          role="alert"
          className="flex flex-col gap-2 rounded-md border border-warning/40 p-3"
        >
          <h3 className="text-sm font-medium text-foreground">
            {m(msg("Annotations changed on disk"))}
          </h3>
          <p className="text-xs text-muted-foreground">
            {m(
              msg(
                "The annotation sidecar was edited outside this editor. Choose which version to keep before writing again.",
              ),
            )}
          </p>
          {props.status.errorMessage === undefined ? null : (
            <p className="text-xs text-destructive">{props.status.errorMessage}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={() => props.onResolveConflict("reload_disk")}
            >
              {m(msg("Reload from disk"))}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={() => props.onResolveConflict("keep_local")}
            >
              {m(msg("Keep local"))}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={() => props.onResolveConflict("save_copy")}
            >
              {m(msg("Save copy"))}
            </Button>
          </div>
        </section>
      ) : null}

      {props.status.kind === "invalid" || props.status.kind === "error" ? (
        <section role="alert" className="flex flex-col gap-1 rounded-md border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">
            {m(msg("Annotations could not be loaded"))}
          </h3>
          <p className="text-xs text-muted-foreground">{props.status.message}</p>
        </section>
      ) : null}

      {props.items.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1 rounded-md border border-input px-2">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={m(msg("Search annotations"))}
              aria-label={m(msg("Search annotations"))}
              size="sm"
              unstyled
              className="min-w-0 flex-1"
            />
          </div>
          <div
            className="flex flex-wrap gap-1"
            role="group"
            aria-label={m(msg("Filter annotations"))}
          >
            <FilterPill active={filter === "all"} onClick={() => setFilter("all")}>
              {m(msg("All"))}
            </FilterPill>
            <FilterPill active={filter === "anchored"} onClick={() => setFilter("anchored")}>
              {m(msg("Anchored"))}
            </FilterPill>
            {unresolved.length > 0 ? (
              <FilterPill
                active={filter === "unresolved"}
                tone="warning"
                onClick={() => setFilter("unresolved")}
              >
                {m(msg("Needs attention"))}
              </FilterPill>
            ) : null}
          </div>
        </div>
      ) : null}

      <div ref={bodyRef} className="relative flex min-h-0 flex-1 flex-col gap-2">
        {props.selection !== null ? (
          <section className="relative z-10 flex shrink-0 flex-col gap-1.5 rounded-md border border-border bg-background p-2">
            <div className="flex items-start gap-2">
              <blockquote className="line-clamp-2 max-h-[2.9em] flex-1 border-l-2 border-linx-accent/70 ps-2 text-xs text-muted-foreground">
                {props.selection.quote}
              </blockquote>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={m(msg("Discard selection"))}
                onClick={props.onDiscardSelection}
              >
                <XIcon className="size-3" />
              </Button>
            </div>
            <Textarea
              ref={composerRef}
              size="sm"
              rows={3}
              placeholder={m(msg("Write a note about the selected text..."))}
              value={draft}
              onChange={(event) => {
                setRefusal(null);
                setDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  submitNew();
                }
              }}
            />
            {refusal === null ? null : (
              <p role="alert" className="text-2xs text-destructive">
                {refusal}
              </p>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!writable || draft.trim().length === 0}
              onClick={submitNew}
            >
              {m(msg("Add annotation"))}
            </Button>
          </section>
        ) : null}

        {props.items.length === 0 ? (
          <div
            className={cn(
              "pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center transition-opacity duration-150",
              props.selection !== null && bodyHeight > 0 && bodyHeight < 340 && "opacity-0",
            )}
          >
            <p className="text-sm text-muted-foreground">{m(msg("No annotations yet."))}</p>
            <p className="text-xs text-muted-foreground/75">
              {m(msg("Select text in the document to add a note."))}
            </p>
          </div>
        ) : visible.length === 0 ? (
          <div
            className={cn(
              "pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center transition-opacity duration-150",
              props.selection !== null && bodyHeight > 0 && bodyHeight < 340 && "opacity-0",
            )}
          >
            <p className="text-sm text-muted-foreground">
              {m(msg("No annotations match this filter."))}
            </p>
          </div>
        ) : (
          <ul className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto">
            {visible.map((item) => (
              <AnnotationCard
                key={item.annotation.id}
                item={item}
                selected={props.selectedId === item.annotation.id}
                writable={writable}
                documentText={props.documentText}
                selection={props.selection}
                editing={editingId === item.annotation.id}
                onBeginEdit={() => setEditingId(item.annotation.id)}
                onCancelEdit={() => setEditingId(null)}
                onCommitEdit={(body) => {
                  setEditingId(null);
                  props.onUpdate(item.annotation.id, body);
                }}
                onSelect={() => props.onSelect(item.annotation.id)}
                onDelete={() => props.onDelete(item.annotation.id)}
                onSend={() => {
                  const comment = annotationReviewComment(
                    item,
                    props.documentPath,
                    props.documentText,
                  );
                  if (comment !== null) props.onDeliverReviewComment(comment);
                }}
                onReanchor={(next) => props.onReanchor(item.annotation.id, next)}
              />
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

function FilterPill({
  active,
  tone,
  onClick,
  children,
}: {
  readonly active: boolean;
  readonly tone?: "warning";
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded-full border px-2 py-0.5 text-2xs",
        active
          ? "border-foreground/20 bg-accent text-foreground"
          : "border-border text-muted-foreground hover:bg-accent/60",
        tone === "warning" && "text-warning-foreground",
      )}
    >
      {children}
    </button>
  );
}

function AnnotationCard({
  item,
  selected,
  writable,
  documentText,
  selection,
  editing,
  onBeginEdit,
  onCancelEdit,
  onCommitEdit,
  onSelect,
  onDelete,
  onSend,
  onReanchor,
}: {
  readonly item: AnnotationDrawerItem;
  readonly selected: boolean;
  readonly writable: boolean;
  readonly documentText: string;
  readonly selection: AnnotationRailSelection | null;
  readonly editing: boolean;
  readonly onBeginEdit: () => void;
  readonly onCancelEdit: () => void;
  readonly onCommitEdit: (body: string) => void;
  readonly onSelect: () => void;
  readonly onDelete: () => void;
  readonly onSend: () => void;
  readonly onReanchor: (selection: AnnotationRailSelection) => void;
}) {
  const [draft, setDraft] = useState(item.annotation.body);
  const cardRef = useRef<HTMLLIElement | null>(null);
  const unresolved = item.resolution.state !== "anchored";

  // The drawer can open already selected when a highlight was clicked; the card must be visible.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls this card's DOM node when selection arrives from outside.
  useEffect(() => {
    if (selected) cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selected]);

  /** Editing starts from the stored body, so the draft never has to chase the prop. */
  const beginEdit = () => {
    setDraft(item.annotation.body);
    onBeginEdit();
  };

  return (
    <li
      ref={cardRef}
      className={cn(
        "group relative flex flex-col gap-1 rounded-md border p-2",
        selected ? "border-linx-accent/50 bg-linx-accent/5" : "border-border",
        unresolved && "border-dashed border-warning/60",
      )}
      data-linx-annotation-state={unresolved ? "unresolved" : "anchored"}
    >
      {selected ? (
        <span
          aria-hidden
          className="absolute inset-y-1 start-0 w-0.5 rounded-full bg-linx-accent"
        />
      ) : null}
      {editing ? (
        <Textarea
          autoFocus
          size="sm"
          rows={3}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onCancelEdit();
            }
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              onCommitEdit(draft);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="flex flex-col items-start gap-1 text-left"
          onDoubleClick={() => writable && beginEdit()}
          onClick={onSelect}
        >
          <span className="text-sm text-foreground">{item.annotation.body}</span>
          <span className="line-clamp-2 text-xs text-muted-foreground">
            {item.annotation.exact}
          </span>
          {item.annotation.headingPath.length > 0 ? (
            <span className="text-2xs text-muted-foreground">
              {item.annotation.headingPath.join(" > ")}
            </span>
          ) : null}
        </button>
      )}

      {unresolved ? (
        <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
          <span>{m(msg("Text changed · re-anchor"))}</span>
          {item.resolution.state === "ambiguous" ? (
            item.resolution.candidates.map((candidate, index) => (
              <Button
                key={`${candidate.startOffset}:${candidate.endOffset}`}
                type="button"
                size="compact"
                variant="outline"
                disabled={!writable}
                onClick={() =>
                  onReanchor({
                    startOffset: candidate.startOffset,
                    endOffset: candidate.endOffset,
                    quote: documentText.slice(candidate.startOffset, candidate.endOffset),
                  })
                }
              >
                {m(msg("Use match"))} {index + 1}
              </Button>
            ))
          ) : selection === null ? null : (
            <Button
              type="button"
              size="compact"
              variant="outline"
              disabled={!writable}
              onClick={() => onReanchor(selection)}
            >
              {m(msg("Re-anchor to selection"))}
            </Button>
          )}
        </div>
      ) : null}

      <div
        className={cn(
          "flex items-center justify-end gap-1",
          !selected &&
            "pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
        )}
      >
        {writable && !editing ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={m(msg("Edit annotation"))}
            onClick={beginEdit}
          >
            <PencilIcon className="size-3" />
          </Button>
        ) : null}
        {item.resolution.state === "anchored" ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={m(msg("Send to composer"))}
            onClick={onSend}
          >
            <ArrowUpRightIcon className="size-3" />
          </Button>
        ) : null}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={m(msg("Delete annotation"))}
          disabled={!writable}
          onClick={onDelete}
        >
          <Trash2Icon className="size-3" />
        </Button>
      </div>
    </li>
  );
}
