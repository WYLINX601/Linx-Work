import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type LinxSuiteWorkspaceCatalog,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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
  fixture.canOperate = true;
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, "Review this");
  await using screen = await render(
    <LinxRolePicker environmentId={environmentId} draftTarget={draftTarget} />,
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
    await expect.element(screen.getByRole("button", { name: /Review team/ })).toBeVisible();
    expect(document.body.textContent).not.toContain("suite-fixed");
    expect(document.body.textContent).not.toContain("v4");
    await screen.getByRole("button", { name: /Review team/ }).click();
    await vi.waitFor(() => {
      expect(
        screen.getByRole("button", { name: /choose an Expert or Suite/i }).element().textContent,
      ).toContain("Review team");
    });
    // Picking one role clears the other.
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxLaunch ?? null,
    ).toBeNull();
    expect(
      useComposerDraftStore.getState().getComposerDraft(draftTarget)?.linxSuiteLaunch?.suite
        .suiteId,
    ).toBe("suite-fixed");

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
    suites: [{ suiteId: "v2-team", name: "Research team", revision: 3, seats: roster }],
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

it("retries the same explicit Suite seat after an RPC or navigation failure without sending", async () => {
  using _draft = setupSuiteSeats();
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, "My unsent research brief");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("select-pi"),
    model: "explicit-research-model",
    options: [{ id: "thinking", value: "high" }],
  };
  store.setModelSelection(draftTarget, modelSelection, { explicit: true });
  fixture.openMember.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("Seat response was lost.")),
  });
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteProjectId={projectId}
    />,
  );
  const router = screen.router!;
  const navigate = vi
    .spyOn(router, "navigate")
    .mockRejectedValueOnce(new Error("navigation unavailable"));
  const pickRole = screen.getByRole("button", { name: /choose an Expert or Suite/i });
  await pickRole.click();
  await screen.getByRole("button", { name: "Suite teams" }).click();
  await screen.getByRole("button", { name: "Research team New workspace" }).click();
  expect(fixture.openContext).not.toHaveBeenCalled();
  expect(fixture.openMember).not.toHaveBeenCalled();
  const specialist = screen.getByRole("button", { name: "Researcher Specialist" });
  await specialist.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Seat response was lost.");
  expect(store.getComposerDraft(draftTarget)?.prompt).toBe("My unsent research brief");
  expect(navigate).not.toHaveBeenCalled();
  await specialist.click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not open this Suite seat.");
  expect(store.getComposerDraft(draftTarget)?.prompt).toBe("My unsent research brief");
  expect(store.getComposerDraft(memberRef)).toBeNull();
  expect(fixture.openMember).toHaveBeenNthCalledWith(2, {
    environmentId,
    input: { suiteContextId: "created-context", memberKey: "researcher", modelSelection },
  });
  await specialist.click();
  await vi.waitFor(() => {
    expect(fixture.openContext).toHaveBeenCalledTimes(3);
    expect(fixture.openContext.mock.calls[2]).toEqual(fixture.openContext.mock.calls[0]);
    expect(fixture.openMember.mock.calls[2]).toEqual(fixture.openMember.mock.calls[0]);
    expect(fixture.openContext.mock.calls[1]).toEqual(fixture.openContext.mock.calls[0]);
    expect(fixture.openMember.mock.calls[1]).toEqual(fixture.openMember.mock.calls[0]);
    expect(navigate.mock.calls[1]?.[0]).toEqual({
      to: "/$environmentId/$threadId",
      params: memberRef,
    });
    expect(store.getComposerDraft(memberRef)?.prompt).toBe("My unsent research brief");
    expect(store.getComposerDraft(draftTarget)).toBeNull();
  });
});

it("reuses an existing workspace and preserves both drafts when the seat already has unsent text", async () => {
  using _draft = setupSuiteSeats();
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, "Original draft");
  store.setPrompt(memberRef, "Seat draft");
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteProjectId={projectId}
    />,
  );
  await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
  await screen.getByRole("button", { name: "Suite teams" }).click();
  await screen.getByRole("button", { name: "Existing research Open workspace" }).click();
  await screen.getByRole("button", { name: "Researcher Specialist" }).click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${memberRef.threadId}`);
  });
  expect(fixture.openContext).not.toHaveBeenCalled();
  expect(fixture.openMember).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { suiteContextId: "existing-context", memberKey: "researcher" },
  });
  expect(store.getComposerDraft(draftTarget)?.prompt).toBe("Original draft");
  expect(store.getComposerDraft(memberRef)?.prompt).toBe("Seat draft");
});

it("preserves the draft model when a Suite seat is reused", async () => {
  using _draft = setupSuiteSeats();
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftTarget, "Draft with an explicit model");
  const selection = { instanceId: ProviderInstanceId.make("select-pi"), model: "draft-model" };
  store.setModelSelection(draftTarget, selection, { explicit: true });
  fixture.openMember.mockResolvedValueOnce({
    _tag: "Success",
    value: { threadId: memberRef.threadId, memberKey: "researcher", generation: 1, reused: true },
  });
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteProjectId={projectId}
    />,
  );
  await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
  await screen.getByRole("button", { name: "Suite teams" }).click();
  await screen.getByRole("button", { name: "Existing research Open workspace" }).click();
  await screen.getByRole("button", { name: "Researcher Specialist" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${memberRef.threadId}`),
  );
  expect(store.getComposerDraft(draftTarget)?.prompt).toBe("Draft with an explicit model");
  expect(
    store.getComposerDraft(draftTarget)?.modelSelectionByProvider[selection.instanceId],
  ).toEqual(selection);
  expect(store.getComposerDraft(memberRef)).toBeNull();
});

it("keeps linked draft context in place before opening any Suite seat", async () => {
  using _draft = setupSuiteSeats();
  const store = useComposerDraftStore.getState();
  store.setTerminalContexts(draftTarget, [
    {
      id: "terminal-context-1",
      threadId: ThreadId.make("origin"),
      terminalId: "terminal",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "local-only selected output",
      createdAt: "2026-11-26T00:00:00.000Z",
    },
  ]);
  await using screen = await render(
    <LinxRolePicker
      environmentId={environmentId}
      draftTarget={draftTarget}
      suiteProjectId={projectId}
    />,
  );
  await screen.getByRole("button", { name: /choose an Expert or Suite/i }).click();
  await screen.getByRole("button", { name: "Suite teams" }).click();
  await screen.getByRole("button", { name: "Research team New workspace" }).click();
  await screen.getByRole("button", { name: "Researcher Specialist" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Remove attachments and linked context before opening a Suite seat.");
  expect(store.getComposerDraft(draftTarget)?.terminalContexts).toHaveLength(1);
  expect(fixture.openContext).not.toHaveBeenCalled();
  expect(fixture.openMember).not.toHaveBeenCalled();
});
