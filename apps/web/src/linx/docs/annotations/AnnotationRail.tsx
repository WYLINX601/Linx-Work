import { msg } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { m } from "~/i18n/messages";
import { buildFileReviewComment, type ReviewCommentContext } from "~/reviewCommentContext";

import type { AnnotationResolution } from "./AnnotationAnchorResolver.ts";
import type { AnnotationRecord } from "./annotationSchema.ts";
import type { GitIgnoreStatus } from "./AnnotationSidecarStore.ts";

export interface AnnotationRailSelection {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quote: string;
}

export interface AnnotationRailItem {
  readonly annotation: AnnotationRecord;
  readonly resolution: AnnotationResolution;
}

export interface AnnotationRailConflict {
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
}

export type AnnotationRailStatus =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | {
      readonly kind: "conflict";
      readonly conflict: AnnotationRailConflict;
      readonly errorMessage?: string;
    }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export interface AnnotationRailProps {
  readonly documentPath: string;
  readonly documentText: string;
  readonly items: ReadonlyArray<AnnotationRailItem>;
  readonly selection?: AnnotationRailSelection | null;
  readonly selectedId?: string | null;
  readonly status?: AnnotationRailStatus;
  readonly ignoreStatus?: GitIgnoreStatus | null;
  readonly onSelect?: (annotationId: string) => void;
  readonly onCreate?: (input: {
    readonly body: string;
    readonly selection: AnnotationRailSelection;
  }) => void;
  readonly onDelete?: (annotationId: string) => void;
  readonly onReanchor?: (annotationId: string, selection: AnnotationRailSelection) => void;
  /**
   * The host hands this record to the composer's `addReviewComment`, keeping sidecar notes on the
   * same `review-comment` path as other code comments instead of the document-selection context.
   */
  readonly onDeliverReviewComment?: (comment: ReviewCommentContext) => void;
  readonly onResolveConflict?: (resolution: "reload_disk" | "keep_local" | "save_copy") => void;
}

function lineNumberAtOffset(documentText: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < documentText.length; index += 1) {
    if (documentText[index] === "\n") line += 1;
  }
  return line;
}

function selectionAt(
  documentText: string,
  startOffset: number,
  endOffset: number,
): AnnotationRailSelection {
  return { startOffset, endOffset, quote: documentText.slice(startOffset, endOffset) };
}

function annotationReviewComment(
  item: AnnotationRailItem,
  documentPath: string,
  documentText: string,
): ReviewCommentContext | null {
  if (item.resolution.state !== "anchored") return null;
  const startLine = lineNumberAtOffset(documentText, item.resolution.startOffset);
  const endLine = Math.max(
    startLine,
    lineNumberAtOffset(
      documentText,
      Math.max(item.resolution.startOffset, item.resolution.endOffset - 1),
    ),
  );
  return buildFileReviewComment({
    id: item.annotation.id,
    filePath: documentPath,
    startLine,
    endLine,
    text: item.annotation.body,
    contents: documentText,
  });
}

export function AnnotationRail({
  documentPath,
  documentText,
  items,
  selection,
  selectedId,
  status = { kind: "ready" },
  ignoreStatus = null,
  onSelect,
  onCreate,
  onDelete,
  onReanchor,
  onDeliverReviewComment,
  onResolveConflict,
}: AnnotationRailProps) {
  const [draft, setDraft] = useState("");
  const anchored = items.filter((item) => item.resolution.state === "anchored");
  const unresolved = items.filter((item) => item.resolution.state !== "anchored");
  const trimmedDraft = draft.trim();
  // Until the loaded baseline arrives, the host's annotation list is empty or unknown;
  // letting a write through here would replace the existing sidecar with that empty list.
  const ready = status.kind === "ready";
  const canCreate = ready && selection != null && onCreate !== undefined && trimmedDraft.length > 0;

  const create = () => {
    if (!ready || !canCreate || onCreate === undefined || selection == null) return;
    onCreate({ body: trimmedDraft, selection });
    setDraft("");
  };

  return (
    <aside
      aria-label={m(msg("Annotations"))}
      data-linx-annotation-rail
      className="flex h-full w-80 shrink-0 flex-col gap-4 overflow-y-auto border-l border-border bg-background p-3 text-sm"
    >
      <header className="flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium text-foreground">{m(msg("Annotations"))}</h2>
        <span className="text-xs text-muted-foreground">{items.length}</span>
      </header>

      {status.kind === "loading" ? (
        <p className="text-muted-foreground">{m(msg("Loading annotations..."))}</p>
      ) : null}

      {status.kind === "conflict" ? (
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
          {status.errorMessage === undefined ? null : (
            <p className="text-xs text-destructive">{status.errorMessage}</p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={() => onResolveConflict?.("reload_disk")}
            >
              {m(msg("Reload from disk"))}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={() => onResolveConflict?.("keep_local")}
            >
              {m(msg("Keep local"))}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="outline"
              onClick={() => onResolveConflict?.("save_copy")}
            >
              {m(msg("Save copy"))}
            </Button>
          </div>
        </section>
      ) : null}

      {status.kind === "invalid" || status.kind === "error" ? (
        <section role="alert" className="flex flex-col gap-1 rounded-md border border-border p-3">
          <h3 className="text-sm font-medium text-foreground">
            {m(msg("Annotations could not be loaded"))}
          </h3>
          <p className="text-xs text-muted-foreground">{status.message}</p>
        </section>
      ) : null}

      {ignoreStatus?.state === "ignored" ? (
        <p
          role="note"
          className="rounded-md border border-border p-2 text-xs text-muted-foreground"
        >
          {m(
            msg(
              ".linx/annotations is ignored in this worktree; annotations stay local and will not be committed.",
            ),
          )}
        </p>
      ) : null}

      {selection != null ? (
        <section className="flex flex-col gap-2 rounded-md border border-border p-3">
          <h3 className="text-xs font-medium text-muted-foreground">{m(msg("Selection"))}</h3>
          <blockquote className="border-l-2 border-primary/40 pl-2 text-xs text-muted-foreground">
            {selection.quote}
          </blockquote>
          <Textarea
            size="sm"
            rows={3}
            placeholder={m(msg("Write a note about the selected text..."))}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="button" size="sm" disabled={!canCreate} onClick={create}>
            {m(msg("Add annotation"))}
          </Button>
        </section>
      ) : null}

      {items.length === 0 ? (
        <p className="text-muted-foreground">{m(msg("No annotations yet."))}</p>
      ) : null}

      {anchored.length > 0 ? (
        <ul className="flex flex-col gap-2" aria-label={m(msg("Anchored annotations"))}>
          {anchored.map((item) => (
            <li
              key={item.annotation.id}
              data-linx-annotation-state="anchored"
              className="flex flex-col gap-1 rounded-md border border-border p-2"
            >
              <button
                type="button"
                aria-pressed={selectedId === item.annotation.id}
                className="flex flex-col items-start gap-1 text-left"
                onClick={() => onSelect?.(item.annotation.id)}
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
              <div className="flex items-center justify-end gap-1">
                {onDeliverReviewComment !== undefined && item.resolution.state === "anchored" ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    onClick={() => {
                      const comment = annotationReviewComment(item, documentPath, documentText);
                      if (comment !== null) onDeliverReviewComment(comment);
                    }}
                  >
                    {m(msg("Send to composer"))}
                  </Button>
                ) : null}
                {onDelete !== undefined ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost-destructive"
                    aria-label={m(msg("Delete annotation"))}
                    disabled={!ready}
                    onClick={() => onDelete(item.annotation.id)}
                  >
                    {m(msg("Delete"))}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      {unresolved.length > 0 ? (
        <section className="flex flex-col gap-2" data-linx-annotation-state="unresolved">
          <h3 className="text-sm font-medium text-foreground">{m(msg("Needs attention"))}</h3>
          <ul className="flex flex-col gap-2">
            {unresolved.map((item) => (
              <li
                key={item.annotation.id}
                className="flex flex-col gap-2 rounded-md border border-border p-2"
              >
                <span className="text-sm text-foreground">{item.annotation.body}</span>
                {item.resolution.state === "ambiguous" ? (
                  <>
                    <span className="text-xs text-muted-foreground">
                      {m(msg("Ambiguous match"))}
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {item.resolution.candidates.map((candidate, index) => (
                        <Button
                          key={`${candidate.startOffset}:${candidate.endOffset}`}
                          type="button"
                          size="compact"
                          variant="outline"
                          disabled={!ready}
                          onClick={() =>
                            onReanchor?.(
                              item.annotation.id,
                              selectionAt(documentText, candidate.startOffset, candidate.endOffset),
                            )
                          }
                        >
                          {m(msg("Use match"))} {index + 1}
                        </Button>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <span className="text-xs text-muted-foreground">
                      {m(msg("Text not found"))}
                    </span>
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      disabled={!ready || selection == null || onReanchor === undefined}
                      onClick={() => {
                        if (selection != null) onReanchor?.(item.annotation.id, selection);
                      }}
                    >
                      {m(msg("Re-anchor to selection"))}
                    </Button>
                  </>
                )}
                {onDelete !== undefined ? (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="compact"
                      variant="ghost-destructive"
                      aria-label={m(msg("Delete annotation"))}
                      disabled={!ready}
                      onClick={() => onDelete(item.annotation.id)}
                    >
                      {m(msg("Delete"))}
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}
