import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { mSource } from "gt-react";
import { readLocalApi } from "../../localApi";

import type { RightPanelSurface } from "../../rightPanelStore";
import {
  hasBlockedFileDraft,
  hasDiscardableBlockedFileDraft,
  type FileSaveTarget,
} from "../files/fileSaveSessions";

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

export function confirmBlockedRightPanelDraft(
  input: Parameters<typeof blockedDraftTargetForSurfaceChange>[0],
): Promise<boolean> | null {
  const target = blockedDraftTargetForSurfaceChange(input);
  if (target === null || !hasBlockedFileDraft(target)) return null;
  const localApi = readLocalApi();
  if (localApi === undefined) return null;
  const message = hasDiscardableBlockedFileDraft(target)
    ? mSource(
        msg(
          "This canvas is larger than the 10 MiB save limit. Switching tabs will discard its unsaved changes.",
        ),
      )
    : mSource(
        msg(
          "A protected block prevents these changes from being saved. Switch tabs anyway? Your draft is kept until you reopen it.",
        ),
      );
  return localApi.dialogs.confirm(message, { variant: "destructive" }).then(
    (confirmed) => confirmed,
    () => false,
  );
}
