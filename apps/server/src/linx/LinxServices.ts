import * as Layer from "effect/Layer";

import { layer as t3ThreadLauncherLayer } from "./adapters/t3/ThreadLauncher.ts";
import { layer as expertDefinitionLayer } from "./expert/ExpertDefinitionService.ts";
import { layer as storageLayer } from "./LinxMcpServices.ts";
import { layer as suiteLaunchLayer } from "./suite/SuiteLaunchService.ts";
import { layer as suiteContextLayer } from "./suite/SuiteContextService.ts";
import { layer as suiteMemberLayer } from "./suite/SuiteMemberService.ts";
import { layer as launchLayer } from "./thread/LinxLaunchService.ts";

const definitions = expertDefinitionLayer;
const launch = launchLayer.pipe(Layer.provide(t3ThreadLauncherLayer), Layer.provide(definitions));
const suiteLaunch = suiteLaunchLayer.pipe(Layer.provide(t3ThreadLauncherLayer));

export const layer = Layer.mergeAll(definitions, launch, suiteLaunch).pipe(
  Layer.provideMerge(storageLayer),
);

export const layerSuiteContext = suiteContextLayer.pipe(Layer.provide(storageLayer));
export const layerProduction = Layer.mergeAll(
  layer,
  suiteMemberLayer.pipe(
    Layer.provide(t3ThreadLauncherLayer),
    Layer.provideMerge(layerSuiteContext),
    Layer.provide(storageLayer),
  ),
);
