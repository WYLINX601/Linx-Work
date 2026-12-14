import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../../config.ts";
import {
  SUITE_BUILD_ID,
  readSuiteAdmissionManifest,
  type SuiteAdmissionHost,
  suiteAdmissionSnapshot,
} from "./SuiteAdmissionManifest.ts";

export type SuiteSessionScope = "project" | "scratch" | "replay";

export interface SuiteSessionAdmissionValue {
  readonly projectLaunch: boolean;
  readonly scratchLaunch: boolean;
  readonly replay: boolean;
  readonly source: "none" | "development" | "test" | "release";
}

export const noSuiteSessionAdmission: SuiteSessionAdmissionValue = {
  projectLaunch: false,
  scratchLaunch: false,
  replay: false,
  source: "none",
};

export const defaultSuiteSessionAdmission = (
  host: Pick<SuiteAdmissionHost, "os">,
): SuiteSessionAdmissionValue =>
  host.os === "darwin" || host.os === "linux"
    ? {
        projectLaunch: true,
        scratchLaunch: false,
        replay: false,
        source: "release",
      }
    : noSuiteSessionAdmission;

export const admitsSuiteSessionScope = (
  value: SuiteSessionAdmissionValue,
  scope: SuiteSessionScope,
): boolean =>
  scope === "project"
    ? value.projectLaunch
    : scope === "scratch"
      ? value.scratchLaunch
      : value.replay;

const releaseAdmission = Effect.fn("SuiteSessionAdmission.releaseAdmission")(function* (
  host: SuiteAdmissionHost,
) {
  const config = yield* ServerConfig.ServerConfig;
  const manifest = yield* readSuiteAdmissionManifest(config.suiteAdmissionPath);
  if (Option.isNone(manifest)) return defaultSuiteSessionAdmission(host);
  const now = yield* Clock.currentTimeMillis;
  return {
    ...suiteAdmissionSnapshot(manifest.value, host, now),
    source: "release" as const,
  };
});

export class SuiteSessionAdmission extends Context.Service<
  SuiteSessionAdmission,
  {
    readonly snapshot: SuiteSessionAdmissionValue;
    readonly admits: (scope: SuiteSessionScope) => Effect.Effect<boolean>;
  }
>()("t3/linx/suite/SuiteSessionAdmission") {
  static readonly layerOf = (value: SuiteSessionAdmissionValue) =>
    Layer.succeed(SuiteSessionAdmission, makeAdmission(value));

  /**
   * When an admission manifest exists, only exact matching records are admitted.
   * When missing, supported hosts admit project-scoped sessions only, keeping scratch and replay closed.
   */
  static readonly layerForHost = (host: SuiteAdmissionHost) =>
    Layer.effect(
      SuiteSessionAdmission,
      Effect.gen(function* () {
        const value = yield* releaseAdmission(host);
        return makeAdmission(value);
      }),
    );

  /** Development and release hosts require the same measured evidence. */
  static readonly layer = Layer.effect(
    SuiteSessionAdmission,
    Effect.gen(function* () {
      const host = {
        build: SUITE_BUILD_ID,
        os: yield* HostProcess.Platform,
        arch: yield* HostProcess.Architecture,
      };
      return makeAdmission(yield* releaseAdmission(host));
    }),
  );
}

const makeAdmission = (value: SuiteSessionAdmissionValue) =>
  SuiteSessionAdmission.of({
    snapshot: value,
    admits: Effect.fn("SuiteSessionAdmission.admits")((scope: SuiteSessionScope) =>
      Effect.succeed(admitsSuiteSessionScope(value, scope)),
    ),
  });
