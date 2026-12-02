import { createElement } from "react";

import { isMarkdownPreviewFile } from "~/components/files/filePreviewMode";

import {
  UnsupportedCanvasNotice,
  resolveUnsupportedCanvasFormat,
} from "./canvas/UnsupportedCanvasNotice";
import { LinxExcalidrawDocumentHost } from "./canvas/LinxExcalidrawDocumentHost";
import { LinxMarkdownDocumentHost } from "./LinxMarkdownDocumentHost";
import type { LinxDocViewDefinition } from "./types";

/**
 * Document surfaces owned by the Linx docs stack. Formats another app edits come first so
 * `.excalidraw.md` is not mistaken for a Markdown document, then the two editable surfaces.
 */
export const linxDocViews: LinxDocViewDefinition[] = [
  {
    id: "linx-unsupported-canvas",
    match: (relativePath) => resolveUnsupportedCanvasFormat(relativePath) !== null,
    render: (props) =>
      createElement(UnsupportedCanvasNotice, {
        environmentId: props.environmentId,
        cwd: props.cwd,
        relativePath: props.relativePath,
      }),
  },
  {
    id: "linx-excalidraw",
    match: (relativePath) => /\.excalidraw$/iu.test(relativePath),
    render: (props) => createElement(LinxExcalidrawDocumentHost, props),
  },
  {
    id: "linx-markdown",
    match: isMarkdownPreviewFile,
    render: (props) => createElement(LinxMarkdownDocumentHost, props),
  },
];

export function resolveLinxDocView(relativePath: string): LinxDocViewDefinition | null {
  return linxDocViews.find((view) => view.match(relativePath)) ?? null;
}
