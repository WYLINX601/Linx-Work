export interface MarkdownDiskRevision {
  readonly contents: string;
  readonly sha256: string | null;
}

export interface MarkdownSaveProbeInput {
  /** The revision the save session anchored on before the stalled write. */
  readonly baseSha256: string | null;
  readonly localContents: string;
  readonly disk: MarkdownDiskRevision | null;
}

export type MarkdownSaveProbeDecision =
  | { readonly kind: "none" }
  | { readonly kind: "retry" }
  | { readonly kind: "conflict"; readonly actualSha256: string };

/**
 * A save that stopped without confirming is either a conflict or a transient
 * failure. The disk digest decides: the same digest means no one else changed
 * the file, a different one means the local draft would overwrite someone.
 */
export function decideMarkdownSaveProbe(input: MarkdownSaveProbeInput): MarkdownSaveProbeDecision {
  const { disk } = input;
  if (disk === null || disk.sha256 === null) return { kind: "none" };
  if (disk.sha256 === input.baseSha256) return { kind: "retry" };
  // The write landed and only its confirmation was lost.
  if (disk.contents === input.localContents) return { kind: "retry" };
  return { kind: "conflict", actualSha256: disk.sha256 };
}
