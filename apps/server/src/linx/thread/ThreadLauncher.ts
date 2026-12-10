import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { LinxFailure, LinxLaunchThreadInput } from "@t3tools/contracts";

import type { FrozenSkillAccess, IsolatedSkillEnvironment } from "../skill/SkillPackageService.ts";

export interface LinxThreadLaunchRequest {
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly input: LinxLaunchThreadInput;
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
    /** Null until the adapter can enforce and verify the selected run's isolation. */
    readonly isolatedSkillEnvironment: (
      input: LinxLaunchThreadInput,
    ) => Effect.Effect<IsolatedSkillEnvironment | null, LinxFailure>;
    readonly launch: (
      request: LinxThreadLaunchRequest,
    ) => Effect.Effect<LinxThreadLaunchOutcome, LinxFailure>;
  }
>()("t3/linx/thread/ThreadLauncher") {}
