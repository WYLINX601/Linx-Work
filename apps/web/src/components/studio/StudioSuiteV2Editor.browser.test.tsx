import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type LinxExpertDefinitionSummary,
  type LinxSkillCatalogEntry,
  type LinxSuiteV2Revision,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { StudioSuiteV2Editor } from "./StudioSuiteV2Editor";

const fixture = vi.hoisted(() => ({
  command: vi.fn(),
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: () => fixture.providers,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => fixture.command) as never,
}));

const environmentId = EnvironmentId.make("studio-backend");
const now = "2026-12-10T12:00:00Z";
const experts = [
  { expertId: "lead", title: "Review lead", roleType: "coordinator", currentRevision: 5 },
  { expertId: "delivery", title: "Delivery", roleType: "specialist", currentRevision: 2 },
  { expertId: "legacy", title: "Legacy expert", currentRevision: 9 },
] as const satisfies ReadonlyArray<
  Pick<LinxExpertDefinitionSummary, "expertId" | "title" | "roleType" | "currentRevision">
>;
const choices: readonly LinxExpertDefinitionSummary[] = experts.map((expert) => ({
  ...expert,
  snapshotId: `snapshot-${expert.expertId}`,
  contentHash: "a".repeat(64),
  archived: false,
  updatedAt: now,
  metadataRevision: 1,
  preferredModel: null,
}));
const skillCatalog = [
  {
    ref: {
      packageId: "skill_dddddddddddddddddddddddd",
      revision: 1,
      contentHash: "d".repeat(64),
    },
    name: "requirements-runbook",
    version: "1.0.0",
    description: "Requirements review runbook",
    category: null,
    source: "directory",
    archived: false,
  },
  {
    ref: {
      packageId: "skill_eeeeeeeeeeeeeeeeeeeeeeee",
      revision: 2,
      contentHash: "e".repeat(64),
    },
    name: "delivery-runbook",
    version: "2.0.0",
    description: "Delivery runbook",
    category: null,
    source: "directory",
    archived: false,
  },
] satisfies readonly LinxSkillCatalogEntry[];
const configuration = {
  suiteId: "suite-existing",
  revision: 4,
  schemaVersion: 2,
  createdAt: now,
  configuration: {
    name: "Published team",
    instructions: "Review evidence.",
    coordinator: {
      memberKey: "coord",
      roleType: "coordinator",
      enabled: true,
      expertId: "lead",
      expertRevision: 3,
      title: "Editor",
      responsibilities: "Approve releases.",
      modelSelection: { instanceId: ProviderInstanceId.make("provider"), model: "saved-model" },
    },
    specialists: [
      {
        memberKey: "ship",
        roleType: "specialist",
        enabled: true,
        expertId: "delivery",
        expertRevision: 2,
        title: "Delivery member",
        responsibilities: "Prepare releases.",
      },
    ],
    policy: {
      sandbox: "workspace-write",
      workspaceIsolation: "worktree",
      approval: "on-request",
      maxActiveDelegations: 2,
    },
    referenceSelectors: [
      {
        key: "release-checklist",
        base: "workScope",
        relativePath: "manuals/release.md",
        versionPolicy: "pinAtOpen",
        requiredFor: ["ship"],
      },
    ],
    workflows: [
      {
        workflowId: "handoff",
        title: "Handoff",
        description: "Hand off deliverables.",
        skillRef: skillCatalog[0]!.ref,
      },
      {
        workflowId: "publication",
        title: "Publication",
        description: "Publish deliverables.",
        skillRef: skillCatalog[1]!.ref,
      },
    ],
  },
} satisfies LinxSuiteV2Revision;

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({ environment: { capabilities: { suiteManualsV2: true } } });
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
  };
});
const ok = { _tag: "Success", value: { previewHash: "f".repeat(64), details: [], meta: [] } };
function editor(initial: LinxSuiteV2Revision | null = configuration) {
  return render(
    <StudioSuiteV2Editor
      environmentId={environmentId}
      canWrite
      initial={initial}
      experts={choices}
      expertsError={null}
      skills={skillCatalog}
      skillsError={null}
      onChanged={() => {}}
    />,
  );
}
const click = (name: string | RegExp) => page.getByRole("button", { name }).click();
async function openMember() {
  await click(/^1$/);
  await click("Delivery member");
}
it("selects Experts by role and publishes exact revisions only after preview", async () => {
  fixture.command
    .mockReset()
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ _tag: "Success", value: { suiteId: "created" } });
  await using screen = await editor(null);
  await userEvent.fill(screen.getByRole("textbox", { name: "Suite name" }), "New team");
  for (const id of ["lead", "delivery"]) {
    if (id === "lead") await click(/Coordinator/);
    else {
      await click(/^1$/);
      await click("Select an Expert");
    }
    const pick = screen.getByRole("combobox", { name: "Expert", exact: true });
    expect(pick.element().textContent).not.toContain("Legacy expert");
    expect(pick.element().textContent).not.toContain(id === "lead" ? "Delivery" : "Review lead");
    await userEvent.selectOptions(pick, id);
    await userEvent.fill(screen.getByRole("textbox", { name: "Responsibilities" }), "Review");
    await click("Apply to draft");
  }
  await click("Preview team configuration");
  expect(fixture.command).toHaveBeenCalledOnce();
  await click("Publish revision");
  expect(fixture.command.mock.calls[1]?.[0].input).toMatchObject({
    clientRequestId: expect.any(String),
    previewHash: ok.value.previewHash,
    manuals: [],
    configuration: {
      coordinator: { expertId: "lead", expertRevision: 5 },
      specialists: [{ expertId: "delivery", expertRevision: 2 }],
    },
  });
});
it("retains exact references, requires meta review and reuses the request after failure", async () => {
  fixture.command
    .mockReset()
    .mockResolvedValueOnce({ ...ok, value: { ...ok.value, meta: skillCatalog } })
    .mockResolvedValueOnce({ _tag: "Failure", cause: new Error("offline") })
    .mockResolvedValueOnce({ _tag: "Success", value: configuration });
  await using screen = await editor();
  await click("Add workflow");
  await click("Write manual");
  for (const [name, value] of [
    ["Title", "New guide"],
    ["Workflow ID", "review"],
    ["New Skill name", "new-guide"],
    ["Manual text (Markdown)", "Body"],
  ] as const)
    await userEvent.fill(screen.getByRole("textbox", { name, exact: true }), value);
  await click("Apply to draft");
  await click("Preview team configuration");
  const confirm = page.getByRole("button", { name: "Publish revision" });
  await expect.element(confirm).toBeDisabled();
  await page.getByRole("checkbox", { name: /reviewed/ }).click();
  await confirm.click();
  await confirm.click();
  const input = fixture.command.mock.calls[1]?.[0].input;
  expect(input).toEqual(fixture.command.mock.calls[2]?.[0].input);
  expect(input.configuration).not.toHaveProperty("workflows");
  expect(input.manuals[0]).toEqual({ ...configuration.configuration.workflows[0], kind: "bind" });
  expect(input.manuals[2]).toMatchObject({
    kind: "create",
    logicalName: "new-guide",
    entryText: "Body",
  });
  expect(input.expectedRevision).toBe(4);
});
it("discards secondary edits and rejects traversal", async () => {
  await using screen = await editor();
  await click(/References/);
  await userEvent.fill(screen.getByRole("textbox", { name: "Relative path" }), "../brief.md");
  await click("Apply to draft");
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByText("manuals/release.md")).toBeVisible();
});
it("keeps published configurations readable without exposing writes", async () => {
  fixture.command.mockReset();
  await using screen = await render(
    <StudioSuiteV2Editor
      environmentId={environmentId}
      canWrite={false}
      initial={configuration}
      experts={choices}
      expertsError={null}
      skills={skillCatalog}
      skillsError={null}
      onChanged={() => {}}
    />,
  );
  await expect
    .element(screen.getByRole("textbox", { name: "Suite name" }))
    .toHaveValue("Published team");
  await expect.element(screen.getByRole("textbox", { name: "Suite name" })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Publish revision" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Archive suite" }))
    .not.toBeInTheDocument();
  expect(fixture.command).not.toHaveBeenCalled();
});

it("restricts only the coordinator to Pi and clears an unavailable preset without fallback", async () => {
  const provider = (driver: string, ready = true): ServerProvider => {
    const instanceId = ProviderInstanceId.make(driver + "-instance");
    const models = ["default", "fixture"].map((slug) => ({
      slug,
      name: driver + " " + slug,
      isCustom: false,
      capabilities: null,
    }));
    return {
      instanceId,
      displayName: driver + " engine",
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: now,
      version: "fixture",
      skills: [],
      slashCommands: [],
      linxExpertReady: ready,
      models,
      expertCatalog: {
        version: 1,
        instanceId,
        catalogRevision: "cat_fixture",
        models: models.map((model) => ({ ...model, freshness: "live" })),
      },
    };
  };
  fixture.providers.set(environmentId, [
    provider("pi"),
    provider("codex"),
    provider("claudeAgent", false),
  ]);
  fixture.command.mockReset().mockResolvedValue({ _tag: "Success", value: configuration });
  try {
    await using screen = await render(
      <StudioSuiteV2Editor
        environmentId={environmentId}
        canWrite
        initial={configuration}
        experts={choices}
        expertsError={null}
        skills={skillCatalog}
        skillsError={null}
        onChanged={() => {}}
      />,
    );
    await click(/Coordinator/);
    const picks = screen.getByRole("button", { name: "Execution model", exact: true });
    const lead = picks.nth(0),
      member = picks.nth(0);
    expect(lead.element().textContent).toContain("saved-model");
    await lead.click();
    await expect.element(page.getByRole("option", { name: /pi fixture/ })).toBeVisible();
    expect(page.getByRole("button", { name: "codex engine" }).elements()).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Clear preset" }).click();
    expect(lead.element().textContent).toContain("No preset");
    await click("Apply to draft");
    await openMember();
    await member.click();
    await page.getByRole("button", { name: /codex engine/ }).click();
    expect(page.getByRole("button", { name: "claudeAgent engine" }).elements()).toHaveLength(0);
    expect(page.getByRole("option", { name: /codex default/ }).elements()).toHaveLength(0);
    await page.getByRole("option", { name: /codex fixture/ }).click();
    await click("Apply to draft");
    fixture.command.mockResolvedValue(ok);
    await click("Preview team configuration");
    await vi.waitFor(() => expect(fixture.command).toHaveBeenCalledOnce());
    const sent = fixture.command.mock.calls[0]?.[0].input.configuration;
    expect(sent.coordinator).not.toHaveProperty("modelSelection");
    expect(sent.specialists[0].modelSelection).toEqual({
      instanceId: "codex-instance",
      model: "fixture",
    });
  } finally {
    fixture.providers.clear();
  }
});

it("locks approval, clears automatic edits, and keeps required seats visible", async () => {
  fixture.command.mockReset().mockResolvedValue(ok);
  await using screen = await editor({
    ...configuration,
    configuration: {
      ...configuration.configuration,
      specialists: [
        {
          ...configuration.configuration.specialists[0]!,
          runtimeMode: "auto-accept-edits",
          sandbox: "workspace-write",
        },
      ],
    },
  });
  const permission = screen.getByRole("combobox", { name: /Team permission/ });
  await userEvent.selectOptions(permission, "read-only");
  await expect.element(screen.getByText(/Some seats require project files/)).toBeVisible();
  await expect.element(screen.getByText("Reject actions requiring approval")).toBeVisible();
  await userEvent.selectOptions(permission, "workspace-write");
  await click("Preview team configuration");
  const config = fixture.command.mock.calls[0]?.[0].input.configuration;
  expect(config.policy).toMatchObject({
    approval: "never",
    workspaceIsolation: "worktree",
    maxActiveDelegations: 2,
  });
  expect(config.specialists[0].runtimeMode).toBe("approval-required");
  expect(config.specialists[0]).not.toHaveProperty("sandbox");
});
it("shows historical rules separately before replacing them", async () => {
  await using screen = await editor({ ...configuration, legacyGates: [{ title: "Old rule" }] });
  await screen.getByText("Historical rules (read only)").click();
  await expect.element(screen.getByText(/Old rule/)).toBeVisible();
});

it("keeps the settings card sticky at 876px and stacks it at 690px without overflow", async () => {
  await page.viewport(1280, 900);
  await using screen = await editor();
  const aside = screen.getByRole("complementary", { name: "Work settings" }).element();
  const grid = aside.parentElement!;
  const editorRoot = grid.closest("fieldset")!.parentElement!;
  for (const width of [876, 690, 387]) {
    editorRoot.style.boxSizing = "content-box";
    editorRoot.style.width = width + "px";
    editorRoot.style.flex = "none";
    editorRoot.style.scrollbarGutter = "auto";
    editorRoot.style.height = "770px";
    expect(grid.clientWidth).toBe(width);
    expect(editorRoot.scrollWidth).toBeLessThanOrEqual(editorRoot.clientWidth);
    if (width === 876) {
      expect(Math.round(aside.getBoundingClientRect().width)).toBe(342);
      expect(Math.round(grid.firstElementChild!.getBoundingClientRect().width)).toBe(512);
      expect(getComputedStyle(aside).position).toBe("sticky");
      expect(getComputedStyle(aside).top).toBe("16px");
    } else
      expect(aside.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        grid.firstElementChild!.getBoundingClientRect().bottom,
      );
  }
});

it("keeps the roster open with mixed selection and protects the last active specialist", async () => {
  const seats = Array.from({ length: 5 }, (_, i) => ({
    ...configuration.configuration.specialists[0]!,
    memberKey: "s" + i,
    title: "Reviewer " + i,
  }));
  await using screen = await editor({
    ...configuration,
    configuration: { ...configuration.configuration, specialists: seats, referenceSelectors: [] },
  });
  await click(/^5$/);
  for (let i = 0; i < 4; i++) {
    await page.getByRole("checkbox", { name: "Reviewer " + i }).click();
    await expect
      .element(screen.getByRole("button", { name: String(4 - i), exact: true }))
      .toBeVisible();
  }
  await expect.element(page.getByRole("checkbox", { name: "Reviewer 4" })).toBeDisabled();
  const all = page.getByRole("checkbox", { name: "All specialists" });
  await expect.element(all).toHaveAttribute("aria-checked", "mixed");
  await all.click();
  await expect.element(screen.getByRole("button", { name: "5", exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
});
