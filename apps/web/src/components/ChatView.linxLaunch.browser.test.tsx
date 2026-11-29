import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type LinxLaunchSuiteInput,
  type LinxLaunchThreadInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("keeps the Expert launch request on retry and returns to native launch when deselected", async () => {
  await page.viewport(1280, 800);
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-linx-launch");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("reserved-linx-draft"),
  });
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
  using _experts = answerRpc(WS_METHODS.linxExpertsList, () =>
    Effect.succeed([
      {
        expertId: "reviewer",
        title: "Reviewer",
        snapshotId: "snap-frozen-reviewer",
        revision: 3,
        contentHash: "a".repeat(64),
        personaPreview: "Review",
        icon: null,
      },
    ]),
  );
  const expertCalls: LinxLaunchThreadInput[] = [];
  using _expertLaunch = answerRpc(WS_METHODS.linxThreadsLaunch, (input: LinxLaunchThreadInput) => {
    expertCalls.push(input);
    return Effect.fail({ code: "launch_failed", message: "Expert launcher is unavailable." });
  });
  const nativeLaunch = vi.fn(() => Effect.never);
  using _nativeLaunch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, nativeLaunch);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const picker = page.getByRole("button", { name: /choose an Expert or Suite/i });
  const editor = page.getByTestId("composer-editor");
  const attach = page.getByRole("button", { name: "Attach files" });
  await expect.element(attach).toBeVisible();
  await expect.element(picker).toBeVisible();
  const modelButton = picker
    .element()
    .closest("[data-chat-composer-footer]")
    ?.querySelector("[data-chat-provider-model-picker]");
  if (!modelButton) throw new Error("The role picker and model picker must share the footer.");
  expect(modelButton.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(picker.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    modelButton.getBoundingClientRect().left,
  );

  await picker.click();
  await page.getByRole("button", { name: "Experts" }).click();
  await page.getByRole("button", { name: "Reviewer" }).click();
  await vi.waitFor(() => expect(picker.element().textContent).toContain("Reviewer"));
  // The slot stays so the footer does not jump; only the action is disabled.
  await expect.element(attach).toBeVisible();
  await expect.element(attach).toBeDisabled();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Review the frozen input" });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Expert launcher is unavailable.")).toBeVisible();
  expect(expertCalls).toHaveLength(1);
  expect(expertCalls[0]).toMatchObject({
    clientRequestId: expect.any(String),
    projectId: PROJECT_ID,
    snapshotId: "snap-frozen-reviewer",
    initialMessage: { text: "Review the frozen input" },
  });
  await expect.element(editor).toHaveTextContent("Review the frozen input");
  // Reselecting the same frozen expert must keep the first attempt's request id.
  await picker.click();
  await page.getByRole("button", { name: "Experts" }).click();
  await page.getByRole("button", { name: "Reviewer" }).click();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(expertCalls).toHaveLength(2));
  expect(expertCalls[1]).toEqual(expertCalls[0]);
  expect(nativeLaunch).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Clear selection" }).first().click();
  await expect.element(attach).toBeEnabled();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(nativeLaunch).toHaveBeenCalledOnce());
  expect(expertCalls).toHaveLength(2);
});

it("gates attachments for a Suite and keeps its launch idempotent across reselection", async () => {
  await page.viewport(1280, 800);
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-linx-suite-launch");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("reserved-linx-suite-draft"),
  });
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
  using _suites = answerRpc(WS_METHODS.linxSuitesList, () =>
    Effect.succeed([
      {
        suiteId: "suite-review",
        name: "Review team",
        currentRevision: 2,
        leadExpertId: "reviewer",
        memberCount: 2,
        archived: false,
        updatedAt: "2026-11-26T00:00:00.000Z",
        icon: null,
      },
    ]),
  );
  const suiteCalls: LinxLaunchSuiteInput[] = [];
  using _suiteLaunch = answerRpc(WS_METHODS.linxSuitesLaunch, (input: LinxLaunchSuiteInput) => {
    suiteCalls.push(input);
    return Effect.fail({ code: "launch_failed", message: "Suite launcher is unavailable." });
  });
  const nativeLaunch = vi.fn(() => Effect.never);
  using _nativeLaunch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, nativeLaunch);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const picker = page.getByRole("button", { name: /choose an Expert or Suite/i });
  const editor = page.getByTestId("composer-editor");
  const attach = page.getByRole("button", { name: "Attach files" });

  await picker.click();
  await page.getByRole("button", { name: /Suites/ }).click();
  await page.getByRole("button", { name: /Review team \d+ members/ }).click();
  await expect.element(picker).toBeVisible();
  await expect.element(attach).toBeVisible();
  await expect.element(attach).toBeDisabled();
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Review with the team" });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Suite launcher is unavailable.")).toBeVisible();
  expect(suiteCalls).toHaveLength(1);
  expect(suiteCalls[0]).toMatchObject({
    clientRequestId: expect.any(String),
    suiteId: "suite-review",
    initialMessage: { text: "Review with the team" },
  });

  await picker.click();
  await page.getByRole("button", { name: /Suites/ }).click();
  await page.getByRole("button", { name: /Review team \d+ members/ }).click();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(suiteCalls).toHaveLength(2));
  expect(suiteCalls[1]?.clientRequestId).toBe(suiteCalls[0]?.clientRequestId);
  expect(nativeLaunch).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Clear selection" }).first().click();
  await expect.element(attach).toBeEnabled();
});
