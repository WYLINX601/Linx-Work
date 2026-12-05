import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { Fragment } from "react";

import {
  getProjectFileConflictReadAtom,
  getProjectFileContents,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import type { LinxDocPreviewProps } from "./types";
import { headingSourceLine, resolveDocumentLinkPath } from "./documentLinks";
import { resolveLinxDocView } from "./viewRegistry";

async function readDocumentContents(
  props: LinxDocPreviewProps,
  relativePath: string,
): Promise<string | undefined> {
  const cached = getProjectFileContents(props.environmentId, props.cwd, relativePath);
  if (cached !== undefined) return cached;
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileConflictReadAtom(props.environmentId, props.cwd, relativePath),
    { label: "linx.docs.linkTarget", refresh: true },
  );
  if (result._tag !== "Success" || result.value.exists === false) return undefined;
  return result.value.contents;
}

/**
 * The only component FilePreviewPanel hands document files to. The outer key deliberately
 * excludes the workspace mutation id: a different file resets undo and selection state, while
 * an external update of the same file must keep the mounted editor alive.
 */
export function LinxDocPreviewDispatch(props: LinxDocPreviewProps) {
  const view = resolveLinxDocView(props.relativePath);
  if (view === null) return null;
  // Every Markdown entry the host offers (eye/source toggle, line links, a saved source
  // preference) reaches this surface with the host's render preference already false; the
  // controlled raw source keeps the required-revision save session and protected ranges.
  const viewProps = props.renderMarkdown === false ? { ...props, renderMarkdown: false } : props;
  const openDocumentLink = (link: {
    readonly relativePath: string;
    readonly heading: string | null;
  }) => {
    void (async () => {
      const relativePath = resolveDocumentLinkPath(props.relativePath, link.relativePath);
      const line =
        link.heading === null
          ? undefined
          : headingSourceLine(
              (await readDocumentContents(props, relativePath)) ?? "",
              link.heading,
            );
      props.onOpenFile?.(relativePath, line);
    })();
  };
  // The host's actions ride on the props the surface already receives; a separate channel
  // would let the two disagree after the host re-renders.
  return (
    <Fragment key={`${props.environmentId}\u0000${props.cwd}\u0000${props.relativePath}`}>
      {view.render({ ...viewProps, onOpenDocumentLink: openDocumentLink })}
    </Fragment>
  );
}
