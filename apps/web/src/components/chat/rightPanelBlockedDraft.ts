import type { EnvironmentId } from "@t3tools/contracts";

import type { RightPanelSurface } from "../../rightPanelStore";
import type { FileSaveTarget } from "../files/fileSaveSessions";

/**
 * The save-session target a panel transition would leave behind with a blocked
 * protected-block draft. The cwd must be the worktree the editor saves under
 * (`effectiveCwd`), never the project root: save sessions key on that root.
 */
export function blockedDraftTargetForSurfaceChange(input: {
  readonly activeSurface: RightPanelSurface | null;
  readonly environmentId: EnvironmentId;
  readonly effectiveCwd: string | null;
  readonly next: { readonly id?: string; readonly relativePath?: string };
}): FileSaveTarget | null {
  const { activeSurface, environmentId, effectiveCwd, next } = input;
  if (activeSurface?.kind !== "file" || activeSurface.attachment !== undefined) return null;
  if (effectiveCwd === null) return null;
  // Reopening or re-activating the same file is not leaving the draft.
  if (next.id !== undefined && next.id === activeSurface.id) return null;
  if (next.relativePath !== undefined && next.relativePath === activeSurface.relativePath) {
    return null;
  }
  return {
    environmentId,
    cwd: effectiveCwd,
    relativePath: activeSurface.relativePath,
  };
}
