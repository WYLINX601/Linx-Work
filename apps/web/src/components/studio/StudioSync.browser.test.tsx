import { EnvironmentId, StudioSyncInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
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
const encodeStudioInput = Schema.encodeSync(StudioSyncInput);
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
  it.each([495, 728])("separates actions, source tabs and search at %ipx", async (width) => {
    await page.viewport(900, 700);
    api.mockImplementation(async (_, method) =>
      method.endsWith("discoverLocal")
        ? { groups: Array.from({ length: 109 }, () => ({})) }
        : matrix("installed"),
    );
    await using screen = await render(
      <div style={{ width }}>
        <StudioSync environmentId={first} kind="skills" canManage />
      </div>,
    );
    const banner = screen.getByRole("button", { name: /Review and import · 109/ });
    await expect.element(banner).toBeVisible();
    const bounds = banner.element().getBoundingClientRect();
    const controls = [
      screen.getByRole("button", { name: /Installed/ }),
      screen.getByRole("button", { name: "Repositories" }),
      screen.getByRole("button", { name: "skills.sh" }),
    ];
    for (const name of ["Check for updates", "Add skill", "More"]) {
      expect(
        screen.getByRole("button", { name }).element().getBoundingClientRect().bottom,
      ).toBeLessThan(bounds.top);
    }
    expect(screen.getByRole("searchbox").element().getBoundingClientRect().top).toBeGreaterThan(
      bounds.bottom,
    );
    expect(
      screen.getByRole("button", { name: "Filter" }).element().getBoundingClientRect().top,
    ).toBeGreaterThan(bounds.bottom);
    for (const control of controls) {
      const rect = control.element().getBoundingClientRect();
      expect(rect.right).toBeLessThanOrEqual(bounds.left);
      expect(rect.top).toBeLessThan(bounds.bottom);
      expect(rect.bottom).toBeGreaterThan(bounds.top);
    }
    const toolbar = banner.element().closest("fieldset")!;
    expect(toolbar.clientWidth).toBeLessThanOrEqual(width);
    expect(toolbar.scrollWidth).toBeLessThanOrEqual(toolbar.clientWidth);
    expect(screen.container.querySelectorAll('select[aria-label="Status"]')).toHaveLength(0);
    await screen.getByRole("button", { name: "More" }).click();
    for (const name of ["Manage repositories", "Refresh", "Skill groups", "Targets and backups"]) {
      await expect.element(page.getByRole("menuitem", { name })).toBeVisible();
    }
  });

  it("combines skill search and filters and clears them independently", async () => {
    api.mockImplementation(async (_, method) =>
      method.endsWith("discoverLocal")
        ? { groups: [] }
        : {
            rows: [
              { ...matrix("alpha").rows[0], category: "meta" },
              { ...matrix("beta").rows[0], category: "execution" },
            ],
          },
    );
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    const alpha = screen.getByRole("button", { name: "alpha", exact: true });
    const beta = screen.getByRole("button", { name: "beta", exact: true });
    await expect.element(alpha).toBeVisible();
    await screen.getByRole("searchbox").fill("alpha");
    await expect.element(beta).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Filter" }).click();
    await page.getByRole("combobox", { name: "Skill category" }).selectOptions("execution");
    await expect.element(screen.getByText("No matches")).toBeVisible();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await expect.element(alpha).toBeVisible();
    await expect.element(beta).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Filter" }).click();
    await screen.getByRole("button", { name: "Clear search" }).click();
    await expect.element(beta).toBeVisible();
  });

  it("requires a single source for a first import and encodes a mixed batch as JSON", async () => {
    const groups = [
      {
        name: "demo",
        logicalNameKey: "demo",
        version: "1",
        path: "/claude/demo",
        dirDigest: "one",
        // Older servers also flag other unmanaged versions as conflicting.
        conflict: true,
        sources: [{ agentId: "claude_code", path: "/claude/demo", scope: "global" }],
      },
      {
        name: "demo",
        logicalNameKey: "demo",
        version: "2",
        path: "/codex/demo",
        dirDigest: "two",
        conflict: true,
        sources: [
          { agentId: "codex", path: "/codex/demo", scope: "global" },
          { agentId: "pi", path: "/pi/demo", scope: "global" },
        ],
      },
      { name: "single", path: "/shared/single", sources: [{ agentId: "common", scope: "common" }] },
    ];
    const batches: unknown[] = [];
    api.mockImplementation(async (env, method, input) => {
      if (method.endsWith("discoverLocal")) return { groups };
      if (method.endsWith("importBatch")) {
        batches.push(
          encodeStudioInput({
            ...input,
            environmentId: env,
            clientRequestId: "fixture",
          }),
        );
        return { results: [] };
      }
      return { rows: [] };
    });
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    await screen.getByRole("button", { name: "Review and import · 2" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Select visible (2)" }).click();
    const submit = dialog.getByRole("button", { name: "Import (2)" });
    await expect.element(submit).toBeDisabled();
    await expect.element(dialog.getByText("Conflict", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(dialog.getByRole("radio", { name: "Upgrade revision" }))
      .not.toBeInTheDocument();
    const source = dialog.getByRole("combobox", { name: "Source · demo" });
    await expect.element(source).toHaveValue("");
    await expect.element(dialog.getByRole("radio", { name: "Import and manage" })).toBeChecked();
    await source.selectOptions("/claude/demo");
    await expect
      .element(dialog.getByRole("checkbox", { name: "Claude Code", exact: true }))
      .toBeChecked();
    await dialog.getByRole("checkbox", { name: /Codex · Replace different version/ }).click();
    await dialog.getByRole("button", { name: "Show details demo" }).click();
    await dialog.getByLabelText("Version").fill("3");
    await source.selectOptions("/codex/demo");
    await expect.element(dialog.getByLabelText("Version")).toHaveValue("2");
    await expect
      .element(dialog.getByRole("checkbox", { name: /Claude Code · Replace different version/ }))
      .not.toBeChecked();
    await expect
      .element(dialog.getByRole("checkbox", { name: "Shared", exact: true }))
      .not.toBeChecked();
    await dialog.getByRole("combobox", { name: "Agent" }).selectOptions("common");
    await expect.element(source).not.toBeInTheDocument();
    await dialog.getByRole("combobox", { name: "Agent" }).selectOptions("pi");
    await expect.element(source).toHaveValue("/codex/demo");
    await submit.click();
    expect(batches).toEqual([
      {
        environmentId: first,
        clientRequestId: "fixture",
        includeProjectDirs: [],
        takeoverMatchingAgents: true,
        items: [
          {
            path: "/codex/demo",
            name: "demo",
            version: "2",
            dirDigest: "two",
            takeoverTargets: [
              { path: "/codex/demo", agentId: "codex", dirDigest: "two" },
              { path: "/pi/demo", agentId: "pi", dirDigest: "two" },
            ],
          },
          { path: "/shared/single", name: "single", takeoverTargets: [] },
        ],
      },
    ]);
  });

  it.each([true, false])(
    "sends explicit takeover choices only in managed mode (%s)",
    async (manage) => {
      const groups = [
        {
          name: "demo",
          path: "/shared/demo",
          dirDigest: "a",
          sources: [{ agentId: "common", scope: "common", path: "/shared/demo" }],
        },
        {
          name: "demo",
          path: "/claude/demo",
          dirDigest: "b",
          sources: [{ agentId: "claude_code", scope: "global", path: "/claude/demo" }],
        },
      ];
      const requests: unknown[] = [];
      api.mockImplementation(async (_, method, input) => {
        if (method.endsWith("discoverLocal")) return { groups };
        if (method.endsWith("importBatch")) requests.push(input);
        return { rows: [] };
      });
      await using screen = await render(
        <StudioSync environmentId={first} kind="skills" canManage />,
      );
      await screen.getByRole("button", { name: "Review and import · 1" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("checkbox", { name: "demo", exact: true }).click();
      await dialog.getByRole("combobox", { name: "Source · demo" }).selectOptions("/shared/demo");
      await dialog.getByRole("checkbox", { name: "Shared", exact: true }).click();
      await dialog
        .getByRole("checkbox", { name: /Claude Code · Replace different version/ })
        .click();
      if (!manage) await dialog.getByRole("radio", { name: "Import only" }).click();
      await dialog.getByRole("button", { name: "Import (1)" }).click();
      expect(requests).toEqual([
        {
          includeProjectDirs: [],
          takeoverMatchingAgents: manage,
          items: [
            {
              path: "/shared/demo",
              name: "demo",
              dirDigest: "a",
              ...(manage && {
                takeoverTargets: [
                  { path: "/shared/demo", agentId: "common", dirDigest: "a" },
                  { path: "/claude/demo", agentId: "claude_code", dirDigest: "b" },
                ],
              }),
            },
          ],
        },
      ]);
    },
  );

  it.each(["rename", "new_revision", "skip"])(
    "handles %s for a managed skill in a mixed batch",
    async (decision) => {
      const groups = ["existing", "ordinary"].map((name, i) => ({
        name,
        path: "/" + name,
        dirDigest: name,
        version: "1",
        ...(i === 0 && { existingRef: { packageId: name, revision: 1, contentHash: "old" } }),
      }));
      const batches: unknown[] = [];
      api.mockImplementation(async (env, method, input) => {
        if (method.endsWith("discoverLocal")) return { groups };
        if (method.endsWith("importBatch")) {
          batches.push(
            encodeStudioInput({
              ...input,
              environmentId: env,
              clientRequestId: "fixture",
            }).items,
          );
          return { results: [] };
        }
        return matrix("existing");
      });
      await using screen = await render(
        <StudioSync environmentId={first} kind="skills" canManage />,
      );
      await screen.getByRole("button", { name: "Review and import · 2" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Select visible (2)" }).click();
      await dialog.getByRole("radio", { name: "Import only" }).click();
      await dialog.getByRole("radio", { name: "Rename" }).click();
      const submit = dialog.getByRole("button", { name: "Import (2)" });
      await expect.element(submit).toBeDisabled();
      await dialog.getByPlaceholder("New name").fill("renamed");
      await expect.element(submit).toBeEnabled();
      if (decision === "skip") {
        await dialog.getByRole("button", { name: "Skip" }).click();
        await dialog.getByRole("button", { name: "Import (1)" }).click();
      } else {
        if (decision === "new_revision")
          await dialog.getByRole("radio", { name: "Upgrade revision" }).click();
        await submit.click();
      }
      expect(batches).toEqual([
        [
          ...(decision === "skip"
            ? []
            : [
                {
                  path: "/existing",
                  name: "existing",
                  version: "1",
                  dirDigest: "existing",
                  conflictResolution: decision,
                  ...(decision === "rename" && { newName: "renamed" }),
                },
              ]),
          { path: "/ordinary", name: "ordinary", version: "1", dirDigest: "ordinary" },
        ],
      ]);
    },
  );

  it("keeps the library banner inline and the review controls fixed for a long scan", async () => {
    await page.viewport(539, 842);
    const groups = Array.from({ length: 109 }, (_, i) => ({
      name: "fixture-" + i,
      path: "/fixture/" + i,
      version: "0.0.0-import",
      description: "Long description ".repeat(50),
      conflict: i === 0,
      ...(i === 0 && { existingRef: { packageId: "existing", revision: 1, contentHash: "old" } }),
      sources: [
        {
          agentId: i ? "codex" : "project",
          scope: i ? "global" : "project",
          path: "/fixture/" + i,
        },
      ],
    }));
    api.mockImplementation(async (_, method) =>
      method.endsWith("discoverLocal") ? { groups } : matrix("installed"),
    );
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    const banner = screen.getByRole("button", { name: /Review and import · 109/ });
    await expect.element(banner).toBeVisible();
    const tab = screen
      .getByRole("button", { name: /Installed/ })
      .element()
      .getBoundingClientRect();
    const bounds = banner.element().getBoundingClientRect();
    expect(bounds.x).toBeGreaterThan(tab.right);
    expect(bounds.top).toBeLessThan(tab.bottom);
    await banner.click();
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: "Import (0)" });
    await expect.element(submit).toBeVisible();
    const list = dialog.getByRole("checkbox", { name: "fixture-0", exact: true });
    await list.click();
    await expect.element(dialog.getByRole("button", { name: "Import (1)" })).toBeDisabled();
    await dialog.getByRole("radio", { name: "Rename" }).click();
    await dialog.getByPlaceholder("New name").fill("custom-name");
    await dialog.getByRole("button", { name: "Global 108" }).click();
    await expect.element(list).not.toBeInTheDocument();
    const enabled = dialog.getByRole("button", { name: "Import (1)" });
    await expect.element(enabled).toBeEnabled();
    await dialog.getByRole("checkbox", { name: "fixture-108" }).click();
    const footer = dialog
      .getByRole("button", { name: "Import (2)" })
      .element()
      .getBoundingClientRect();
    expect(footer.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(dialog.getByRole("searchbox").element().getBoundingClientRect().top).toBeGreaterThan(0);
    expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);
  });

  it("keeps repository and skills.sh queries scoped to their own source", async () => {
    const requests: unknown[] = [];
    api.mockImplementation(async (_, method, input) => {
      if (method.endsWith("remoteSources.list"))
        return {
          sources: [
            { provider: "skills_sh", sourceId: "market", label: "skills.sh", enabled: true },
            { provider: "github", sourceId: "repo", label: "examples", enabled: true },
          ],
        };
      if (method.endsWith("remoteSearch")) {
        requests.push(input?.sourceId);
        return { items: [], nextCursor: null };
      }
      return method.endsWith("discoverLocal") ? { groups: [] } : matrix("installed");
    });
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    for (const name of ["Repositories", "skills.sh"]) {
      await screen.getByRole("button", { name }).click();
      await screen.getByRole("searchbox").fill("example");
      await screen.getByRole("button", { name: "Search", exact: true }).click();
    }
    expect(requests).toEqual(["repo", "market"]);
  });
  it("opens repository management from More and clears drafts between sources", async () => {
    api.mockImplementation(async (_, method) =>
      method.endsWith("remoteSources.list")
        ? {
            sources: [
              {
                provider: "github",
                sourceId: "one",
                label: "First",
                repoSlug: "owner/one",
                enabled: true,
              },
              {
                provider: "github",
                sourceId: "two",
                label: "Second",
                repoSlug: "owner/two",
                enabled: true,
              },
            ],
          }
        : method.endsWith("discoverLocal")
          ? { groups: [] }
          : matrix("installed"),
    );
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    await screen.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Manage repositories" }).click();
    const dialog = page.getByRole("dialog", { name: /GitHub/ });
    await expect.element(dialog.getByPlaceholder("owner/repo")).toHaveValue("owner/one");
    await dialog.getByLabelText("Access token").fill("fixture-only");
    await dialog.getByRole("combobox").selectOptions("two");
    await expect.element(dialog.getByPlaceholder("owner/repo")).toHaveValue("owner/two");
    await expect.element(dialog.getByLabelText("Access token")).toHaveValue("");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
  });
  it("opens GitHub in a dialog and discards the token draft on cancel", async () => {
    api.mockImplementation(async (_, method) =>
      method.endsWith("remoteSources.list")
        ? { sources: [] }
        : method.endsWith("discoverLocal")
          ? { groups: [] }
          : matrix("installed"),
    );
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    await screen.getByRole("button", { name: "Repositories" }).click();
    const github = screen.getByRole("button", { name: "GitHub" });
    await github.click();
    const dialog = page.getByRole("dialog", { name: /GitHub/ });
    await expect.element(dialog).toBeVisible();
    await dialog.getByLabelText("Access token").fill("fixture-only");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await github.click();
    await expect.element(dialog.getByLabelText("Access token")).toHaveValue("");
  });

  it("keeps group settings open after creation and shows the ungrouped count", async () => {
    let created = false;
    api.mockImplementation(async (_, method) => {
      if (method.endsWith("groups.create")) created = true;
      if (method.endsWith("discoverLocal")) return { groups: [] };
      return {
        ...matrix("installed"),
        groups: created ? [{ groupId: "alpha", displayName: "Alpha", colorToken: "blue" }] : [],
      };
    });
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    await screen.getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Skill groups" }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Ungrouped")).toBeVisible();
    await expect.element(dialog.getByText("1", { exact: true })).toBeVisible();
    await dialog.getByLabelText("Group name").fill("Alpha");
    await dialog.getByRole("button", { name: "Add" }).click();
    await expect.element(dialog.getByLabelText("Rename Alpha")).toBeVisible();
    await expect.element(dialog.getByLabelText("Group name")).toHaveValue("");
  });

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
    await expect.element(screen.getByRole("checkbox", { name: /current · Codex/ })).toBeDisabled();
    late.resolve(matrix("stale"));
    await late.promise;
    await expect
      .element(screen.getByRole("checkbox", { name: /stale · Codex/ }))
      .not.toBeInTheDocument();
  });
  it("selects and clears a skill for one agent without selecting the row", async () => {
    let enabled = false;
    const writes: unknown[] = [];
    api.mockImplementation(async (_, method, input) => {
      if (method.endsWith("discoverLocal")) return { groups: [] };
      if (method.endsWith("toggleSync")) {
        writes.push(input);
        enabled = input?.enabled === true;
        return { status: enabled ? "synced" : "disabled" };
      }
      return {
        rows: [
          {
            name: "demo",
            logicalNameKey: "demo",
            cells: [{ agentId: "codex", enabled, status: enabled ? "synced" : "disabled" }],
          },
        ],
      };
    });
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    const cell = screen.getByRole("checkbox", { name: /demo · Codex/ });
    await expect.element(cell).not.toBeChecked();
    await cell.click();
    await expect.element(cell).toBeChecked();
    await expect
      .element(screen.getByRole("checkbox", { name: "demo", exact: true }))
      .not.toBeChecked();
    await cell.click();
    await expect.element(cell).not.toBeChecked();
    expect(writes).toEqual(
      [true, false].map((enabled) => ({ logicalNameKey: "demo", agentId: "codex", enabled })),
    );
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
    await screen.getByRole("checkbox", { name: /fixture · Codex/ }).click();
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

  it("shows sync details only for abnormal matrix cells and explains the status", async () => {
    const requests: { method: string; input: unknown }[] = [];
    const conflictCell = {
      agentId: "codex",
      status: "conflict",
      enabled: false,
      targetPath: "/codex/skills/conflict",
    };
    api.mockImplementation(async (_, method, input) => {
      if (method.endsWith("discoverLocal")) return { groups: [] };
      if (method === "linx.sync.getConflictDiff") {
        requests.push({ method, input });
        return {
          current: { ...conflictCell, status: "drifted", enabled: true, projectionMode: "copy" },
          desired: "digest-v2",
        };
      }
      if (method.endsWith("toggleSync")) {
        requests.push({ method, input });
        return { status: "disabled" };
      }
      return {
        rows: [
          {
            name: "normal",
            logicalNameKey: "normal",
            materializedPath: "/vault/normal",
            cells: [
              {
                agentId: "codex",
                status: "synced",
                enabled: true,
                projectionMode: "symlink",
                targetPath: "/codex/skills/normal",
              },
            ],
          },
          {
            name: "ready",
            logicalNameKey: "ready",
            cells: [{ agentId: "codex", status: "disabled", enabled: false }],
          },
          {
            name: "conflict",
            logicalNameKey: "conflict",
            materializedPath: "/vault/conflict",
            cells: [conflictCell],
          },
        ],
      };
    });
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    await expect
      .element(screen.getByRole("checkbox", { name: "normal · Codex · Synced" }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Sync details normal/ }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Sync details ready/ }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Sync details conflict · Codex · Conflict" }).click();
    const dialog = page.getByRole("dialog", { name: "Sync details" });
    await expect.element(dialog.getByRole("heading", { name: "conflict" })).toBeVisible();
    await expect.element(dialog.getByText("Conflict", { exact: true })).toBeVisible();
    await expect
      .element(dialog.getByText("A different version exists here. Review it before replacing it."))
      .toBeVisible();
    await expect.element(dialog.getByText("/vault/conflict")).toBeVisible();
    await expect.element(dialog.getByText("/codex/skills/conflict")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Repair" })).not.toBeInTheDocument();
    await dialog.getByRole("button", { name: "Check status" }).click();
    await expect.element(dialog.getByText(/^Out of sync/)).toBeVisible();
    await expect.element(dialog.getByText("File copy")).toBeVisible();
    await dialog.getByText("Managed version fingerprint").click();
    await expect.element(dialog.getByText("digest-v2")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Repair" })).toBeVisible();
    expect(requests[0]).toMatchObject({
      method: "linx.sync.getConflictDiff",
      input: { logicalNameKey: "conflict", agentId: "codex", assetType: "skill" },
    });
    await dialog.getByRole("button", { name: "Disable" }).click();
    expect(requests[1]).toMatchObject({
      method: "linx.skills.toggleSync",
      input: { logicalNameKey: "conflict", agentId: "codex", enabled: false },
    });
  });

  it("opens sync details from row actions and sends repair only for that agent", async () => {
    const writes: { method: string; input: unknown }[] = [];
    api.mockImplementation(async (_, method, input) => {
      if (method.endsWith("discoverLocal")) return { groups: [] };
      if (method.endsWith("resync")) {
        writes.push({ method, input });
        return { status: "synced" };
      }
      return {
        rows: [
          {
            name: "drifted",
            logicalNameKey: "drifted",
            materializedPath: "/vault/drifted",
            cells: [
              {
                agentId: "codex",
                status: "drifted",
                enabled: true,
                projectionMode: "symlink",
                targetPath: "/codex/skills/drifted",
              },
              {
                agentId: "claude_code",
                status: "synced",
                enabled: true,
                projectionMode: "symlink",
                targetPath: "/claude/skills/drifted",
              },
            ],
          },
        ],
      };
    });
    await using screen = await render(<StudioSync environmentId={first} kind="skills" canManage />);
    await screen.getByRole("combobox", { name: "Actions drifted" }).selectOptions("cell");
    const dialog = page.getByRole("dialog", { name: "Sync details" });
    await expect.element(dialog.getByText(/^Out of sync/)).toBeVisible();
    await expect.element(dialog.getByText("Symbolic link")).toBeVisible();
    await expect
      .element(
        dialog.getByText(
          "The folder or its contents have changed. Repair sync to restore the managed version.",
        ),
      )
      .toBeVisible();
    await dialog.getByRole("combobox", { name: "Agent" }).selectOptions("claude_code");
    await expect.element(dialog.getByText(/^Synced/)).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Repair" })).not.toBeInTheDocument();
    await dialog.getByRole("combobox", { name: "Agent" }).selectOptions("codex");
    await dialog.getByRole("button", { name: "Repair" }).click();
    expect(writes).toEqual([
      {
        method: "linx.skills.resync",
        input: {
          logicalNameKey: "drifted",
          agentId: "codex",
          targets: [{ logicalNameKey: "drifted", agentId: "codex" }],
        },
      },
    ]);
  });
});
