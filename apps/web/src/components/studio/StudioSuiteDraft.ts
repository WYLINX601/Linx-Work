import type {
  LinxSuiteV2Configuration,
  LinxSuiteV2Revision,
  LinxSuiteV2Seat,
  LinxIdentityIcon,
  LinxSuiteManual,
} from "@t3tools/contracts";
import { randomUUID } from "../../lib/utils";

export type Manual = LinxSuiteManual;
export type Draft = Omit<LinxSuiteV2Configuration, "workflows"> & {
  manuals: readonly Manual[];
  icon: LinxIdentityIcon | null;
};
export type Seat = LinxSuiteV2Seat;
export type Reference = Draft["referenceSelectors"][number];
export function blankSeat<R extends LinxSuiteV2Seat["roleType"]>(roleType: R) {
  return {
    roleType,
    enabled: true as const,
    memberKey:
      roleType === "coordinator" ? "coordinator" : `specialist-${randomUUID().slice(0, 12)}`,
    expertId: "",
    expertRevision: 1,
    title: "",
    responsibilities: "",
  };
}

function blankSuite(): LinxSuiteV2Configuration {
  return {
    name: "",
    instructions: "",
    coordinator: blankSeat("coordinator"),
    specialists: [blankSeat("specialist")],
    referenceSelectors: [],
    workflows: [],
    policy: {
      sandbox: "read-only",
      workspaceIsolation: "shared",
      maxActiveDelegations: 4,
      approval: "never",
    },
  };
}

export function fromRevision(
  initial: (LinxSuiteV2Revision & { icon?: LinxIdentityIcon | null }) | null,
): Draft {
  const { workflows, ...configuration } = initial?.configuration ?? blankSuite();
  return {
    ...configuration,
    icon: initial?.icon ?? null,
    manuals: (workflows ?? []).map((entry) => ({ ...entry, kind: "bind" })),
  };
}
export function previewInput(
  { manuals, icon, ...configuration }: Draft,
  initial: LinxSuiteV2Revision | null,
) {
  return {
    ...(initial ? { suiteId: initial.suiteId, expectedRevision: initial.revision } : {}),
    configuration: { ...configuration, name: configuration.name.trim() },
    manuals,
    icon,
  };
}
export function restrictSeat<T extends Seat>(seat: T): T {
  const next: { -readonly [K in keyof T]: T[K] } = { ...seat };
  if (next.sandbox === "workspace-write") delete next.sandbox;
  if (next.runtimeMode === "auto-accept-edits") next.runtimeMode = "approval-required";
  return next;
}
export function changeSandbox(draft: Draft, sandbox: Draft["policy"]["sandbox"]): Draft {
  const locked = sandbox === "read-only";
  const nextSandbox = sandbox ?? "read-only";
  return {
    ...draft,
    policy: {
      ...draft.policy,
      sandbox: nextSandbox,
      workspaceIsolation: locked ? "shared" : "worktree",
      approval: "never",
    },
    ...(draft.coordinator === undefined
      ? {}
      : {
          coordinator: locked ? restrictSeat(draft.coordinator) : draft.coordinator,
        }),
    specialists: locked ? draft.specialists.map(restrictSeat) : draft.specialists,
  };
}
export function setSeat(draft: Draft, index: number, seat: Seat | null): Draft {
  const old = index < 0 ? draft.coordinator : draft.specialists[index];
  const specialists = [...draft.specialists];
  if (seat?.roleType === "specialist") specialists[index] = seat;
  if (!seat && index >= 0) specialists.splice(index, 1);
  const { coordinator: _coordinator, ...rest } = draft;
  const next: Draft = {
    ...rest,
    ...(seat?.roleType === "coordinator"
      ? { coordinator: seat }
      : !seat && index < 0
        ? {}
        : draft.coordinator === undefined
          ? {}
          : { coordinator: draft.coordinator }),
    specialists,
    referenceSelectors:
      old && old.memberKey !== seat?.memberKey
        ? draft.referenceSelectors.map((ref) => ({
            ...ref,
            requiredFor: ref.requiredFor.filter((key) => key !== old.memberKey),
          }))
        : draft.referenceSelectors,
  };
  return next;
}
export function scopeOf(draft: Draft) {
  const enabled = [
    ...(draft.coordinator === undefined ? [] : [draft.coordinator]),
    ...draft.specialists,
  ].filter((s) => s.enabled);
  const required = enabled.filter((s) =>
    draft.referenceSelectors.some((r) => r.requiredFor.includes(s.memberKey)),
  );
  const sandbox = draft.policy.sandbox ?? "read-only";
  const isolation = draft.policy.workspaceIsolation ?? "shared";
  return {
    enabled,
    required,
    project: sandbox !== "read-only" || isolation !== "shared",
    readOnly: enabled.filter((s) => (s.sandbox ?? sandbox) === "read-only"),
  };
}
