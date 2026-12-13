import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const expertV2Definition = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:expert-v2-definition",
  tag: WS_METHODS.linxExpertsGetV2,
  staleTimeMs: 0,
});

export const expertRevisionV2 = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:linx:expert-v2-revision",
  tag: WS_METHODS.linxExpertsGetRevisionV2,
});

export const previewExpertClosure = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:expert-v2-preview",
  tag: WS_METHODS.linxExpertsPreviewSkills,
});

export const publishExpertV2 = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:expert-v2-publish",
  tag: WS_METHODS.linxExpertsPublishV2,
});

export const archiveExpertV2 = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:expert-v2-archive",
  tag: WS_METHODS.linxExpertsArchiveV2,
});

export const updateExpertMetadata = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "web:linx:expert-metadata-update",
  tag: WS_METHODS.linxExpertsUpdateMetadata,
});
