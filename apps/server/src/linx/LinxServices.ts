import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Layer from "effect/Layer";

import { layerFromApplicationReceipts } from "../orchestration-v2/CommandReceiptStore.ts";
import { layer as t3ThreadLauncherLayer } from "./adapters/t3/ThreadLauncher.ts";
import { layer as expertDefinitionLayer } from "./expert/ExpertDefinitionService.ts";
import { layer as storageLayer } from "./LinxMcpServices.ts";
import {
  SuiteV2DelegationService,
  layer as suiteV2DelegationLayer,
} from "./suite/SuiteV2DelegationService.ts";
import { layer as suiteLaunchLayer } from "./suite/SuiteLaunchService.ts";
import { layer as suiteArtifactLayer } from "./suite/SuiteArtifactService.ts";
import { layer as suiteDraftLayer } from "./suite/SuiteDraftStore.ts";
import { layer as suiteGateLayer } from "./suite/SuiteGateStore.ts";
import { SuiteContextService, layer as suiteContextLayer } from "./suite/SuiteContextService.ts";
import { layer as suiteMemberLayer } from "./suite/SuiteMemberService.ts";
import {
  SuiteProjectIndexRefresh,
  layer as suiteProjectIndexRefreshLayer,
} from "./suite/SuiteProjectIndexRefresh.ts";
import {
  SuiteResourceRetention,
  layer as suiteResourceRetentionLayer,
} from "./suite/SuiteResourceRetention.ts";
import { layer as launchLayer } from "./thread/LinxLaunchService.ts";

const definitions = expertDefinitionLayer;
const launch = launchLayer.pipe(Layer.provide(t3ThreadLauncherLayer), Layer.provide(definitions));
const suiteLaunch = suiteLaunchLayer.pipe(Layer.provide(t3ThreadLauncherLayer));

export const layer = Layer.mergeAll(definitions, launch, suiteLaunch).pipe(
  Layer.provideMerge(storageLayer),
);

export const layerSuiteContext = suiteContextLayer.pipe(Layer.provide(storageLayer));
export const layerSuiteGate = suiteGateLayer.pipe(Layer.provide(storageLayer));
const suiteProjectIndexRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const index = yield* SuiteProjectIndexRefresh;
    yield* index
      .reconcile()
      .pipe(
        Effect.ignore({ log: true }),
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.forkScoped,
      );
  }),
).pipe(Layer.provideMerge(suiteProjectIndexRefreshLayer));

const suiteCollaboration = suiteArtifactLayer.pipe(
  Layer.provide(suiteProjectIndexRefresh),
  Layer.provideMerge(Layer.mergeAll(suiteDraftLayer, suiteGateLayer)),
  Layer.provide(layerSuiteContext),
  Layer.provide(storageLayer),
);

const suiteDelegation = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* SuiteV2DelegationService;
    yield* service
      .reconcile()
      .pipe(
        Effect.ignore({ log: true }),
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.forkScoped,
      );
  }),
).pipe(Layer.provideMerge(suiteV2DelegationLayer));

const reconcileClosedContexts = Layer.effectDiscard(
  Effect.gen(function* () {
    const contexts = yield* SuiteContextService;
    yield* contexts
      .reconcileClosed()
      .pipe(
        Effect.ignore({ log: true }),
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.forkScoped,
      );
  }),
).pipe(Layer.provide(layerSuiteContext));

const sweepSuiteResources = Layer.effectDiscard(
  Effect.gen(function* () {
    const retention = yield* SuiteResourceRetention;
    yield* retention
      .sweep()
      .pipe(
        Effect.ignore({ log: true }),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.forkScoped,
      );
  }),
).pipe(Layer.provide(suiteResourceRetentionLayer), Layer.provide(storageLayer));

export const layerProduction = Layer.mergeAll(
  layer,
  reconcileClosedContexts,
  sweepSuiteResources,
  suiteDelegation.pipe(
    Layer.provide(layerFromApplicationReceipts),
    Layer.provideMerge(suiteCollaboration),
    Layer.provide(layerSuiteContext),
    Layer.provide(storageLayer),
  ),
  suiteMemberLayer.pipe(
    Layer.provide(t3ThreadLauncherLayer),
    Layer.provideMerge(layerSuiteContext),
    Layer.provide(storageLayer),
  ),
);
