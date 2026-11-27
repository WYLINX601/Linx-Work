import { AuthProvidersManageScope, EnvironmentId } from "@t3tools/contracts";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { createContext, useContext } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";

export type StudioEnvironmentSummary = ReturnType<typeof useEnvironments>["environments"][number];

export type StudioSubpagePath =
  | "/studio/experts"
  | "/studio/suites"
  | "/studio/skills"
  | "/studio/mcp";

export interface StudioRouteSearch {
  readonly environment?: string | undefined;
}

export function validateStudioRouteSearch(raw: Record<string, unknown>): StudioRouteSearch {
  return typeof raw.environment === "string" && raw.environment.trim().length > 0
    ? { environment: raw.environment.trim() }
    : {};
}

export type StudioEnvironmentResolution =
  | {
      readonly status: "loading";
      readonly requestedEnvironmentId: EnvironmentId | null;
    }
  | {
      readonly status: "ready";
      readonly environment: StudioEnvironmentSummary;
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly status: "disconnected";
      readonly environment: StudioEnvironmentSummary;
      readonly environmentId: EnvironmentId;
      readonly fallbackEnvironment: StudioEnvironmentSummary | null;
    }
  | {
      readonly status: "unavailable";
      readonly requestedEnvironmentId: EnvironmentId;
      readonly fallbackEnvironment: StudioEnvironmentSummary | null;
    }
  | {
      readonly status: "empty";
    };

export function resolveStudioEnvironment(input: {
  readonly requestedEnvironment: string | undefined;
  readonly environments: ReadonlyArray<StudioEnvironmentSummary>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly isReady: boolean;
}): StudioEnvironmentResolution {
  const { environments, primaryEnvironmentId, isReady } = input;
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const preferredConnected =
    connected.find((environment) => environment.environmentId === primaryEnvironmentId) ??
    connected[0] ??
    null;

  const trimmedRequest = input.requestedEnvironment?.trim();
  if (trimmedRequest && trimmedRequest.length > 0) {
    const requestedEnvironmentId = EnvironmentId.make(trimmedRequest);
    const matched = environments.find(
      (environment) => environment.environmentId === requestedEnvironmentId,
    );
    if (matched) {
      if (matched.connection.phase === "connected") {
        return {
          status: "ready",
          environment: matched,
          environmentId: matched.environmentId,
        };
      }
      return {
        status: "disconnected",
        environment: matched,
        environmentId: matched.environmentId,
        fallbackEnvironment:
          preferredConnected?.environmentId === matched.environmentId ? null : preferredConnected,
      };
    }
    if (!isReady) {
      return {
        status: "loading",
        requestedEnvironmentId,
      };
    }
    return {
      status: "unavailable",
      requestedEnvironmentId,
      fallbackEnvironment: preferredConnected,
    };
  }

  if (preferredConnected) {
    return {
      status: "ready",
      environment: preferredConnected,
      environmentId: preferredConnected.environmentId,
    };
  }

  if (!isReady) {
    return {
      status: "loading",
      requestedEnvironmentId: null,
    };
  }

  const primaryOffline =
    environments.find((environment) => environment.environmentId === primaryEnvironmentId) ??
    environments[0] ??
    null;
  if (primaryOffline) {
    return {
      status: "disconnected",
      environment: primaryOffline,
      environmentId: primaryOffline.environmentId,
      fallbackEnvironment: null,
    };
  }

  return { status: "empty" };
}

export function useStudioEnvironment() {
  const router = useRouter();
  const { pathname, requestedEnvironment } = useRouterState({
    select: (state) => {
      const search = state.location.search as Record<string, unknown>;
      const rawEnvironment = search.environment;
      return {
        pathname: state.location.pathname,
        requestedEnvironment:
          typeof rawEnvironment === "string" && rawEnvironment.trim().length > 0
            ? rawEnvironment.trim()
            : undefined,
      };
    },
  });
  const { environments, isReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const resolution = resolveStudioEnvironment({
    requestedEnvironment,
    environments,
    primaryEnvironmentId,
    isReady,
  });

  const activeEnvironmentId = resolution.status === "ready" ? resolution.environmentId : null;
  const canManage = useEnvironmentScope(activeEnvironmentId, AuthProvidersManageScope);

  const selectEnvironment = (environmentId: EnvironmentId) => {
    const targetPath: StudioSubpagePath =
      pathname === "/studio/suites" || pathname === "/studio/skills" || pathname === "/studio/mcp"
        ? pathname
        : "/studio/experts";
    void router.navigate({
      to: targetPath,
      search: { environment: environmentId },
      replace: true,
    });
  };

  return {
    environments,
    isReady,
    requestedEnvironment,
    resolution,
    canManage,
    selectEnvironment,
  };
}

interface StudioEnvironmentContextValue {
  readonly environmentId: EnvironmentId;
  readonly environment: StudioEnvironmentSummary;
}

const StudioEnvironmentContext = createContext<StudioEnvironmentContextValue | null>(null);

export const StudioEnvironmentProvider = StudioEnvironmentContext.Provider;

export function useResolvedStudioEnvironment(): StudioEnvironmentContextValue {
  const value = useContext(StudioEnvironmentContext);
  if (value === null) {
    throw new Error("useResolvedStudioEnvironment must be used within StudioEnvironmentProvider");
  }
  return value;
}
