import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const suiteLaunchEnabled = Config.Boolean("LINX_ENABLE_SUITE_EXECUTION").pipe(
  Config.withDefault(false),
  Effect.orDie,
);
