import { Fragment } from "react";

import type { LinxDocPreviewProps } from "./types";
import { resolveLinxDocView } from "./viewRegistry";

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
  return (
    <Fragment key={`${props.environmentId}\u0000${props.cwd}\u0000${props.relativePath}`}>
      {view.render(viewProps)}
    </Fragment>
  );
}
