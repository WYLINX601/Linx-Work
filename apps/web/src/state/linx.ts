import { randomUUID } from "../lib/utils";
import {
  runStudioSync,
  archiveLinxExpert,
  archiveLinxSkill,
  archiveLinxSuite,
  exportLinxSkillBundle,
  launchLinxSuite,
  saveLinxSuite,
  disableLinxConnection,
  importLinxSkill,
  importLinxSkillBundle,
  launchLinxThread,
  saveLinxConnection,
  saveLinxExpert,
  testLinxConnection,
  uploadLinxAvatar,
} from "@t3tools/client-runtime/operations";
import {
  createEnvironmentCommand,
  runAtomCommand,
  squashAtomCommandFailure,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId, type LinxSuiteContextState } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

// Bumped after a definition save or archive, so already-open threads pick up the new
// name or icon instead of keeping whatever they first read.
const linxIdentityRevision = Atom.make(0);
const refreshOnIdentityChange = () => linxIdentityRevision;

export function refreshLinxIdentityCaches(): void {
  appAtomRegistry.set(linxIdentityRevision, appAtomRegistry.get(linxIdentityRevision) + 1);
}

export const linxExperts = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:experts",
  refreshTrigger: refreshOnIdentityChange,
  tag: WS_METHODS.linxExpertsList,
  staleTimeMs: 0,
});

export const linxThreadBinding = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:binding",
  refreshTrigger: refreshOnIdentityChange,
  tag: WS_METHODS.linxThreadsGetBinding,
  staleTimeMs: 0,
  refreshIntervalMs: 5000,
  isFinal: (binding) => binding?.suite?.lockedProviderInstanceId !== null,
});

const contextCloseReceipts = Atom.family((_key: string) =>
  Atom.make<LinxSuiteContextState | null>(null),
);

export function suiteContextCloseReceipt(environmentId: EnvironmentId, suiteContextId: string) {
  return contextCloseReceipts(JSON.stringify([environmentId, suiteContextId]));
}

export const suiteDelegationPage = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:suite-delegations",
  tag: WS_METHODS.linxSuitesGetContextState,
  refreshIntervalMs: 5000,
  staleTimeMs: 0,
  idleTtlMs: 0,
});

export const linxSuiteContextState = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:suite-context-state",
  tag: WS_METHODS.linxSuitesGetContextState,
  refreshIntervalMs: 5000,
  isFinal: (value) => value.status === "closed",
  staleTimeMs: 0,
});

export const mergeLinxSuiteContextToMain = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:merge-suite-context-to-main",
  tag: WS_METHODS.linxSuitesMergeContextToMain,
});

export const replayLinxRun = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:replay-run",
  tag: WS_METHODS.linxThreadsReplayRun,
});

export const linxRunAudit = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:run-audit",
  tag: WS_METHODS.linxThreadsAuditRun,
  staleTimeMs: 0,
});

export const linxExpertDefinitions = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:expert-definitions",
  refreshTrigger: refreshOnIdentityChange,
  tag: WS_METHODS.linxExpertsListDefinitions,
  staleTimeMs: 0,
});

export const linxExpertDefinition = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:expert-definition",
  refreshTrigger: refreshOnIdentityChange,
  tag: WS_METHODS.linxExpertsGetDefinition,
  staleTimeMs: 0,
});

export const linxSkillPackages = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:skill-packages",
  tag: WS_METHODS.linxSkillsList,
  staleTimeMs: 0,
});

export const linxSkillCatalog = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:skill-catalog",
  tag: WS_METHODS.linxSkillsSearch,
  staleTimeMs: 0,
});

export const linxSuites = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:suites",
  refreshTrigger: refreshOnIdentityChange,
  tag: WS_METHODS.linxSuitesList,
  staleTimeMs: 0,
});

export const linxSuiteDetail = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:suite",
  refreshTrigger: refreshOnIdentityChange,
  tag: WS_METHODS.linxSuitesGet,
  staleTimeMs: 0,
});

export const linxMcpConnections = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:mcp-connections",
  tag: WS_METHODS.linxConnectionsList,
  staleTimeMs: 0,
});

export const linxMcpConnection = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:mcp-connection",
  tag: WS_METHODS.linxConnectionsGet,
  staleTimeMs: 0,
});

export const launchSuiteThread = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:launch-suite",
  execute: launchLinxSuite,
});

export const saveSuite = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:save-suite",
  execute: saveLinxSuite,
});

export const archiveSuite = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:archive-suite",
  execute: archiveLinxSuite,
});

export const launchExpertThread = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:launch",
  execute: launchLinxThread,
});

export const saveExpert = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:save-expert",
  execute: saveLinxExpert,
});

export const archiveExpert = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:archive-expert",
  execute: archiveLinxExpert,
});

export const uploadAvatar = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:upload-avatar",
  execute: uploadLinxAvatar,
});

export const importSkill = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:import-skill",
  execute: importLinxSkill,
});

export const archiveSkill = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:archive-skill",
  execute: archiveLinxSkill,
});

export const exportSkillBundle = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:export-skill-bundle",
  execute: exportLinxSkillBundle,
});

export const importSkillBundle = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:import-skill-bundle",
  execute: importLinxSkillBundle,
});

export const saveConnection = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:save-connection",
  execute: saveLinxConnection,
});

export const testConnection = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:test-connection",
  execute: testLinxConnection,
});

export const disableConnection = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:disable-connection",
  execute: disableLinxConnection,
});

const syncCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:linx:studio-sync",
  execute: runStudioSync,
});
export async function studioSync<T = unknown>(
  environmentId: EnvironmentId,
  method: string,
  input: Record<string, unknown> = {},
): Promise<T> {
  const result = await runAtomCommand(
    appAtomRegistry,
    syncCommand,
    {
      environmentId,
      input: {
        method,
        payload: {
          ...input,
          environmentId,
          clientRequestId:
            typeof input.clientRequestId === "string" ? input.clientRequestId : randomUUID(),
        },
      },
    },
    { reportFailure: false },
  );
  if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  return result.value as T;
}
