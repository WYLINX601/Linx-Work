import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useMatches, useParams } from "@tanstack/react-router";
import { useState } from "react";

import {
  getAppModalReturnThreadTarget,
  getAppModalReturnProjectKey,
  isAppModalPage,
} from "../components/sidebar/mainAppLocation";
import { readRouteProjectKey, type ThreadRouteTarget } from "../threadRoutes";
import { useThreadRouteTarget } from "./useThreadRouteTarget";

function threadRouteTargetKey(target: ThreadRouteTarget | null) {
  if (!target) return null;
  return target.kind === "server" ? scopedThreadKey(target.threadRef) : target.draftId;
}

/** Settings and Usage render over the thread that opened them; that thread stays the shown one. */
export function useShownThreadRouteTarget() {
  const routeTarget = useThreadRouteTarget();
  const projectKey = useParams({ strict: false, select: readRouteProjectKey });
  // Read matches, not location, so this agrees with the params useThreadRouteTarget reads.
  const modalOpen = useMatches({
    select: (matches) => matches.some((match) => isAppModalPage(match.pathname)),
  });
  const [background, setBackground] = useState(() =>
    modalOpen
      ? { target: getAppModalReturnThreadTarget(), projectKey: getAppModalReturnProjectKey() }
      : { target: routeTarget, projectKey },
  );
  if (
    !modalOpen &&
    (threadRouteTargetKey(background.target) !== threadRouteTargetKey(routeTarget) ||
      background.projectKey !== projectKey)
  ) {
    setBackground({ target: routeTarget, projectKey });
  }
  return {
    shownTarget: modalOpen ? background.target : routeTarget,
    shownProjectKey: modalOpen ? background.projectKey : projectKey,
    modalOpen,
  };
}
