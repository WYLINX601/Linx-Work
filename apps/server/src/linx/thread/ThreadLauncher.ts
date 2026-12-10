import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { LinxFailure, LinxLaunchThreadInput, ModelSelection } from "@t3tools/contracts";

import type { FrozenSkillAccess, IsolatedSkillEnvironment } from "../skill/SkillPackageService.ts";

export type ResolvedLinxLaunchInput = LinxLaunchThreadInput & {
  readonly modelSelection: ModelSelection;
};

export interface LinxStandaloneContext {
  readonly snapshotId: string;
  readonly roleType: "coordinator" | "specialist";
  readonly persona: string;
  readonly instructions: string;
  readonly assemblyHash: string;
  readonly skills: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  readonly references: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
  readonly nativeTools: ReadonlyArray<string>;
}

export interface LinxThreadLaunchRequest {
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly input: ResolvedLinxLaunchInput;
  readonly expertContext?: LinxStandaloneContext;
  readonly skillAccess?: FrozenSkillAccess;
}

export interface LinxThreadLaunchOutcome {
  readonly resumed: boolean;
  readonly runId: string | null;
}

/** The only T3 launch dependency allowed outside `adapters/t3`. */
export class ThreadLauncher extends Context.Service<
  ThreadLauncher,
  {
    readonly assertProjectAccess?: (
      input: LinxLaunchThreadInput,
    ) => Effect.Effect<void, LinxFailure>;
    readonly resolveExpertModel?: (
      input: LinxLaunchThreadInput,
      preferred: ModelSelection | null,
    ) => Effect.Effect<ModelSelection, LinxFailure>;
    /** Null until the adapter can enforce and verify the selected run's isolation. */
    readonly isolatedSkillEnvironment: (
      input: ResolvedLinxLaunchInput,
    ) => Effect.Effect<IsolatedSkillEnvironment | null, LinxFailure>;
    readonly launch: (
      request: LinxThreadLaunchRequest,
    ) => Effect.Effect<LinxThreadLaunchOutcome, LinxFailure>;
  }
>()("t3/linx/thread/ThreadLauncher") {}
