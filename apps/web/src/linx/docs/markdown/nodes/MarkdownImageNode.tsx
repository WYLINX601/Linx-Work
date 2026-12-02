/* oxlint-disable shadcn/no-unknown-classes -- linx-md-* classes are styled by ../../styles/doc-typography.css. */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";
import { Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";

import { useAssetUrlState } from "~/assets/assetUrls";

export interface MarkdownImageContext {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly relativePath: string;
  readonly workspaceMutationId?: string | null;
}

export interface MarkdownImageNodeOptions {
  /** Absent in non-document editors, which keep the plain `img` rendering. */
  readonly context?: MarkdownImageContext | null;
}

function documentDirectory(context: MarkdownImageContext): string {
  const absolute = resolvePathLinkTarget(context.relativePath, context.cwd);
  const separator = Math.max(absolute.lastIndexOf("/"), absolute.lastIndexOf("\\"));
  return separator === -1 ? context.cwd : absolute.slice(0, separator + 1);
}

function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

function WorkspaceImage({
  context,
  path,
  hostOnly,
  alt,
  title,
  selected,
}: {
  readonly context: MarkdownImageContext;
  readonly path: string;
  readonly hostOnly: boolean;
  readonly alt: string;
  readonly title: string | null;
  readonly selected: boolean;
}) {
  const resource = {
    _tag: "media-file" as const,
    threadId: context.threadRef.threadId,
    path,
    ...(hostOnly ? { hostOnly: true as const } : {}),
  };
  const assetUrl = useAssetUrlState(
    context.environmentId,
    resource,
    context.workspaceMutationId ?? undefined,
  );
  const label = alt.trim().length > 0 ? alt : fileName(path);
  if (assetUrl._tag === "Success") {
    return (
      <img
        className="linx-md-image"
        src={assetUrl.url}
        alt={alt}
        {...(title === null ? {} : { title })}
        {...(selected ? { "data-selected": "true" } : {})}
        data-linx-image-state="ready"
      />
    );
  }
  return (
    <span
      className="linx-md-image-fallback rounded border border-border bg-muted/30 px-1.5 py-0.5 text-xs text-muted-foreground"
      data-linx-image-state={assetUrl._tag === "Failure" ? "unavailable" : "loading"}
    >
      {label}
    </span>
  );
}

function MarkdownImageContent({
  context,
  src,
  alt,
  title,
  selected,
}: {
  readonly context: MarkdownImageContext | null;
  readonly src: string;
  readonly alt: string;
  readonly title: string | null;
  readonly selected: boolean;
}) {
  const imageBaseDir = context === null ? null : documentDirectory(context);
  const source = classifyMarkdownImageSource(src, imageBaseDir);
  if (source._tag === "Direct") {
    return (
      <img
        className="linx-md-image"
        src={source.uri}
        alt={alt}
        {...(title === null ? {} : { title })}
        {...(selected ? { "data-selected": "true" } : {})}
      />
    );
  }
  if (source._tag === "WorkspaceFile" && context !== null) {
    return (
      <WorkspaceImage
        context={context}
        path={source.path}
        hostOnly={source.relative === true}
        alt={alt}
        title={title}
        selected={selected}
      />
    );
  }
  return (
    <span className="linx-md-image-fallback rounded border border-border bg-muted/30 px-1.5 py-0.5 text-xs text-muted-foreground">
      {alt.trim().length > 0 ? alt : src}
    </span>
  );
}

function MarkdownImageNodeView({ node, extension, selected }: NodeViewProps) {
  const options = extension.options as MarkdownImageNodeOptions;
  const src = typeof node.attrs.src === "string" ? node.attrs.src : "";
  const alt = typeof node.attrs.alt === "string" ? node.attrs.alt : "";
  const title = typeof node.attrs.title === "string" ? node.attrs.title : null;
  return (
    <NodeViewWrapper
      as="span"
      className={selected ? "linx-md-image-node linx-md-image-node-selected" : "linx-md-image-node"}
      data-linx-markdown-image
      contentEditable={false}
    >
      <MarkdownImageContent
        context={options.context ?? null}
        src={src}
        alt={alt}
        title={title}
        selected={selected}
      />
    </NodeViewWrapper>
  );
}

/** Inline workspace images keep the Markdown link relative to the document. */
export const MarkdownImageNode = Node.create<MarkdownImageNodeOptions>({
  name: "image",
  group: "inline",
  inline: true,
  atom: true,
  draggable: true,
  selectable: true,

  addOptions() {
    return { context: null };
  },

  addAttributes() {
    return {
      src: {
        default: "",
        renderHTML: (attributes: Record<string, unknown>) => ({ src: attributes.src }),
      },
      alt: {
        default: "",
        renderHTML: (attributes: Record<string, unknown>) => ({ alt: attributes.alt }),
      },
      title: { default: null, renderHTML: () => ({}) },
    };
  },

  parseHTML() {
    return [{ tag: "img[src]" }];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MarkdownImageNodeView);
  },

  renderHTML({ HTMLAttributes }) {
    return ["img", { class: "linx-md-image", ...HTMLAttributes }];
  },
});
