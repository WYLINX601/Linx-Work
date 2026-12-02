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
  return (
    <Fragment key={`${props.environmentId}\u0000${props.cwd}\u0000${props.relativePath}`}>
      {view.render(props)}
    </Fragment>
  );
}
