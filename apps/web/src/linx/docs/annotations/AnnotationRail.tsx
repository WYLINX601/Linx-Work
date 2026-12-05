import { buildFileReviewComment, type ReviewCommentContext } from "~/reviewCommentContext";

import type { AnnotationResolution } from "./AnnotationAnchorResolver.ts";
import type { AnnotationRecord } from "./annotationSchema.ts";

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

function lineNumberAtOffset(documentText: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < documentText.length; index += 1) {
    if (documentText[index] === "\n") line += 1;
  }
  return line;
}

export function annotationReviewComment(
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
