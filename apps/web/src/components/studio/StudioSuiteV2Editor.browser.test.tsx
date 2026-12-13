import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type LinxExpertDefinitionSummary,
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
    gates: [
      {
        gateId: "handoff",
        action: "handoff",
        producerMemberKey: "ship",
        reviewerMemberKey: "coord",
        evidenceKinds: ["diff"],
      },
      {
        gateId: "publication",
        action: "publish",
        producerMemberKey: "ship",
        reviewerMemberKey: "coord",
        evidenceKinds: ["summary"],
      },
    ],
  },
} satisfies LinxSuiteV2Revision;

it("publishes a Suite with role-specific Expert picks at their current revisions", async () => {
  fixture.command.mockReset().mockResolvedValue({ _tag: "Success", value: { suiteId: "created" } });
  const onChanged = vi.fn();
  await using screen = await render(
    <StudioSuiteV2Editor
      environmentId={environmentId}
      canWrite
      initial={null}
      experts={choices}
      expertsError={null}
      onChanged={onChanged}
    />,
  );

  const expertFields = screen.getByRole("combobox", { name: "Expert", exact: true });
  expect(expertFields.nth(0).element().textContent).toContain("Review lead");
  expect(expertFields.nth(0).element().textContent).not.toContain("Legacy expert");
  expect(expertFields.nth(1).element().textContent).not.toContain("Review lead");
  await userEvent.fill(screen.getByRole("textbox", { name: "Suite name" }), "New team");
  await userEvent.selectOptions(expertFields.nth(0), "lead");
  await userEvent.selectOptions(expertFields.nth(1), "delivery");
  const responsibilities = screen.getByRole("textbox", { name: "Responsibilities" });
  await userEvent.fill(responsibilities.nth(0), "Review.");
  await userEvent.fill(responsibilities.nth(1), "Deliver.");
  await userEvent.click(screen.getByRole("button", { name: "Publish revision" }));

  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledWith("created"));
  expect(fixture.command).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      clientRequestId: expect.any(String),
      configuration: expect.objectContaining({
        name: "New team",
        coordinator: expect.objectContaining({ expertId: "lead", expertRevision: 5 }),
        specialists: [expect.objectContaining({ expertId: "delivery", expertRevision: 2 })],
      }),
    },
  });
});

it("saves an ordered gate change against the selected revision and preserves exact settings", async () => {
  fixture.command.mockReset().mockResolvedValue({ _tag: "Success", value: configuration });
  const onChanged = vi.fn();
  await using screen = await render(
    <StudioSuiteV2Editor
      environmentId={environmentId}
      canWrite
      initial={configuration}
      experts={choices}
      expertsError={null}
      onChanged={onChanged}
    />,
  );

  await expect.element(screen.getByText("Expert revision 3")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Move gate down" }).first());
  await userEvent.click(screen.getByRole("button", { name: "Publish revision" }));
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledWith(configuration.suiteId));
  expect(fixture.command).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      suiteId: configuration.suiteId,
      expectedRevision: 4,
      clientRequestId: expect.any(String),
      configuration: {
        ...configuration.configuration,
        gates: [...configuration.configuration.gates].reverse(),
      },
    },
  });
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
  const provider = (driver: string, ready = true): ServerProvider => ({
    instanceId: ProviderInstanceId.make(driver + "-instance"),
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
    models: ["default", "fixture"].map((slug) => ({
      slug,
      name: driver + " " + slug,
      isCustom: false,
      capabilities: null,
    })),
  });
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
        onChanged={() => {}}
      />,
    );
    const picks = screen.getByRole("button", { name: "Execution model", exact: true });
    const lead = picks.nth(0),
      member = picks.nth(1);
    expect(lead.element().textContent).toContain("saved-model");
    await lead.click();
    await expect.element(page.getByRole("option", { name: /pi fixture/ })).toBeVisible();
    expect(page.getByRole("button", { name: "codex engine" }).elements()).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "Clear preset" }).click();
    expect(lead.element().textContent).toContain("No preset");
    await member.click();
    await page.getByRole("button", { name: /codex engine/ }).click();
    expect(page.getByRole("button", { name: "claudeAgent engine" }).elements()).toHaveLength(0);
    expect(page.getByRole("option", { name: /codex default/ }).elements()).toHaveLength(0);
    await page.getByRole("option", { name: /codex fixture/ }).click();
    await userEvent.click(screen.getByRole("button", { name: "Publish revision" }));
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
