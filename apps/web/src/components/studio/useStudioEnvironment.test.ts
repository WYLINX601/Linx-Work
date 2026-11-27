import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveStudioEnvironment,
  validateStudioRouteSearch,
  type StudioEnvironmentSummary,
} from "./useStudioEnvironment";

function makeEnvironment(
  id: string,
  label: string,
  phase: "connected" | "disconnected" | "connecting" = "connected",
): StudioEnvironmentSummary {
  return {
    environmentId: EnvironmentId.make(id),
    label,
    connection: { phase },
  } as unknown as StudioEnvironmentSummary;
}

describe("studio environment resolution", () => {
  const primary = makeEnvironment("env-1", "Primary", "connected");
  const secondary = makeEnvironment("env-2", "Secondary", "connected");
  const offline = makeEnvironment("env-offline", "Offline Machine", "disconnected");

  it("validates and trims the optional environment search param", () => {
    expect(validateStudioRouteSearch({ environment: " env-2 " })).toEqual({
      environment: "env-2",
    });
    expect(validateStudioRouteSearch({ environment: "   " })).toEqual({});
    expect(validateStudioRouteSearch({ environment: 123 })).toEqual({});
    expect(validateStudioRouteSearch({})).toEqual({});
  });

  it("keeps an explicit environment loading while the catalog is still warming up", () => {
    expect(
      resolveStudioEnvironment({
        requestedEnvironment: "env-2",
        environments: [primary],
        primaryEnvironmentId: primary.environmentId,
        isReady: false,
      }),
    ).toEqual({
      status: "loading",
      requestedEnvironmentId: EnvironmentId.make("env-2"),
    });
  });

  it("never silently falls back when an explicitly requested environment is offline", () => {
    const resolved = resolveStudioEnvironment({
      requestedEnvironment: "env-offline",
      environments: [primary, offline],
      primaryEnvironmentId: primary.environmentId,
      isReady: true,
    });
    expect(resolved).toEqual({
      status: "disconnected",
      environment: offline,
      environmentId: offline.environmentId,
      fallbackEnvironment: primary,
    });
  });

  it("reports unavailable with an explicit fallback when the requested environment does not exist", () => {
    const resolved = resolveStudioEnvironment({
      requestedEnvironment: "missing-env",
      environments: [primary, secondary],
      primaryEnvironmentId: primary.environmentId,
      isReady: true,
    });
    expect(resolved).toEqual({
      status: "unavailable",
      requestedEnvironmentId: EnvironmentId.make("missing-env"),
      fallbackEnvironment: primary,
    });
  });

  it("prefers the primary connected environment when no environment query is set", () => {
    expect(
      resolveStudioEnvironment({
        requestedEnvironment: undefined,
        environments: [secondary, primary],
        primaryEnvironmentId: primary.environmentId,
        isReady: true,
      }),
    ).toEqual({
      status: "ready",
      environment: primary,
      environmentId: primary.environmentId,
    });
  });

  it("falls back to the first connected environment when primary is offline and no query is set", () => {
    expect(
      resolveStudioEnvironment({
        requestedEnvironment: undefined,
        environments: [offline, secondary],
        primaryEnvironmentId: offline.environmentId,
        isReady: true,
      }),
    ).toEqual({
      status: "ready",
      environment: secondary,
      environmentId: secondary.environmentId,
    });
  });

  it("returns empty when ready with no environments", () => {
    expect(
      resolveStudioEnvironment({
        requestedEnvironment: undefined,
        environments: [],
        primaryEnvironmentId: null,
        isReady: true,
      }),
    ).toEqual({ status: "empty" });
  });
});
