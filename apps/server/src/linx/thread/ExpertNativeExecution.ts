import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import * as ServerConfig from "../../config.ts";
import {
  EXPERT_NATIVE_EXECUTION_BUILD,
  evaluateExpertNativeExecution,
  readExpertNativeExecutionManifest,
} from "./ExpertNativeExecutionAdmission.ts";
import type { LinxThreadBinding } from "./ThreadBindingRepository.ts";

export interface ExpertNativeExecutionInput {
  readonly binding: LinxThreadBinding;
  readonly driver: string;
  readonly driverVersion: string;
  readonly entry: "standalone" | "direct-member-root" | "delegated-child" | "coordinator-root";
  readonly scope: "project" | "scratch";
  readonly policy: ProviderAdapterV2RuntimePolicy;
  readonly now: number;
}

export type ExpertNativeExecution =
  | {
      readonly mode: "native";
      readonly policy: ProviderAdapterV2RuntimePolicy;
    }
  | { readonly mode: "toolkit"; readonly reason: string };

const UNLOCKED = (binding: LinxThreadBinding) =>
  binding.commandPolicyVersion >= 2 || binding.nativeExecutionUnlockedAt !== null;

/**
 * The one place that decides whether an Expert may use the target thread's real command policy.
 * A missing manifest, an exact-key mismatch, a replay, or a read-only sandbox keeps the
 * authenticated read-only Toolkit. Drivers translate this decision and never widen it.
 */
export const resolveExpertNativeExecution = Effect.fn("linx.expert.nativeExecution")(function* (
  input: ExpertNativeExecutionInput,
) {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (input.policy.isolatedReplayInputSha256 !== undefined) {
    return { mode: "toolkit", reason: "replay" } satisfies ExpertNativeExecution;
  }
  if (!UNLOCKED(input.binding)) {
    return { mode: "toolkit", reason: "pre-upgrade-binding" } satisfies ExpertNativeExecution;
  }
  if (input.binding.snapshotId.length === 0 || input.driverVersion.trim().length === 0) {
    return { mode: "toolkit", reason: "unverified-identity" } satisfies ExpertNativeExecution;
  }
  if (Option.isNone(config)) {
    return { mode: "toolkit", reason: "admission-unavailable" } satisfies ExpertNativeExecution;
  }
  if (input.policy.sandboxPolicy !== undefined && isReadOnlySandbox(input.policy.sandboxPolicy)) {
    return { mode: "toolkit", reason: "read-only-runtime-mode" } satisfies ExpertNativeExecution;
  }
  const manifest = yield* readExpertNativeExecutionManifest(
    config.value.expertNativeExecutionAdmissionPath,
  );
  if (Option.isNone(manifest)) {
    return { mode: "toolkit", reason: "no-admission-manifest" } satisfies ExpertNativeExecution;
  }
  const decision = evaluateExpertNativeExecution(
    manifest.value,
    {
      build: EXPERT_NATIVE_EXECUTION_BUILD,
      os: yield* HostProcess.Platform,
      arch: yield* HostProcess.Architecture,
      driver: input.driver,
      driverVersion: input.driverVersion,
      entry: input.entry,
      scope: input.scope,
    },
    input.now,
  );
  if (!decision.admitted) {
    return {
      mode: "toolkit",
      reason: `not-admitted:${decision.reason}`,
    } satisfies ExpertNativeExecution;
  }
  return {
    mode: "native",
    policy: input.policy,
  } satisfies ExpertNativeExecution;
});

const isReadOnlySandbox = (sandbox: unknown) =>
  typeof sandbox === "object" &&
  sandbox !== null &&
  "type" in sandbox &&
  (sandbox as { readonly type?: unknown }).type === "readOnly";
