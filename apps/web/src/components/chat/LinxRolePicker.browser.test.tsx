import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type LinxSuiteWorkspaceCatalog,
} from "@t3tools/contracts";

import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  DraftId,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { LinxRolePicker } from "./LinxRolePicker";

const fixture = vi.hoisted(() => ({
  canOperate: true,
  workspaceCatalog: null as LinxSuiteWorkspaceCatalog | null,
  openContext: vi.fn(),
  openMember: vi.fn(),
  experts: [
    {
      expertId: "reviewer",
      title: "Reviewer",
      snapshotId: "snap-fixed",
      revision: 12,
      contentHash: "a".repeat(64),
      personaPreview: "Review carefully",
      icon: null,
    },
  ],
  suites: [
    {
      suiteId: "suite-fixed",
      name: "Review team",
      currentRevision: 4,
      leadExpertId: "reviewer",
      memberCount: 3,
      archived: false,
      updatedAt: "2026-11-26T00:00:00.000Z",
      icon: null,
    },
  ],
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => fixture.canOperate,
}));
vi.mock(import("../../state/linx"), async (original) => ({
  ...(await original()),
  linxExperts: ((input: unknown) => ({ kind: "experts", input })) as never,
  linxSuites: ((input: unknown) => ({ kind: "suites", input })) as never,
}));
vi.mock(import("../../state/linxSuite"), async (original) => {
  const [actual, { Atom }] = await Promise.all([original(), import("effect/reactivity")]);
  const permitted = Atom.make(true);
  return {
    ...actual,
    openSuiteContext: { ...actual.openSuiteContext, permissionAtom: () => permitted },
    openSuiteMember: { ...actual.openSuiteMember, permissionAtom: () => permitted },
    suiteWorkspaceCatalog: ((input: unknown) => ({ kind: "workspaceCatalog", input })) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: { label: string }, options: unknown) => {
      if (command.label === "web:linx:open-suite-context") return fixture.openContext;
      if (command.label === "web:linx:open-suite-member") return fixture.openMember;
      return actual.useAtomCommand(command as never, options as never);
    }) as typeof actual.useAtomCommand,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: { kind?: string } | null) => ({
    data:
      query === null
        ? null
        : query.kind === "experts"
          ? fixture.experts
          : query.kind === "suites"
            ? fixture.suites
            : query.kind === "workspaceCatalog"
              ? fixture.workspaceCatalog
              : null,
    isPending: false,
    error: null,
  })) as never,
}));

const environmentId = EnvironmentId.make("linx-browser-test");
const draftTarget = DraftId.make("linx-role-draft");

it("drills into Experts and Suites without exposing versions, ids, or hashes", async () => {
  using _draft = setupSuiteSeats();
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, "Review this");
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteScope={{ projectId, scope: { kind: "project" } }}
    />,
  );
  try {
    await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
    await expect
      .element(screen.getByRole("button", { name: "Suite teams" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Experts" }).click();
    await expect.element(screen.getByRole("button", { name: "Reviewer" })).toBeVisible();
    const popupText = document.body.textContent ?? "";
    expect(popupText).not.toContain("v12");
    expect(popupText).not.toContain("snap-fixed");
    expect(popupText).not.toContain("aaaaaaaa");
    await screen.getByRole("button", { name: "Reviewer" }).click();
    await vi.waitFor(() => {
      expect(
        screen.getByRole("button", { name: /choose an Expert or Suite/i }).element().textContent,
      ).toContain("Reviewer");
    });
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxLaunch?.expert.snapshotId,
    ).toBe("snap-fixed");
    expect(
      JSON.stringify(partializeComposerDraftStoreState(useComposerDraftStore.getState())),
    ).not.toContain("snap-fixed");

    await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
    await screen.getByRole("button", { name: /Suites/ }).click();
    await expect.element(screen.getByRole("button", { name: /Research team/ })).toBeVisible();
    expect(document.body.textContent).not.toContain("suite-fixed");
    expect(document.body.textContent).not.toContain("v4");
    expect(document.body.textContent).not.toContain("New workspace");
    expect(document.body.textContent).toContain("Existing research");
    await screen.getByRole("button", { name: /Research team/ }).click();
    await screen.getByRole("button", { name: /Researcher/ }).click();
    await vi.waitFor(() => {
      expect(
        screen.getByRole("button", { name: /choose an Expert or Suite/i }).element().textContent,
      ).toContain("Researcher");
    });
    // Picking one role clears the other.
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxLaunch ?? null,
    ).toBeNull();
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxSuiteLaunch?.suiteId,
    ).toBe("v2-team");

    const clearButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear selection"]',
    );
    if (!clearButton) throw new Error("The selected role's clear button must be present.");
    clearButton.click();
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxSuiteLaunch ?? null,
    ).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: /choose an Expert or Suite/i }))
      .toBeVisible();
  } finally {
    store.clearDraftThread(draftTarget);
  }
});

it("offers creation in AI Studio when there is nothing to pick", async () => {
  fixture.canOperate = true;
  const experts = fixture.experts;
  fixture.experts = [];
  await using screen = await render(
    <LinxRolePicker environmentId={environmentId} draftTarget={draftTarget} />,
  );
  try {
    await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
    await screen.getByRole("button", { name: "Experts" }).click();
    await expect.element(screen.getByText("No Experts yet")).toBeVisible();
    await expect.element(screen.getByText("Create in AI Studio →")).toBeVisible();
  } finally {
    fixture.experts = experts;
  }
});

it("returns to the category menu from a list with ArrowLeft before closing", async () => {
  fixture.canOperate = true;
  await using screen = await render(
    <LinxRolePicker environmentId={environmentId} draftTarget={draftTarget} />,
  );
  await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
  await screen.getByRole("button", { name: "Experts" }).click();
  await expect.element(screen.getByRole("button", { name: "Reviewer" })).toBeVisible();
  const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
  if (!popup) throw new Error("The role menu must be open.");
  popup.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  await vi.waitFor(() => {
    expect(screen.getByRole("button", { name: "Experts" }).query()).not.toBeNull();
  });
  expect(screen.getByRole("button", { name: "Reviewer" }).query()).toBeNull();

  // Escape steps back to the categories first, then closes the menu.
  await screen.getByRole("button", { name: "Experts" }).click();
  await expect.element(screen.getByRole("button", { name: "Reviewer" })).toBeVisible();
  const reopened = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
  if (!reopened) throw new Error("The role menu must be open.");
  reopened.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => {
    expect(screen.getByRole("button", { name: "Experts" }).query()).not.toBeNull();
  });
  const categories = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
  categories?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => {
    expect(screen.getByRole("button", { name: "Experts" }).query()).toBeNull();
  });
});

it("shows a no-match hint instead of a creation link while searching", async () => {
  fixture.canOperate = true;
  const experts = fixture.experts;
  fixture.experts = Array.from({ length: 7 }, (_, index) => ({
    expertId: `expert-${index}`,
    title: `Expert ${index}`,
    snapshotId: `snap-${index}`,
    revision: 1,
    contentHash: "a".repeat(64),
    personaPreview: "",
    icon: null,
  }));
  await using screen = await render(
    <LinxRolePicker environmentId={environmentId} draftTarget={draftTarget} />,
  );
  try {
    await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
    await screen.getByRole("button", { name: "Experts" }).click();
    const search = screen.getByRole("textbox", { name: "Search" });
    await search.fill("zzz");
    await expect.element(screen.getByText("No matching experts.")).toBeVisible();
    expect(screen.getByText("Create in AI Studio →").query()).toBeNull();

    // Moving the caret inside the search field must not leave the list.
    search.element().focus();
    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(screen.getByText("No matching experts.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Experts" }).query()).toBeNull();
  } finally {
    fixture.experts = experts;
  }
});

it("does not offer role selection to read-only sessions", async () => {
  fixture.canOperate = false;
  await using screen = await render(
    <LinxRolePicker environmentId={environmentId} draftTarget={draftTarget} />,
  );
  await expect
    .element(screen.getByRole("button", { name: /choose an Expert or Suite/i }))
    .not.toBeInTheDocument();
});

const projectId = ProjectId.make("linx-project");
const memberRef = { environmentId, threadId: ThreadId.make("direct-specialist") };
const roster = [
  { memberKey: "lead", title: "Research lead", roleType: "coordinator" },
  { memberKey: "researcher", title: "Researcher", roleType: "specialist" },
] as const;

function setupSuiteSeats() {
  fixture.canOperate = true;
  fixture.workspaceCatalog = {
    enabled: true,
    suites: [
      {
        suiteId: "v2-team",
        name: "Research team",
        revision: 3,
        seats: roster,
        workflows: [{ workflowId: "review", title: "Review runbook" }],
      },
    ],
    contexts: [
      {
        suiteContextId: "existing-context",
        suiteId: "v2-team",
        name: "Existing research",
        status: "open",
        canClose: true,
        seats: roster,
        threads: [],
      },
    ],
  };
  fixture.openContext.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { suiteContextId: "created-context" },
  });
  fixture.openMember.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { threadId: memberRef.threadId, memberKey: "researcher", generation: 1, reused: false },
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId({ environmentId, projectId }, draftTarget);
  return {
    [Symbol.dispose]: () => {
      store.clearDraftThread(draftTarget);
      store.clearDraftThread(memberRef);
    },
  };
}

it.each(["new", "existing"] as const)(
  "keeps %s seat selection local and preserves drafts and the explicit model",
  async (kind) => {
    using _draft = setupSuiteSeats();
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Keep @notes /suite");
    store.setPrompt(memberRef, "Do not overwrite");
    const model = { instanceId: ProviderInstanceId.make("codex"), model: "review" };
    store.setModelSelection(draftTarget, model, { replaceOptions: true, explicit: true });
    await using screen = await render(
      <LinxRolePicker
        environmentId={environmentId}
        draftTarget={draftTarget}
        suiteScope={{ projectId, scope: { kind: "project" } }}
      />,
    );
    await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
    await screen.getByRole("button", { name: "Suites" }).click();
    await screen
      .getByRole("button", { name: kind === "new" ? /Research team/ : /Existing research/ })
      .click();
    await screen.getByRole("button", { name: /Researcher/ }).click();
    const draft = store.getComposerDraft(draftTarget);
    expect(draft?.linxSuiteLaunch).toMatchObject({
      seat: roster[1],
      target: kind === "new" ? { kind, revision: 3 } : { kind, suiteContextId: "existing-context" },
    });
    expect(draft?.prompt).toBe("Keep @notes /suite");
    expect(draft?.modelSelectionByProvider[model.instanceId]).toMatchObject(model);
    expect(store.getComposerDraft(memberRef)?.prompt).toBe("Do not overwrite");
    expect(fixture.openContext).not.toHaveBeenCalled();
    expect(fixture.openMember).not.toHaveBeenCalled();
  },
);

it("keeps the explicit No project scope on a new Suite seat", async () => {
  using _draft = setupSuiteSeats();
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteScope={{ projectId, scope: { kind: "scratch" } }}
    />,
  );
  await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
  await screen.getByRole("button", { name: "Suites" }).click();
  await screen.getByRole("button", { name: /Research team/ }).click();
  await screen.getByRole("button", { name: /Researcher/ }).click();
  expect(
    useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxSuiteLaunch?.scope,
  ).toEqual({ kind: "scratch" });
});

it("disables Suites without a supported project", async () => {
  fixture.canOperate = true;
  await using screen = await render(
    <LinxRolePicker environmentId={environmentId} draftTarget={draftTarget} />,
  );
  await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
  await expect.element(screen.getByRole("button", { name: "Suites" })).toBeDisabled();
});

it("starts a Workflow on its coordinator and isolates subsequent member requests", async () => {
  using _draft = setupSuiteSeats();
  const store = useComposerDraftStore.getState();
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteScope={{ projectId, scope: { kind: "project" } }}
      suiteNextSession
    />,
  );
  const choose = async (name: RegExp) => {
    await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
    await screen.getByRole("button", { name: "Suites" }).click();
    await screen.getByRole("button", { name: /Research team.*members/ }).click();
    await screen.getByRole("button", { name }).click();
    return store.getComposerDraft(draftTarget)?.linxSuiteLaunch;
  };
  const workflow = await choose(/Review runbook/);
  expect(workflow).toMatchObject({
    seat: roster[0],
    workflowId: "review",
    target: { kind: "new" },
  });
  expect((await choose(/Review runbook.*Read-only runbook/))?.target).not.toEqual(workflow?.target);
  const member = await choose(/Researcher/);
  expect(member?.workflowId).toBeUndefined();
  expect(member?.target).not.toEqual(workflow?.target);
  expect(member?.seat).toEqual(roster[1]);
  const lead = await choose(/Research lead/);
  expect(lead?.workflowId).toBeUndefined();
  expect(lead?.target).not.toEqual(member?.target);
  expect(fixture.openContext).not.toHaveBeenCalled();
  expect(fixture.openMember).not.toHaveBeenCalled();
});
