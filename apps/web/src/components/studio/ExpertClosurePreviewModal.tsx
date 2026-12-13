import type {
  LinxExpertSkillFailure,
  LinxExpertSkillPreview,
  LinxSkillRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, TriangleAlertIcon } from "lucide-react";
import { type RefObject, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";

const refKey = ({ packageId, revision, contentHash }: LinxSkillRef) =>
  `${packageId}:${revision}:${contentHash}`;

function describeClosure(preview: LinxExpertSkillPreview) {
  const children = new Map<string, LinxSkillRef[]>();
  for (const [parent, child] of preview.assembly.edges) {
    const key = refKey(parent);
    const siblings = children.get(key);
    if (siblings === undefined) children.set(key, [child]);
    else siblings.push(child);
  }

  const visited = new Set<string>();
  const rows: Array<{ ref: LinxSkillRef; path: LinxSkillRef[]; repeated: boolean }> = [];
  const walk = (ref: LinxSkillRef, ancestors: LinxSkillRef[]) => {
    const key = refKey(ref);
    const repeated = visited.has(key);
    const path = [...ancestors, ref];
    rows.push({ ref, repeated, path });
    if (repeated) return;
    visited.add(key);
    for (const child of children.get(key) ?? []) walk(child, path);
  };
  for (const root of preview.assembly.roots) walk(root, []);

  const depths = new Map<string, number>();
  const depth = (ref: LinxSkillRef): number => {
    const key = refKey(ref);
    const known = depths.get(key);
    if (known !== undefined) return known;
    depths.set(key, 0);
    const result = Math.max(0, ...(children.get(key) ?? []).map((child) => 1 + depth(child)));
    depths.set(key, result);
    return result;
  };
  return { rows, maxDepth: Math.max(0, ...preview.assembly.roots.map(depth)) };
}

export function ExpertClosurePreviewModal({
  title,
  changes,
  revision,
  preview,
  requestId,
  nameFor,
  busy,
  canPublish,
  error,
  resolution,
  triggerRef,
  onClose,
  onConfirm,
}: {
  readonly title?: string;
  readonly changes?: readonly string[];
  readonly revision?: number | undefined;
  readonly preview: LinxExpertSkillPreview | null;
  readonly requestId: string;
  readonly nameFor: (packageId: string) => string;
  readonly busy: boolean;
  readonly canPublish: boolean;
  readonly error: string | null;
  readonly resolution: LinxExpertSkillFailure["resolution"];
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [acknowledgedRequest, setAcknowledgedRequest] = useState<string | null>(null);
  const acknowledged = requestId === acknowledgedRequest;
  const closure = preview === null ? null : describeClosure(preview);
  const indirect = new Set(preview?.indirect.map(refKey));
  const meta = new Set(preview?.transitiveMeta.map(refKey));
  const describe = (ref: LinxSkillRef) => `${nameFor(ref.packageId)} @ r${ref.revision}`;
  const describePath = (path: ReadonlyArray<LinxSkillRef>, includeHash = false) =>
    path
      .map((ref) => (includeHash ? `${describe(ref)} (${ref.contentHash})` : describe(ref)))
      .join(" → ");
  const diff = preview?.diff;
  const hasChanges =
    diff !== undefined && diff.added.length + diff.removed.length + diff.changed.length > 0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-3xl" finalFocus={triggerRef} showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{gt("Review skill assembly")}</DialogTitle>
          <DialogDescription>
            {gt("Review the exact skill versions and dependencies before publishing this expert.")}
          </DialogDescription>
          <p className="text-sm text-muted-foreground">
            {gt("Selected skills may run commands under the current session's permissions.")}
          </p>
        </DialogHeader>
        <DialogPanel>
          {title ? (
            <div className="mb-4 space-y-1 rounded-lg border border-border p-3 text-sm">
              <p className="font-medium">
                {title} {revision ? `· v${revision}` : null}
              </p>
              <p className="text-muted-foreground">
                {changes?.length ? changes.join(" · ") : gt("No configuration changes.")}
              </p>
              <p className="text-xs text-muted-foreground">
                {gt("Existing chats keep their current version.")}
              </p>
            </div>
          ) : null}
          {error !== null ? (
            <div role="alert" className="flex items-start gap-2 text-sm text-destructive">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0 space-y-1">
                <p>{error}</p>
                {resolution?.path.length ? (
                  <p className="wrap-anywhere font-mono text-xs">
                    {describePath(resolution.path, true)}
                  </p>
                ) : null}
                {resolution?.conflictingPath?.length ? (
                  <p className="wrap-anywhere font-mono text-xs">
                    {describePath(resolution.conflictingPath, true)}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
          {busy && preview === null ? <Spinner /> : null}
          {preview !== null && closure !== null ? (
            <>
              {meta.size > 0 ? (
                <div
                  role="note"
                  className="space-y-2 rounded-md border border-warning/50 bg-muted p-3 text-sm"
                >
                  <p className="flex items-center gap-2 font-medium">
                    <TriangleAlertIcon className="size-4 shrink-0" />
                    {gt("Transitive meta skills included. Review before publishing.")}
                  </p>
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {closure.rows
                      .filter(({ ref, path }) => path.length > 1 && meta.has(refKey(ref)))
                      .map(({ path }) => (
                        <li key={path.map(refKey).join(">")} className="wrap-anywhere">
                          {describePath(path)}
                        </li>
                      ))}
                  </ul>
                  <label className="flex items-start gap-2">
                    <Checkbox
                      checked={acknowledged}
                      disabled={busy}
                      onCheckedChange={(checked) =>
                        setAcknowledgedRequest(checked === true ? requestId : null)
                      }
                    />
                    {gt(
                      "I reviewed the transitive meta skills. They are limited to drafts for review.",
                    )}
                  </label>
                </div>
              ) : null}
              <div className="space-y-1">
                <p className="text-sm">
                  {gt("{roots} roots · {packages} packages · {edges} edges · depth {depth}", {
                    roots: preview.assembly.roots.length,
                    packages: preview.assembly.nodes.length,
                    edges: preview.assembly.edges.length,
                    depth: closure.maxDepth,
                  })}
                </p>
                <div className="flex min-w-0 items-center gap-2">
                  <code className="wrap-anywhere font-mono text-xs text-muted-foreground">
                    {preview.assembly.assemblyHash}
                  </code>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Copy assembly hash")}
                    onClick={() => copyToClipboard(preview.assembly.assemblyHash, undefined)}
                  >
                    {isCopied ? <CheckIcon /> : <CopyIcon />}
                  </Button>
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <section className="min-w-0 space-y-2">
                  <h3 className="text-sm font-medium">{gt("Dependency tree")}</h3>
                  {closure.rows.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {gt("No skill roots selected.")}
                    </p>
                  ) : null}
                  <ul className="space-y-1">
                    {closure.rows.map(({ ref, path, repeated }) => (
                      <li
                        key={path.map(refKey).join(">")}
                        className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs"
                        style={{ paddingInlineStart: (path.length - 1) * 12 }}
                      >
                        <span className="wrap-anywhere">{describe(ref)}</span>
                        {repeated ? (
                          <Badge size="sm" variant="secondary">
                            {gt("Reused")}
                          </Badge>
                        ) : null}
                        {indirect.has(refKey(ref)) ? (
                          <Badge size="sm" variant="outline">
                            {gt("Indirect")}
                          </Badge>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </section>
                <section className="min-w-0 space-y-2">
                  <h3 className="text-sm font-medium">{gt("Changes from the current revision")}</h3>
                  {!hasChanges ? (
                    <p className="text-xs text-muted-foreground">{gt("No skill changes.")}</p>
                  ) : null}
                  <ul className="space-y-1 text-xs">
                    {diff?.added.map((ref) => (
                      <li key={refKey(ref)}>{gt("Added {skill}", { skill: describe(ref) })}</li>
                    ))}
                    {diff?.removed.map((ref) => (
                      <li key={refKey(ref)}>{gt("Removed {skill}", { skill: describe(ref) })}</li>
                    ))}
                    {diff?.changed.map(({ before, after }) => (
                      <li key={refKey(after)}>
                        {gt("Changed {before} to {after}", {
                          before: describe(before),
                          after: describe(after),
                        })}
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {gt("Cancel")}
          </Button>
          <DialogAction
            disabled={busy || !canPublish || preview === null || (meta.size > 0 && !acknowledged)}
            onClick={onConfirm}
          >
            {busy ? <Spinner /> : null}
            {gt("Publish expert")}
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
