import { describe, it, expect } from "vite-plus/test";
import {
  blocked,
  pendingToggles,
  canGrant,
  mergeRefs,
  mcpCandidate,
  origins,
  groupSkills,
  studioInput,
  verificationError,
} from "./studioSyncModel";
describe("Studio sync boundaries", () => {
  it("allows removing incompatible or disabled projections", () => {
    const cell = { agentId: "codex", status: "disabled", enabled: false, compatible: false };
    for (const disabled of [false, true]) {
      const row = { name: "legacy SSE", disabled, cells: [cell] };
      expect(blocked(row, cell)).toBe(true);
      expect(blocked(row, { ...cell, enabled: true })).toBe(false);
    }
  });
  it("preserves unrelated frozen references and replaces only selected packages", () => {
    const first = { packageId: "a", revision: 1, contentHash: "old" };
    const second = { ...first, packageId: "b" };
    const updated = { ...first, revision: 2, contentHash: "next" };
    expect(mergeRefs([first, second], [updated, updated])).toEqual([updated, second]);
    expect(first.revision).toBe(1);
  });
  it("groups variants by the server key or the normalized name", () => {
    const a = { name: "Demo", logicalNameKey: "demo", dirDigest: "a" };
    const b = { name: " DEMO ", dirDigest: "b" };
    const c = { name: "other", dirDigest: "a" };
    expect(groupSkills([a, c, b])).toEqual([[a, b], [c]]);
  });
  it("omits only undefined object fields from nested Studio inputs", () => {
    const item = { name: "demo", newName: undefined, extra: { unset: undefined, value: null } };
    expect(
      studioInput({ items: [item], enabled: false, count: 0, text: "", cursor: undefined }),
    ).toStrictEqual({
      items: [{ name: "demo", extra: { value: null } }],
      enabled: false,
      count: 0,
      text: "",
    });
    expect(item).toHaveProperty("newName");
    expect(studioInput({ invalid: [undefined] })).toStrictEqual({ invalid: [undefined] });
  });
  it("retains every discovery origin for filtering", () => {
    const sources = [
      { agentId: "pi", path: "/fixture/a" },
      { agentId: "codex", path: "/fixture/b" },
    ];
    expect(origins({ sources })).toEqual(sources);
    expect(origins(sources[0]!)).toEqual([sources[0]]);
  });
  it("sends only source coordinates and protected key names for native imports", () => {
    const expected = {
      sourceAgent: "pi",
      sourceLocator: "fixture",
      serverKey: "test",
      protectedKeys: ["TOKEN"],
    };
    const candidate = { ...expected, env: { TOKEN: "fixture-value" }, secretRef: "fixture-ref" };
    expect(mcpCandidate(candidate)).toEqual(expected);
  });
  it("keeps legacy grants and excludes pending, failed and disabled connections", () => {
    expect(canGrant({ disabled: false })).toBe(true);
    expect(canGrant({ disabled: false, discoveryStatus: "verified" })).toBe(true);
    for (const discoveryStatus of ["pending", "failed", "unknown"])
      expect(canGrant({ disabled: false, discoveryStatus })).toBe(false);
    expect(canGrant({ disabled: true, discoveryStatus: "verified" })).toBe(false);
  });
  it("handles verification failure returned in a successful RPC", () => {
    expect(
      verificationError({ discoveryStatus: "failed", discoveryError: "unreachable" }, "failed"),
    ).toBe("unreachable");
    expect(verificationError({ discoveryStatus: "verified" }, "failed")).toBeUndefined();
  });
});

describe("Batch sync decisions", () => {
  it("retains only unresolved rows in server order and never reapplies successful rows", () => {
    const results = [
      { status: "synced" },
      { status: "conflict", diff: { current: "a", desired: "b" } },
      { status: "failed" },
      { status: "path_confirmation_required" },
    ];
    const pending = pendingToggles(true, ["a", "b", "c", "d"], "pi", true, results);
    expect(pending.map((p) => p.input)).toEqual(
      ["b", "d"].map((logicalNameKey) => ({ logicalNameKey, agentId: "pi", enabled: true })),
    );
    expect(pending[0]?.result).toBe(results[1]);
  });
  it("retains the exact MCP disable intent for a conflict", () => {
    expect(
      pendingToggles(false, ["first"], "codex", false, [
        { status: "conflict" },
        { status: "conflict" },
      ]).map((p) => p.input),
    ).toEqual([{ connectionId: "first", agentId: "codex", enabled: false }]);
  });
});
