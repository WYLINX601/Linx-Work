import { ProviderDriverKind, ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";

import { type ExpertAdmission } from "./ExpertAdmission.ts";
import { makeExpertModelCatalog } from "./ExpertModelCatalog.ts";
import { makeExpertAvailabilitySnapshot } from "./ExpertAvailabilitySnapshot.ts";
import { classifyExpertModelStartFailure, evaluateExpertModelPolicy } from "./ExpertModelPolicy.ts";

const instanceId = ProviderInstanceId.make("claude");
const driver = ProviderDriverKind.make("claudeAgent");
const selection: ModelSelection = { instanceId, model: "claude-opus-5-5" };
const admission = (standalone: ExpertAdmission["byEntry"]["standalone"]): ExpertAdmission => ({
  version: 1,
  instanceId,
  driver,
  admissionRevision: "admission-1",
  byEntry: {
    standalone,
    "direct-member-root": standalone,
    "delegated-child": standalone,
    "coordinator-root": standalone,
    "isolated-replay": standalone,
  },
});
const makeSnapshot = (freshness: "live" | "retained", capabilities: unknown = undefined) =>
  makeExpertAvailabilitySnapshot({
    admission: admission({ state: "ready" }),
    catalog: makeExpertModelCatalog({
      instanceId,
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities:
            capabilities === undefined
              ? null
              : {
                  optionDescriptors: capabilities as NonNullable<
                    Extract<
                      Parameters<
                        typeof makeExpertModelCatalog
                      >[0]["models"][number]["capabilities"],
                      { optionDescriptors?: unknown }
                    >
                  >["optionDescriptors"],
                },
        },
      ],
      retainedSlugs: freshness === "retained" ? new Set(["claude-opus-5-5"]) : new Set(),
    }),
  });

it("keeps live and retained models selectable through the same policy", () => {
  for (const freshness of ["live", "retained"] as const) {
    const result = evaluateExpertModelPolicy({
      snapshot: makeSnapshot(freshness),
      entry: "standalone",
      selection,
    });
    expect(result.allowed).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.freshness).toBe(freshness);
    expect(result.options).toBe("valid");
  }
});

it("distinguishes admission, project, binding, catalog and option failures", () => {
  const blockedAdmission = makeExpertAvailabilitySnapshot({
    admission: admission({ state: "blocked", reason: "AUTH_REQUIRED" }),
    catalog: makeSnapshot("live").catalog,
  });
  const admissionResult = evaluateExpertModelPolicy({
    snapshot: blockedAdmission,
    entry: "standalone",
    selection,
  });
  expect(admissionResult.reason).toBe("EXPERT_ADMISSION_BLOCKED");
  expect(admissionResult.admissionReason).toBe("AUTH_REQUIRED");

  expect(
    evaluateExpertModelPolicy({
      snapshot: makeSnapshot("live"),
      entry: "standalone",
      selection,
      projectDisabled: true,
    }).reason,
  ).toBe("PROJECT_DISABLED");
  expect(
    evaluateExpertModelPolicy({
      snapshot: makeSnapshot("live"),
      entry: "standalone",
      selection,
      bindingLocked: true,
    }).reason,
  ).toBe("BINDING_LOCKED");
  expect(
    evaluateExpertModelPolicy({
      snapshot: makeSnapshot("live"),
      entry: "standalone",
      selection: { ...selection, model: "absent-model" },
    }).reason,
  ).toBe("MODEL_NOT_IN_CATALOG");
});

it("validates known options, rejects invalid options, and defers unknown retained options", () => {
  const capabilities = [
    {
      id: "effort",
      label: "Effort",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
  ];
  const withOptions = (options: ModelSelection["options"], retained = false) =>
    evaluateExpertModelPolicy({
      snapshot: makeSnapshot(retained ? "retained" : "live", capabilities),
      entry: "standalone",
      selection: {
        ...selection,
        ...(options === undefined ? {} : { options }),
      },
    });

  expect(withOptions([{ id: "effort", value: "high" }])).toMatchObject({
    allowed: true,
    options: "valid",
  });
  expect(withOptions([{ id: "effort", value: "extreme" }])).toMatchObject({
    allowed: false,
    reason: "MODEL_OPTIONS_INVALID",
    options: "invalid",
  });
  expect(withOptions([{ id: "thinking", value: "deep" }], false)).toMatchObject({
    allowed: false,
    reason: "MODEL_OPTIONS_INVALID",
  });
  expect(withOptions([{ id: "thinking", value: "deep" }], true)).toMatchObject({
    allowed: true,
    reason: null,
    options: "deferred",
  });
});

it("reports catalog changes and preserves explicit startup failure reasons", () => {
  const snapshot = makeSnapshot("live");
  expect(
    evaluateExpertModelPolicy({
      snapshot,
      entry: "standalone",
      selection,
      expectedSnapshotRevision: "stale",
    }).reason,
  ).toBe("CATALOG_CHANGED");
  expect(
    evaluateExpertModelPolicy({
      snapshot,
      entry: "standalone",
      selection,
      startupFailure: "MODEL_UNAVAILABLE_AT_START",
    }).reason,
  ).toBe("MODEL_UNAVAILABLE_AT_START");

  expect(
    classifyExpertModelStartFailure(
      new Error("The provider rejected model 'missing-model' as unavailable."),
    ),
  ).toBe("MODEL_UNAVAILABLE_AT_START");
  expect(
    classifyExpertModelStartFailure(
      new Error("The provider rejected reasoning effort as unsupported."),
    ),
  ).toBe("MODEL_OPTIONS_UNSUPPORTED_AT_START");
});
