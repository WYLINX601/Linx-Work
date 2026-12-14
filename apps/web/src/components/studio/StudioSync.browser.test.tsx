import { EnvironmentId } from "@t3tools/contracts";
import { describe, it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { StudioSync, ExpertCapabilityManageDrawer } from "./StudioSync";

const api = vi.hoisted(() =>
  vi.fn<(env: string, method: string, input?: Record<string, unknown>) => Promise<unknown>>(),
);
vi.mock(import("../../state/linx"), async (original) => ({
  ...(await original()),
  studioSync: api as never,
}));
const first = EnvironmentId.make("fixture-first");
const second = EnvironmentId.make("fixture-second");
const matrix = (name: string) => ({
  rows: [
    {
      name,
      logicalNameKey: name,
      cells: [{ agentId: "codex", status: "disabled", enabled: false }],
    },
  ],
});
describe("Studio synchronization with fixture RPCs", () => {
  it("discards a late matrix when the selected environment changes", async () => {
    const late = Promise.withResolvers<unknown>();
    api.mockImplementation(async (env, method) =>
      method.endsWith("discoverLocal")
        ? { groups: [] }
        : env === first
          ? late.promise
          : matrix("current"),
    );
    const view = (id: EnvironmentId) => (
      <StudioSync environmentId={id} kind="skills" refresh={vi.fn()} canManage={false} />
    );
    await using screen = await render(view(first));
    await screen.rerender(view(second));
    await expect.element(screen.getByRole("switch", { name: /current/ })).toBeDisabled();
    late.resolve(matrix("stale"));
    await late.promise;
    await expect.element(screen.getByRole("switch", { name: /stale/ })).not.toBeInTheDocument();
  });
  it("requires an explicit conflict decision before overwriting", async () => {
    const writes: unknown[] = [];
    api.mockImplementation(async (_, method, input) => {
      if (method.endsWith("discoverLocal")) return { groups: [] };
      if (method.endsWith("toggleSync")) {
        writes.push(input);
        return input?.conflictResolution
          ? { status: "synced" }
          : { status: "conflict", diff: { current: "old", desired: "new" } };
      }
      return matrix("fixture");
    });
    await using screen = await render(
      <StudioSync environmentId={first} kind="skills" refresh={vi.fn()} canManage />,
    );
    await screen.getByRole("switch", { name: /fixture/ }).click();
    const confirm = page.getByRole("button", { name: "Back up and overwrite" });
    await expect.element(confirm).toBeVisible();
    expect(writes).toEqual([{ logicalNameKey: "fixture", agentId: "codex", enabled: true }]);
    await confirm.click();
    expect(writes[1]).toMatchObject({ conflictResolution: "overwrite_with_backup" });
  });
  it("applies only successful skill references without taking over agent copies", async () => {
    const ref = { packageId: "package", revision: 4, contentHash: "hash" };
    const apply = vi.fn();
    api.mockImplementation(async (_, method, input) => {
      if (method.endsWith("discoverLocal"))
        return {
          groups: [
            { name: "review", path: "/fixture", sources: [{ agentId: "pi", path: "/fixture" }] },
          ],
        };
      if (method.endsWith("importBatch")) {
        expect(input?.takeoverMatchingAgents).toBe(false);
        return { results: [{ ref }, { error: "invalid_source" }] };
      }
      return { rows: [] };
    });
    await using screen = await render(
      <ExpertCapabilityManageDrawer
        environmentId={first}
        kind="skills"
        refresh={vi.fn()}
        canManage
        apply={apply}
      />,
    );
    await screen.getByRole("button", { name: /Scan external agents/ }).click();
    await page.getByRole("button", { name: /Select visible/ }).click();
    await page.getByRole("button", { name: /Import into draft/ }).click();
    expect(apply).toHaveBeenCalledWith([ref]);
  });
});
