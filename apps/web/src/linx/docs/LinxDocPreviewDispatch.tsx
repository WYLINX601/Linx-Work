import type { LinxDocPreviewProps } from "./types";
import { resolveLinxDocView } from "./viewRegistry";

/**
 * The only component FilePreviewPanel hands document files to. It renders nothing until a
 * surface registers, which keeps the host seam inert until Stage 2.
 */
export function LinxDocPreviewDispatch(props: LinxDocPreviewProps) {
  const view = resolveLinxDocView(props.relativePath);
  if (view === null) return null;
  return <>{view.render(props)}</>;
}
