import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { Button } from "~/components/ui/button";
import { m } from "~/i18n/messages";

import { useCanvasExternalOpen } from "./canvasExternalOpen";

export type UnsupportedCanvasFormat = "canvas" | "base" | "excalidraw-markdown";

/** Formats Linx links to but only Obsidian and external apps can edit today. */
export function resolveUnsupportedCanvasFormat(
  relativePath: string,
): UnsupportedCanvasFormat | null {
  if (/\.excalidraw\.md$/i.test(relativePath)) return "excalidraw-markdown";
  if (/\.canvas$/i.test(relativePath)) return "canvas";
  if (/\.base$/i.test(relativePath)) return "base";
  return null;
}

function noticeCopy(format: UnsupportedCanvasFormat): {
  readonly badge: string;
  readonly title: string;
  readonly description: string;
} {
  switch (format) {
    case "canvas":
      return {
        badge: "Obsidian Canvas",
        title: m(msg("This Canvas file cannot be edited here")),
        description: m(
          msg(
            "Linx links to Obsidian Canvas files but does not edit them yet. Open the workspace in Obsidian or an external app to change its nodes and edges.",
          ),
        ),
      };
    case "base":
      return {
        badge: "Obsidian Base",
        title: m(msg("This Base file cannot be edited here")),
        description: m(
          msg(
            "Linx links to Obsidian Bases but does not edit them yet. Open the workspace in Obsidian or an external app to change its views, filters and formulas.",
          ),
        ),
      };
    case "excalidraw-markdown":
      return {
        badge: "Excalidraw in Markdown",
        title: m(msg("This drawing is embedded in Markdown")),
        description: m(
          msg(
            "The drawing lives in a Markdown file managed by the Obsidian Excalidraw plugin. Open it in Obsidian with that plugin, or in an external app.",
          ),
        ),
      };
  }
}

export interface UnsupportedCanvasNoticeProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

/**
 * Shown instead of an editor for formats another app owns. The external-open action appears only
 * when the environment reports an editor it can launch; a plain web client shows the explanation
 * alone rather than a button that would fail.
 */
export function UnsupportedCanvasNotice({
  environmentId,
  cwd,
  relativePath,
}: UnsupportedCanvasNoticeProps) {
  const format = resolveUnsupportedCanvasFormat(relativePath);
  const externalOpen = useCanvasExternalOpen(environmentId, cwd, relativePath);
  if (format === null) return null;

  const copy = noticeCopy(format);
  return (
    <section
      role="note"
      data-linx-canvas-format={format}
      className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center"
    >
      <span className="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground">
        {copy.badge}
      </span>
      <h2 className="text-sm font-medium text-foreground">{copy.title}</h2>
      <p className="max-w-md text-sm text-muted-foreground">{copy.description}</p>
      {externalOpen.canOpen ? (
        <Button type="button" size="sm" variant="outline" onClick={externalOpen.open}>
          {m(msg("Open in external app"))}
        </Button>
      ) : null}
    </section>
  );
}
