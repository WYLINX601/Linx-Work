import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";

import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { getRouter } from "~/router";

import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  dispatchedCommands,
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

it("keeps native skill search active across inline typing and composition with the role button present", async () => {
  await page.viewport(1280, 800);
  using _environment = installFakeEnvironment([], {
    providers: [
      {
        ...CODEX_PROVIDER,
        skills: [
          {
            name: "design-review",
            path: "/skills/design-review/SKILL.md",
            enabled: true,
            description: "设计审查",
          },
          {
            name: "writing",
            path: "/skills/writing/SKILL.md",
            enabled: true,
            description: "撰写文章",
          },
        ],
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    showSkillsInSlashMenu: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-native-search");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("reserved-native-search"),
  });
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const insert = (text: string) => cdp().send("Input.insertText", { text });
  await insert("请检查 ");
  await insert("/");
  const design = page.getByText("设计审查");
  const writing = page.getByText("撰写文章");
  await expect.element(writing, { timeout: 2000 }).toBeVisible();
  await insert("des");
  await expect.element(design, { timeout: 2000 }).toBeVisible();
  await expect.element(writing, { timeout: 2000 }).not.toBeInTheDocument();
  await userEvent.keyboard("{Backspace}{Backspace}{Backspace}");
  await expect.element(writing, { timeout: 2000 }).toBeVisible();
  editor.element().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await expect.element(design, { timeout: 1500 }).toBeVisible();
  editor.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  await cdp().send("Input.imeSetComposition", {
    text: "sheji",
    selectionStart: 5,
    selectionEnd: 5,
  });
  await insert("设计");
  await vi.waitFor(() => expect(store.getComposerDraft(draftId)?.prompt).toBe("请检查 /设计"));
  await expect.element(design, { timeout: 2000 }).toBeVisible();
  await expect.element(writing, { timeout: 2000 }).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(store.getComposerDraft(draftId)?.prompt).toBe("请检查 $design-review "),
  );
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);
});
