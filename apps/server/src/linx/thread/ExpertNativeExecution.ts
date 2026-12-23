import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import {
  decodeStoredTaskPermission,
  isMalformedStoredTaskPermission,
} from "../suite/SuiteTaskPermission.ts";
import type { LinxThreadBinding } from "./ThreadBindingRepository.ts";

export interface ExpertNativeExecutionInput {
  readonly binding: LinxThreadBinding;
  readonly policy: ProviderAdapterRuntimePolicy;
}

export type ExpertNativeExecution =
  | {
      readonly mode: "native";
      readonly policy: ProviderAdapterRuntimePolicy;
    }
  | { readonly mode: "toolkit"; readonly reason: string };

/**
 * Experts inherit the target thread's runtime policy directly. Only structural constraints
 * (historical replay, unverified identity, or an explicit read-only sandbox) keep them on
 * the authenticated read-only Toolkit.
 */
export const resolveExpertNativeExecution = (
  input: ExpertNativeExecutionInput,
): Effect.Effect<ExpertNativeExecution> =>
  Effect.sync(() => {
    if (input.policy.isolatedReplayInputSha256 !== undefined) {
      return { mode: "toolkit", reason: "replay" } satisfies ExpertNativeExecution;
    }
    if (input.binding.snapshotId.length === 0) {
      return { mode: "toolkit", reason: "unverified-identity" } satisfies ExpertNativeExecution;
    }
    if (input.policy.sandboxPolicy !== undefined && isReadOnlySandbox(input.policy.sandboxPolicy)) {
      return { mode: "toolkit", reason: "read-only-runtime-mode" } satisfies ExpertNativeExecution;
    }
    if (isMalformedStoredTaskPermission(input.binding.taskPermissionJson)) {
      return {
        mode: "toolkit",
        reason: "malformed-task-permission",
      } satisfies ExpertNativeExecution;
    }
    if (input.binding.taskPermissionJson != null) {
      const taskPermission = decodeStoredTaskPermission(input.binding.taskPermissionJson);
      if (
        taskPermission === null ||
        taskPermission.chat !== true ||
        taskPermission.read !== true ||
        taskPermission.projectWrite !== true ||
        taskPermission.scratchWrite === true
      ) {
        return {
          mode: "toolkit",
          reason: "task-permission-denied",
        } satisfies ExpertNativeExecution;
      }
    }
    return {
      mode: "native",
      policy: input.policy,
    } satisfies ExpertNativeExecution;
  }).pipe(Effect.withSpan("linx.expert.nativeExecution"));

const isReadOnlySandbox = (sandbox: unknown) =>
  typeof sandbox === "object" &&
  sandbox !== null &&
  "type" in sandbox &&
  (sandbox as { readonly type?: unknown }).type === "readOnly";
