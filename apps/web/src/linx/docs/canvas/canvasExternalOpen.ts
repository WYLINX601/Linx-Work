import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import { m } from "~/i18n/messages";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";

export interface CanvasExternalOpen {
  readonly canOpen: boolean;
  readonly open: () => void;
}

/**
 * Opens a workspace file in an editor installed on the environment host. The button that calls
 * this must render only while `canOpen` is true: the environment reports which editors it can
 * launch, and opening additionally needs orchestration operate permission.
 */
export function useCanvasExternalOpen(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): CanvasExternalOpen {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const availableEditors = serverConfig?.availableEditors ?? [];
  const openInEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOpen = canOperate && availableEditors.length > 0;
  const targetPath = resolvePathLinkTarget(relativePath, cwd);

  return {
    canOpen,
    open: () => {
      if (!canOpen) return;
      void openInEditor(targetPath).then((result) => {
        if (result._tag !== "Failure") return;
        toastManager.add({
          type: "error",
          title: m(msg("Could not open this file in an external app.")),
          description: relativePath,
        });
      });
    },
  };
}
