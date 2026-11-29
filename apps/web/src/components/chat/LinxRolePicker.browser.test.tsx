import { EnvironmentId } from "@t3tools/contracts";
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
