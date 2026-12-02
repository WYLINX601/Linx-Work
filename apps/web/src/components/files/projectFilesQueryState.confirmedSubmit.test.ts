import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const registry = vi.hoisted(() => ({
  values: new Map<unknown, unknown>(),
  refreshed: [] as unknown[],
}));

const environment = vi.hoisted(() => {
  const readAtoms = new Map<string, unknown>();
  const optimisticAtoms = new Map<string, unknown>();
  const memo = (atoms: Map<string, unknown>, target: unknown) => {
    const key = JSON.stringify(target);
    const existing = atoms.get(key);
    if (existing !== undefined) return existing;
    const atom = { key };
    atoms.set(key, atom);
    return atom;
  };
  return {
    readFile: vi.fn((target: unknown) => memo(readAtoms, target)),
    optimisticFile: vi.fn((target: unknown) => memo(optimisticAtoms, target)),
  };
});

vi.mock("~/rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => registry.values.get(atom),
    set: (atom: unknown, value: unknown) => registry.values.set(atom, value),
    mount: () => () => undefined,
    refresh: (atom: unknown) => registry.refreshed.push(atom),
  },
}));

vi.mock("~/state/projects", () => ({ projectEnvironment: environment }));

import {
  getProjectFileQueryAtom,
  optimisticFileAtom,
  submitConfirmedProjectFileQueryData,
} from "./projectFilesQueryState";

const ENVIRONMENT_ID = EnvironmentId.make("confirmed-submit");

describe("submitConfirmedProjectFileQueryData", () => {
  it("publishes an adopted disk revision as confirmed, not as a draft", () => {
    registry.values.clear();
    registry.refreshed.length = 0;
    const queryAtom = getProjectFileQueryAtom(
      ENVIRONMENT_ID,
      "/workspace",
      "diagrams/flow.excalidraw",
    );

    submitConfirmedProjectFileQueryData(
      ENVIRONMENT_ID,
      "/workspace",
      "diagrams/flow.excalidraw",
      "disk scene",
      "c".repeat(64),
    );

    const overlay = registry.values.get(
      optimisticFileAtom(ENVIRONMENT_ID, "/workspace", "diagrams/flow.excalidraw"),
    );
    expect(overlay).toMatchObject({
      saved: true,
      confirmingQuery: queryAtom,
      data: {
        relativePath: "diagrams/flow.excalidraw",
        contents: "disk scene",
        truncated: false,
        exists: true,
        sha256: "c".repeat(64),
      },
    });
    // The read query must refresh so its next answer replaces the overlay; a
    // `saved: false` overlay would keep the adopted bytes forever.
    expect(registry.refreshed).toEqual([queryAtom]);
  });
});
