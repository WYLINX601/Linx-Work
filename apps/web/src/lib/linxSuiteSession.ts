import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts";

export interface SuiteSessionCapabilities {
  /** The object was complete and understood, or the legacy contract was usable. */
  readonly supported: boolean;
  readonly manage: boolean;
  readonly projectLaunch: boolean;
  readonly scratchLaunch: boolean;
  readonly history: boolean;
  readonly replay: boolean;
  /** True only when the legacy protocol is in use, so new request fields must be omitted. */
  readonly legacy: boolean;
}

const closed: SuiteSessionCapabilities = {
  supported: false,
  manage: false,
  projectLaunch: false,
  scratchLaunch: false,
  history: false,
  replay: false,
  legacy: false,
};

/**
 * Reads the all-or-nothing Suite session contract. A present but partial or unknown-version
 * object is a refusal, not a reason to fall back to the legacy execution switch.
 */
export function resolveSuiteSessionCapabilities(
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
): SuiteSessionCapabilities {
  if (!capabilities) return closed;
  const session = capabilities.linxSuiteSession;
  if (session !== undefined) {
    if (
      session.version !== 1 ||
      typeof session.manage !== "boolean" ||
      typeof session.projectLaunch !== "boolean" ||
      typeof session.scratchLaunch !== "boolean" ||
      typeof session.history !== "boolean" ||
      typeof session.replay !== "boolean"
    ) {
      return closed;
    }
    return {
      supported:
        session.manage ||
        session.projectLaunch ||
        session.scratchLaunch ||
        session.history ||
        session.replay,
      manage: session.manage,
      projectLaunch: session.projectLaunch,
      scratchLaunch: session.scratchLaunch,
      history: session.history,
      replay: session.replay,
      legacy: false,
    };
  }

  const legacyExecution = capabilities.linxSuiteExecution === true;
  return {
    supported: capabilities.linxSuiteStudio === true || legacyExecution,
    manage: capabilities.linxSuiteStudio === true,
    projectLaunch: legacyExecution,
    scratchLaunch: false,
    history: legacyExecution,
    replay: legacyExecution,
    legacy: true,
  };
}

import type { LinxSuiteDraftLaunch } from "../composerDraftStore";

/** A context receipt advances a start intent without turning it into a user-selected resume. */
export function suiteLaunchIntent(launch: LinxSuiteDraftLaunch) {
  if (launch.workflowId !== undefined) {
    if (!launch.workflowId.trim() || launch.seat.roleType !== "coordinator") return null;
    if (launch.target.kind === "existing" && !launch.contextRequestId) return null;
    return "startWorkflow";
  }
  return launch.target.kind === "existing" && !launch.contextRequestId
    ? "resumeMember"
    : "startMember";
}
