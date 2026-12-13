import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { refreshSuiteWorkspaceCatalogs } from "./linxSuite";

export const previewExpertArchive = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:preview-expert-archive",
  tag: WS_METHODS.linxSuitesListV2,
});

export const studioSuitesV2 = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:studio-suites-v2",
  tag: WS_METHODS.linxSuitesListV2,
  staleTimeMs: 0,
});

export const studioSuiteRevisionV2 = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:studio-suite-revision-v2",
  tag: WS_METHODS.linxSuitesGetRevisionV2,
  staleTimeMs: 0,
});

export const publishStudioSuiteV2 = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:publish-suite-v2",
  tag: WS_METHODS.linxSuitesPublishV2,
  onSuccess: (_target, registry) => Effect.sync(() => refreshSuiteWorkspaceCatalogs(registry)),
});

export const archiveStudioSuiteV2 = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:archive-suite-v2",
  tag: WS_METHODS.linxSuitesArchiveV2,
  onSuccess: (_target, registry) => Effect.sync(() => refreshSuiteWorkspaceCatalogs(registry)),
});

export const previewStudioSuiteManuals = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:preview-suite-manuals",
  tag: WS_METHODS.linxSuitesPreviewSuiteManuals,
});

export const publishStudioSuiteManuals = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:publish-suite-manuals",
  tag: WS_METHODS.linxSuitesPublishSuiteManuals,
  onSuccess: (_target, registry) => Effect.sync(() => refreshSuiteWorkspaceCatalogs(registry)),
});

export const studioManualSource = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:studio-manual-source",
  tag: WS_METHODS.linxSkillsGetByRef,
  staleTimeMs: 0,
});

export const studioManualBundle = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:studio-manual-bundle",
  tag: WS_METHODS.linxSkillsExportBundle,
  staleTimeMs: 0,
});
