import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import type { LinxThreadBinding } from "./ThreadBindingRepository.ts";

export interface ExpertNativeExecutionInput {
  readonly binding: LinxThreadBinding;
  readonly policy: ProviderAdapterV2RuntimePolicy;
}

export type ExpertNativeExecution =
  | {
      readonly mode: "native";
      readonly policy: ProviderAdapterV2RuntimePolicy;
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
