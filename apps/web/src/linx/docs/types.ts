import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import type { ReactNode } from "react";

/**
 * File-level capability the preview host hands down to a document surface. A surface that
 * renders its own chrome (Markdown) uses this instead of importing `FilePreviewPanel`.
 */
export interface LinxDocHostActions {
  /** Persists the host's render/source preference so both views share one truth. */
  readonly onRenderMarkdownChange?: (render: boolean) => void;
  /** The host's external-editor picker, rendered inside the surface's own menu. */
  readonly renderOpenInPicker?: () => ReactNode;
  readonly onCopyContents?: (contents: string) => void;
  readonly canOpenInBrowser?: boolean;
  readonly onOpenInBrowser?: () => void;
  readonly explorerOpen?: boolean;
  readonly onToggleExplorer?: () => void;
  readonly absolutePath?: string | null;
  readonly projectName?: string | null;
  /** The host's breadcrumb trail; `null` while the host has none to show. */
  readonly breadcrumbTrail?: string | null;
  readonly onNavigateFolder?: (relativeDir: string) => void;
}

/** Everything a Linx document surface needs from the file preview host. */
export interface LinxDocPreviewProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly contents: string;
  /** The read stopped at the server's byte ceiling; an editor must not mount on partial bytes. */
  readonly truncated?: boolean;
  /** The host's Markdown render preference. False opens the controlled raw source. */
  readonly renderMarkdown?: boolean;
  /** A line link from chat or search; the raw source is the only exact line view. */
  readonly revealLine?: number | null;
  readonly revealRequestId?: number;
  readonly workspaceMutationId: string | null;
  /**
   * Write access can flicker when the WebSocket reconnects. A mounted editor stays mounted and
   * switches to read-only instead of losing its undo stack and draft.
   */
  readonly canWriteFiles: boolean;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  /** Wiki and document links; the dispatch resolves the target and forwards it to onOpenFile. */
  readonly onOpenDocumentLink?: (target: {
    readonly relativePath: string;
    readonly heading: string | null;
  }) => void;
  /** Opens another workspace file; the optional line reveals it, as a heading link requests. */
  readonly onOpenFile?: (relativePath: string, line?: number) => void;
  /** File-level actions for surfaces that render their own chrome. */
  readonly hostActions?: LinxDocHostActions;
}

export interface LinxDocViewDefinition {
  readonly id: string;
  readonly match: (relativePath: string) => boolean;
  readonly render: (props: LinxDocPreviewProps) => ReactNode;
}
