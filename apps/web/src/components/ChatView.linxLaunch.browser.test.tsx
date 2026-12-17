import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  RunId,
  ThreadId,
  WS_METHODS,
  type LinxAuditRunInput,
  type LinxRunAudit,
  type ModelSelection,
  type LinxLaunchThreadInput,
  type LinxOpenSuiteContextInput,
  type LinxOpenSuiteMemberInput,
  type LinxSuiteMergeContextToMainInput,
  type LinxThreadBinding,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { SuiteRunAudit, SuiteThreadLifecycle } from "~/components/chat/SuiteThreadLifecycle";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { linxSuiteContextState, linxThreadBinding } from "~/state/linx";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

class AuditReadFailed extends Schema.TaggedError<AuditReadFailed>()("AuditReadFailed", {
  message: Schema.String,
}) {}

const withExpertCatalog = <
  T extends {
    readonly instanceId: string;
    readonly models: ReadonlyArray<Record<string, unknown>>;
  } & Record<string, unknown>,
>(
  provider: T,
) => ({
  ...provider,
  expertCatalog: {
    version: 1 as const,
    instanceId: ProviderInstanceId.make(provider.instanceId),
    catalogRevision: "cat_fixture",
    models: provider.models.map((model) => ({ ...model, freshness: "live" as const })),
  },
});

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it.each(["coordinator-root", "direct-member-root", "delegated-child"] as const)(
  "enforces the Suite model lock for %s",
  async (entryKind) => {
    await page.viewport(1280, 800);
    const thread = threadWithHistory(`suite-${entryKind}`, 1);
    const secondaryInstanceId = ProviderInstanceId.make("codex-secondary");
    using _environment = installFakeEnvironment([thread], {
      providers: [
        withExpertCatalog({ ...CODEX_PROVIDER, linxExpertReady: true }),
        withExpertCatalog({
          linxExpertReady: true,
          ...CODEX_PROVIDER,
          instanceId: secondaryInstanceId,
          models: [{ slug: "secondary-model", name: "Secondary model", isCustom: false }],
        }),
      ],
      settings: {
        projectSettingsOverrides: {
          [PROJECT_ID]: { providerInstances: { [secondaryInstanceId]: { enabled: true } } },
        },
      },
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const suiteContextId = `suite-context-${entryKind}`;
    const binding: LinxThreadBinding = {
      threadId: thread.id,
      snapshotId: "frozen-expert",
      expertId: "reviewer",
      revision: 1,
      projectId: PROJECT_ID,
      contentHash: "a".repeat(64),
      suite: {
        name: "Review team",
        revision: 1,
        role: entryKind === "coordinator-root" ? "lead" : "member",
        suiteContextId,
        entryKind,
        lockedDriver: "codex",
        ...(entryKind !== "delegated-child"
          ? { lockedProviderInstanceId: ProviderInstanceId.make("codex") }
          : {}),
      },
      createdAt: "2026-11-26T00:00:00.000Z",
    };
    using _binding = answerRpc(WS_METHODS.linxThreadsGetBinding, () => Effect.succeed(binding));
    using _context = answerRpc(WS_METHODS.linxSuitesGetContextState, () =>
      Effect.succeed({ suiteContextId, status: "open", pendingRuns: 0, pendingDelegations: 0 }),
    );
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });
    const bindingAtom = linxThreadBinding({
      environmentId: ENVIRONMENT_ID,
      input: { threadId: thread.id },
    });
    await vi.waitFor(() => expect(appAtomRegistry.get(bindingAtom)._tag).toBe("Success"));
    const contextAtom = linxSuiteContextState({
      environmentId: ENVIRONMENT_ID,
      input: { suiteContextId },
    });
    await vi.waitFor(() => expect(appAtomRegistry.get(contextAtom)._tag).toBe("Success"));
    if (entryKind === "coordinator-root") {
      await expect
        .element(
          screen.getByText(
            "This coordinator is read-only. Archive it and open a new Pi Agent coordinator.",
          ),
        )
        .toBeVisible();
      return;
    }
    const composer = screen.getByTestId("composer-editor");
    await expect.element(composer).toBeVisible();
    await composer.click();
    const picker = [
      ...screen.container.querySelectorAll<HTMLButtonElement>("[data-chat-provider-model-picker]"),
    ].find((trigger) => !trigger.closest("[inert]") && trigger.checkVisibility());
    expect(picker).toBeDefined();

    if (entryKind === "delegated-child") {
      expect(picker?.disabled).toBe(true);
      return;
    }

    expect(picker?.disabled).toBe(false);
    picker!.click();
    await vi.waitFor(() => {
      const modelOptions = document.querySelector("[data-model-picker-content]");
      expect(modelOptions?.textContent).toContain("GPT-5.5");
      expect(modelOptions?.querySelector("[data-model-picker-provider=codex]")).not.toBeNull();
      expect(
        modelOptions?.querySelector("[data-model-picker-provider=codex-secondary]"),
      ).toBeNull();
    });
  },
);

it.each([
  { version: 1, blocked: false },
  { version: 2, blocked: false },
  { version: 2, blocked: true },
] as const)(
  "handles v$version Expert launch and draft recovery (blocked: $blocked)",
  async ({ version, blocked }) => {
    await page.viewport(1280, 800);
    const ready = { state: "ready" } as const;
    const restricted = { state: "blocked", reason: "ROLE_RESTRICTED" } as const;
    const v1 = {
      version: 1 as const,
      revision: CODEX_PROVIDER.checkedAt,
      byEntry: {
        standalone: blocked
          ? { state: "blocked" as const, reason: "MANAGED_PROFILE_REQUIRED" as const }
          : ready,
        "direct-member-root": ready,
        "delegated-child": ready,
        "coordinator-root": restricted,
        "isolated-replay": restricted,
      },
    };
    using _environment = installFakeEnvironment([], {
      linxSuiteExecution: true,
      providers: [
        withExpertCatalog({
          ...CODEX_PROVIDER,
          linxExpertReady: true,
          ...(version === 2 ? { expertEligibility: v1 } : {}),
        }),
      ],
    });
    const preview = vi.fn(
      (input: { candidates: readonly { selection: ModelSelection; revision: string }[] }) =>
        Effect.succeed({
          selected: { instanceId: "codex", model: "gpt-5.4" },
          source: "expert",
          frozenSkills: [
            {
              packageId: "skill_review",
              name: "frozen-review",
              description: "Review only this scope",
            },
          ],
          results: input.candidates.map((candidate) => ({
            ...candidate,
            allowed: true,
            status: "allowed" as const,
            reason: null,
            admissionReason: null,
            freshness: "live" as const,
            options: "valid" as const,
          })),
        }),
    );
    using _preview = answerRpc(WS_METHODS.linxExpertPreviewModels, preview);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make(`draft-linx-launch-${version}`);
    const store = useComposerDraftStore.getState();
    const threadId = ThreadId.make(`reserved-linx-draft-${version}`);
    store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId,
    });
    const fanout = draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId)),
    );
    using _fanout = { [Symbol.dispose]: () => appAtomRegistry.set(fanout, null) };
    using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
    using _experts = answerRpc(WS_METHODS.linxExpertsList, () =>
      Effect.succeed([
        {
          ...(version === 2
            ? {
                schemaVersion: 2 as const,
                preferredModel: { instanceId: "codex", model: "gpt-5.4" },
              }
            : {}),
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
    using _expertLaunch = answerRpc(
      WS_METHODS.linxThreadsLaunch,
      (input: LinxLaunchThreadInput) => {
        expertCalls.push(input);
        return Effect.fail({ code: "launch_failed", message: "Expert launcher is unavailable." });
      },
    );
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

    appAtomRegistry.set(fanout, [
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" },
    ]);
    await userEvent.click(editor);
    await cdp().send("Input.insertText", { text: "/" });
    await expect.element(page.getByRole("option", { name: /\/model/i })).toBeVisible();
    await userEvent.keyboard("{Escape}{Backspace}");
    await cdp().send("Input.insertText", { text: "@" });
    await vi.waitFor(() => expect(store.getComposerDraft(draftId)?.prompt).toBe("@"));
    await expect.element(page.getByRole("button", { name: "Experts" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}{Backspace}");
    await picker.click();
    await page.getByRole("button", { name: "Experts" }).click();
    await page.getByRole("button", { name: "Reviewer" }).click();
    await vi.waitFor(() => expect(picker.element().textContent).toContain("Reviewer"));
    expect(picker.element().closest("[data-chat-role-picker]")).not.toBeNull();
    await userEvent.click(editor);
    if (version === 2 && !blocked) {
      await expect.element(page.getByText(/Unavailable providers/)).not.toBeInTheDocument();
      await cdp().send("Input.insertText", { text: "/froz" });
      await expect.element(page.getByText("Review only this scope")).toBeVisible();
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(store.getComposerDraft(draftId)?.prompt).toBe("$frozen-review "),
      );
      await userEvent.keyboard("{Meta>}a{/Meta}{Backspace}");
      await vi.waitFor(() => expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe(""));
    }
    const threadMention = "@thread";
    await cdp().send("Input.insertText", { text: threadMention });
    await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
    await userEvent.keyboard("{Backspace}".repeat(threadMention.length));
    // The slot stays so the footer does not jump; only the action is disabled.
    await expect.element(attach).toBeVisible();
    await expect.element(attach).toBeDisabled();
    await userEvent.click(editor);
    await cdp().send("Input.insertText", { text: "Review the frozen input" });
    await userEvent.keyboard("{Enter}");
    if (blocked) {
      await expect.element(page.getByText(/A managed Codex account is required/)).toBeVisible();
      expect(document.querySelector("[data-chat-provider-unavailable]")).toBeNull();
      expect(store.getComposerDraft(draftId)?.prompt).toBe("Review the frozen input");
      expect(expertCalls).toHaveLength(0);
      expect(preview).not.toHaveBeenCalled();
      expect(nativeLaunch).not.toHaveBeenCalled();
      return;
    }
    await expect.element(page.getByText("Expert launcher is unavailable.")).toBeVisible();
    if (version === 2)
      expect(preview).toHaveBeenCalledWith(
        expect.objectContaining({ target: { kind: "expert", snapshotId: "snap-frozen-reviewer" } }),
      );
    expect(expertCalls).toHaveLength(1);
    expect(expertCalls[0]?.modelSelection === undefined).toBe(version === 2);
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
    expect(appAtomRegistry.get(fanout)).toHaveLength(2);
    appAtomRegistry.set(fanout, null);
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(nativeLaunch).toHaveBeenCalledOnce());
    expect(expertCalls).toHaveLength(2);
  },
);

it("gates attachments for a Suite and keeps its launch idempotent across reselection", async () => {
  await page.viewport(1280, 800);
  using _environment = installFakeEnvironment([], {
    linxSuiteExecution: true,
    providers: [withExpertCatalog({ ...CODEX_PROVIDER, linxExpertReady: true })],
  });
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
  using _catalog = answerRpc(WS_METHODS.linxSuitesWorkspaceCatalog, () =>
    Effect.succeed({
      enabled: true,
      contexts: [],
      suites: [
        {
          suiteId: "suite-review",
          name: "Review team",
          revision: 2,
          seats: [{ memberKey: "reviewer", title: "Reviewer", roleType: "specialist" }],
          workflows: [],
        },
      ],
    }),
  );
  const suiteCalls: LinxOpenSuiteContextInput[] = [];
  using _suiteLaunch = answerRpc(
    WS_METHODS.linxSuitesOpenContext,
    (input: LinxOpenSuiteContextInput) => {
      suiteCalls.push(input);
      return Effect.fail({ code: "launch_failed", message: "Suite launcher is unavailable." });
    },
  );
  const nativeLaunch = vi.fn(() => Effect.never);
  using _nativeLaunch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, nativeLaunch);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const picker = page.getByRole("button", { name: /choose an Expert or Suite/i });
  const editor = page.getByTestId("composer-editor");
  const attach = page.getByRole("button", { name: "Attach files" });

  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "Review with " });
  await cdp().send("Input.insertText", { text: "/" });
  await expect.element(page.getByRole("option", { name: /\/model/i })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Suites" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}{Backspace}");
  await picker.click();
  await page.getByRole("button", { name: /Suites/ }).click();
  await page.getByRole("button", { name: /Review team \d+ members/ }).click();
  await page.getByRole("button", { name: /Reviewer Specialist/ }).click();

  expect(suiteCalls).toHaveLength(0);
  await expect.element(picker).toBeVisible();
  await expect.element(attach).toBeVisible();
  await expect.element(attach).toBeDisabled();
  await userEvent.click(editor);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "the team" });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Suite launcher is unavailable.")).toBeVisible();
  expect(suiteCalls).toHaveLength(1);
  expect(suiteCalls[0]).toMatchObject({
    clientRequestId: expect.any(String),
    suiteId: "suite-review",
    revision: 2,
    projectId: PROJECT_ID,
  });

  await picker.click();
  await page.getByRole("button", { name: /Suites/ }).click();
  await page.getByRole("button", { name: /Review team \d+ members/ }).click();
  await page.getByRole("button", { name: /Reviewer Specialist/ }).click();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(suiteCalls).toHaveLength(2));
  expect(suiteCalls[1]?.clientRequestId).toBe(suiteCalls[0]?.clientRequestId);
  expect(nativeLaunch).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Clear selection" }).first().click();
  await expect.element(attach).toBeEnabled();
});

it.each(["new", "existing", "conflict"] as const)(
  "defers Suite dispatch until send (%s workspace)",
  async (mode) => {
    await page.viewport(1280, 800);
    const specialist = threadWithHistory("direct-suite-researcher", 0);
    using _environment = installFakeEnvironment([specialist], {
      acceptCommands: true,
      linxSuiteExecution: true,
      providers: [withExpertCatalog({ ...CODEX_PROVIDER, linxExpertReady: true })],
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make("draft-linx-v2-suite-seat");
    const store = useComposerDraftStore.getState();
    const memberRef = scopeThreadRef(ENVIRONMENT_ID, specialist.id);
    store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
    using _draft = {
      [Symbol.dispose]: () => {
        store.clearDraftThread(draftId);
        store.clearDraftThread(memberRef);
      },
    };
    const suiteContextId = "research-context";
    if (mode !== "new") {
      store.setLinxSuiteLaunch(draftId, {
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        suiteId: "research-team",
        name: "Artifact research team",
        target: { kind: "existing", suiteContextId },
        seat: { memberKey: "researcher", title: "Artifact researcher", roleType: "specialist" },
        attempt: null,
      });
    }
    if (mode === "conflict") store.setPrompt(memberRef, "Existing unsent text");
    using _catalog = answerRpc(WS_METHODS.linxSuitesWorkspaceCatalog, () =>
      Effect.succeed({
        enabled: true,
        suites: [
          {
            suiteId: "research-team",
            revision: 3,
            name: "Artifact research team",
            seats: [
              { memberKey: "lead", title: "Team lead", roleType: "coordinator" },
              { memberKey: "researcher", title: "Artifact researcher", roleType: "specialist" },
            ],
            workflows: [],
          },
        ],
        contexts: [],
      }),
    );
    const openContext = vi.fn((_input: LinxOpenSuiteContextInput) =>
      Effect.succeed({
        suiteContextId,
        suiteSnapshotId: "research-snapshot",
        contextRevision: 1,
        references: [],
      }),
    );
    const openMember = vi.fn((_input: LinxOpenSuiteMemberInput) =>
      Effect.succeed({
        threadId: specialist.id,
        memberKey: "researcher",
        generation: 1,
        reused: mode !== "new",
      }),
    );
    using _openContext = answerRpc(WS_METHODS.linxSuitesOpenContext, openContext);
    using _openMember = answerRpc(WS_METHODS.linxSuitesOpenMember, openMember);
    using _binding = answerRpc(WS_METHODS.linxThreadsGetBinding, () =>
      Effect.succeed({
        threadId: specialist.id,
        frozenSkills: [
          {
            packageId: "skill_123456789012345678901234",
            name: "frozen-review",
            category: "professional",
            description: "Review only this scope",
          },
        ],
        snapshotId: "frozen-researcher",
        expertId: "researcher",
        revision: 1,
        projectId: PROJECT_ID,
        contentHash: "a".repeat(64),
        suite: {
          name: "Artifact research team",
          revision: 3,
          role: "member",
          suiteContextId,
          entryKind: "direct-member-root",
          lockedProviderInstanceId: null,
        },
        createdAt: "2026-11-26T00:00:00.000Z",
      }),
    );
    using _context = answerRpc(WS_METHODS.linxSuitesGetContextState, () =>
      Effect.succeed({ suiteContextId, status: "open", pendingRuns: 0, pendingDelegations: 0 }),
    );
    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const text = "Keep /suite and @example unsent";
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await cdp().send("Input.insertText", { text });
    if (mode === "new") {
      await page.getByRole("button", { name: /choose an Expert or Suite/i }).click();
      await page.getByRole("button", { name: "Suites" }).click();
      await page.getByRole("button", { name: /Artifact research team/ }).click();
      expect(openMember).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Artifact researcher Specialist" }).click();
    }
    expect(openContext).not.toHaveBeenCalled();
    expect(openMember).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt).toBe(text);
    expect(store.getComposerDraft(draftId)?.linxSuiteLaunch?.seat.memberKey).toBe("researcher");
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    if (mode === "conflict") {
      await expect.element(page.getByText(/This member already has a draft/)).toBeVisible();
      expect(openContext).not.toHaveBeenCalled();
      expect(store.getComposerDraft(memberRef)?.prompt).toBe("Existing unsent text");
      expect(store.getComposerDraft(draftId)?.prompt).toBe(text);
      expect(dispatchedCommands().filter((c) => c.type === "message.dispatch")).toHaveLength(0);
      return;
    }
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${specialist.id}`);
    });

    if (mode !== "new") expect(openContext).not.toHaveBeenCalled();
    else
      expect(openContext).toHaveBeenCalledExactlyOnceWith({
        suiteId: "research-team",
        revision: 3,
        projectId: PROJECT_ID,
        scope: { kind: "project" },
        clientRequestId: expect.any(String),
      });
    expect(openMember).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ suiteContextId, memberKey: "researcher" }),
    );
    const messages = dispatchedCommands().filter(({ type }) => type === "message.dispatch");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ threadId: specialist.id, text });
    expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe("");
  },
);

function makeSuiteRunAudit(
  input: LinxAuditRunInput,
  overrides: Partial<LinxRunAudit> = {},
): LinxRunAudit {
  return {
    ...input,
    runStatus: "succeeded",
    conclusion: "reconstructible",
    snapshotId: "frozen-expert",
    assemblyHash: "a".repeat(64),
    suiteContextId: "historical-context",
    suiteSnapshotId: "frozen-suite",
    memberKey: "researcher",
    sandbox: "read-only",
    providerVersion: "1.5.2",
    modelSelection: null,
    continuationOfRunId: null,
    turns: [
      {
        turnId: "provider-turn",
        instanceId: "fixture-pi",
        model: `${input.runId}-model`,
        status: "completed",
      },
    ],
    items: [],
    references: [],
    artifactEvidence: {
      deliveryClassification: "commandResult",
      calls: [
        {
          nativeCallId: "command-call",
          providerTurnId: "provider-turn",
          kind: "command",
          driver: "pi",
          model: `${input.runId}-model`,
          cwd: "/workspace",
          commandSha256: "a".repeat(64),
          exitCode: 0,
          binding: "verified",
          classification: "commandResult",
          reasons: ["frozen-delivery-not-proven"],
        },
      ],
      artifacts: [
        {
          nativeCallId: "artifact-call",
          relativePath: "deliverables/output.md",
          expectedSha256: null,
          recordedSha256: "b".repeat(64),
          observedSha256: "b".repeat(64),
          producedOrUpdated: true,
          verification: "verified",
          classification: "commandResult",
          reasons: [],
        },
      ],
      reasons: ["frozen-delivery-not-proven"],
      truncated: false,
    },
    gaps: [],
    ...overrides,
  };
}

it("shows a compact Suite run summary and expands the selected run audit", async () => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make("historical-suite-thread");
  const earlier = RunId.make("earlier-run");
  const latest = RunId.make("latest-run");
  const audit = vi.fn((input: LinxAuditRunInput) =>
    Effect.succeed(
      makeSuiteRunAudit(input, {
        conclusion: input.runId === earlier ? "reconstructible" : "partial",
        gaps:
          input.runId === earlier
            ? []
            : ["reference_evidence_unavailable", "ordered_provider_input_unavailable"],
      }),
    ),
  );
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, audit);
  const replay = vi.fn((input: LinxAuditRunInput) =>
    audit(input).pipe(Effect.map((value) => ({ status: "not_available" as const, audit: value }))),
  );
  using _replay = answerRpc(WS_METHODS.linxThreadsReplayRun, replay);
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[earlier, latest]} />,
  );

  const summary = screen.getByRole("button", { name: /Some evidence verified/ });
  await expect.element(summary).toBeVisible();
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  const detailsId = summary.element().getAttribute("aria-controls");
  expect(detailsId).toBeTruthy();
  const details = document.getElementById(detailsId!)!;
  expect(details.hidden).toBe(true);
  expect(screen.getByText("latest-run-model · fixture-pi").query()).toBeNull();
  expect(screen.getByText("latest-run").query()).toBeNull();

  const runPicker = screen.getByRole("combobox", { name: "Run" }).element() as HTMLSelectElement;
  expect(runPicker.value).toBe(latest);
  expect([...runPicker.options].map((option) => option.textContent)).toEqual(["#1", "#2"]);

  await summary.click();
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  expect(details.hidden).toBe(false);
  await expect.element(screen.getByText("latest-run-model · fixture-pi")).toBeVisible();
  await expect.element(screen.getByText("frozen-suite")).toBeVisible();
  await expect.element(screen.getByText("Command result only")).toBeVisible();
  await expect.element(screen.getByText("1 of 1 native calls bound")).toBeVisible();
  await expect.element(screen.getByText("deliverables/output.md")).toBeVisible();
  await expect.element(screen.getByText("latest-run")).toBeVisible();
  await expect
    .element(screen.getByText("Some reference evidence is unavailable with the current access."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Ordered provider input cannot be reconstructed."))
    .toBeVisible();
  expect(screen.getByRole("button", { name: "Replay in a read-only thread" }).query()).toBeNull();

  runPicker.value = earlier;
  runPicker.dispatchEvent(new Event("change", { bubbles: true }));
  const reconstructible = screen.getByRole("button", {
    name: /Historical input is reconstructible/,
  });
  await expect.element(reconstructible).toBeVisible();
  await expect.element(reconstructible).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("earlier-run-model · fixture-pi")).toBeVisible();
  expect(screen.getByText("latest-run-model · fixture-pi").query()).toBeNull();
  expect(audit.mock.calls.map(([input]) => input)).toEqual([
    { threadId, runId: latest },
    { threadId, runId: earlier },
  ]);
  expect(replay).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Replay in a read-only thread" }).click();
  await expect
    .element(screen.getByText("Replay is no longer available for this run."))
    .toBeVisible();
  await expect.element(reconstructible).toHaveAttribute("aria-expanded", "true");
  expect(replay).toHaveBeenCalledExactlyOnceWith({
    threadId,
    runId: earlier,
    clientRequestId: expect.any(String),
  });
});

it("keeps loading and switched runs from leaking stale audit details", async () => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make("loading-suite-thread");
  const earlier = RunId.make("loading-earlier-run");
  const latest = RunId.make("loading-latest-run");
  const audit = vi.fn((input: LinxAuditRunInput) => {
    if (input.runId === latest) return Effect.never;
    return Effect.succeed(
      makeSuiteRunAudit(input, {
        turns: [
          {
            turnId: "earlier-turn",
            instanceId: "fixture-pi",
            model: "earlier-model",
            status: "completed",
          },
        ],
      }),
    );
  });
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, audit);
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[earlier, latest]} />,
  );

  const loadingSummary = screen.getByRole("button", { name: /Loading run record/ });
  await expect.element(loadingSummary).toBeVisible();
  await loadingSummary.click();
  await expect.element(loadingSummary).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("earlier-model · fixture-pi").query()).toBeNull();

  const runPicker = screen.getByRole("combobox", { name: "Run" }).element() as HTMLSelectElement;
  runPicker.value = earlier;
  runPicker.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(screen.getByText("earlier-model · fixture-pi")).toBeVisible();

  runPicker.value = latest;
  runPicker.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(screen.getByText("Loading run record…")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /Loading run record/ }))
    .toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("earlier-model · fixture-pi").query()).toBeNull();
});

it("shows a failed audit summary with its error and a working retry", async () => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make("failed-suite-thread");
  const runId = RunId.make("failed-run");
  let fail = true;
  const audit = vi.fn((input: LinxAuditRunInput) =>
    fail
      ? Effect.fail(new AuditReadFailed({ message: "Audit record is missing." }))
      : Effect.succeed(makeSuiteRunAudit(input)),
  );
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, audit);
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[runId]} />,
  );

  const summary = screen.getByRole("button", { name: /Run record unavailable/ });
  await expect.element(summary).toBeVisible();
  await summary.click();
  await expect.element(screen.getByText("Audit record is missing.")).toBeVisible();
  const callsBeforeRetry = audit.mock.calls.length;
  fail = false;
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect
    .element(screen.getByRole("button", { name: /Historical input is reconstructible/ }))
    .toBeVisible();
  expect(audit.mock.calls.length).toBeGreaterThan(callsBeforeRetry);
});

it.each([
  {
    key: "reconstructible",
    conclusion: "reconstructible" as const,
    summary: "Historical input is reconstructible",
    gaps: [] as string[],
    reason: null,
    replay: true,
  },
  {
    key: "partial",
    conclusion: "partial" as const,
    summary: "Some evidence verified",
    gaps: ["ordered_provider_input_unavailable"],
    reason: "Ordered provider input cannot be reconstructed.",
    replay: false,
  },
  {
    key: "integrity",
    conclusion: "integrity_failure" as const,
    summary: "Run identity unverified",
    gaps: ["frozen_identity_unverified"],
    reason: "Frozen Expert or Suite identity could not be verified.",
    replay: false,
  },
] as const)("shows $conclusion as a compact summary with its reasons", async (testCase) => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make(`audit-${testCase.key}-thread`);
  const runId = RunId.make(`audit-${testCase.key}-run`);
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, (input: LinxAuditRunInput) =>
    Effect.succeed(
      makeSuiteRunAudit(input, {
        conclusion: testCase.conclusion,
        gaps: testCase.gaps,
      }),
    ),
  );
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[runId]} />,
  );

  const summary = screen.getByRole("button", { name: new RegExp(testCase.summary) });
  await expect.element(summary).toBeVisible();
  expect(screen.getByText("frozen-expert").query()).toBeNull();
  await summary.click();
  await expect.element(screen.getByText("frozen-expert")).toBeVisible();
  if (testCase.reason !== null) {
    await expect.element(screen.getByText(testCase.reason)).toBeVisible();
  }
  if (testCase.replay) {
    await expect
      .element(screen.getByRole("button", { name: "Replay in a read-only thread" }))
      .toBeVisible();
  } else {
    expect(screen.getByRole("button", { name: "Replay in a read-only thread" }).query()).toBeNull();
  }
});

it.each([
  { key: "matching", name: "matching", threadMismatch: false, runMismatch: false, replay: true },
  {
    key: "thread",
    name: "mismatched thread",
    threadMismatch: true,
    runMismatch: false,
    replay: false,
  },
  {
    key: "run",
    name: "mismatched run",
    threadMismatch: false,
    runMismatch: true,
    replay: false,
  },
] as const)("gates replay for $name", async (testCase) => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make(`replay-${testCase.key}-thread`);
  const runId = RunId.make(`replay-${testCase.key}-run`);
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, (input: LinxAuditRunInput) =>
    Effect.succeed(
      makeSuiteRunAudit(input, {
        threadId: testCase.threadMismatch ? ThreadId.make("other-thread") : threadId,
        runId: testCase.runMismatch ? RunId.make("other-run") : runId,
      }),
    ),
  );
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[runId]} />,
  );

  await screen.getByRole("button", { name: /Historical input is reconstructible/ }).click();
  if (testCase.replay) {
    await expect
      .element(screen.getByRole("button", { name: "Replay in a read-only thread" }))
      .toBeVisible();
  } else {
    expect(screen.getByRole("button", { name: "Replay in a read-only thread" }).query()).toBeNull();
  }
});

it("supports keyboard disclosure and keeps replay clicks inside the details", async () => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make("keyboard-suite-thread");
  const runId = RunId.make("keyboard-run");
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, (input: LinxAuditRunInput) =>
    Effect.succeed(makeSuiteRunAudit(input)),
  );
  const replay = vi.fn(() => Effect.never);
  using _replay = answerRpc(WS_METHODS.linxThreadsReplayRun, replay);
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[runId]} />,
  );

  const summary = screen.getByRole("button", { name: /Historical input is reconstructible/ });
  summary.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(summary).toHaveAttribute("aria-expanded", "false");
  expect(document.activeElement).toBe(summary.element());
  await userEvent.keyboard(" ");
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");

  await screen.getByRole("button", { name: "Replay in a read-only thread" }).click();
  await expect.element(summary).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("button", { name: "Starting replay…" })).toBeDisabled();
  expect(replay).toHaveBeenCalledTimes(1);
});

it("keeps long audit values inside the details scroll area", async () => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const threadId = ThreadId.make("long-suite-thread");
  const runId = RunId.make(`run-${"x".repeat(120)}`);
  const longPath = `deliverables/${"deep/".repeat(30)}output.md`;
  using _audit = answerRpc(WS_METHODS.linxThreadsAuditRun, (input: LinxAuditRunInput) => {
    const base = makeSuiteRunAudit(input);
    const artifactEvidence = base.artifactEvidence;
    if (artifactEvidence === undefined) return Effect.succeed(base);
    return Effect.succeed({
      ...base,
      assemblyHash: "a".repeat(256),
      replayOf: { threadId, runId: RunId.make(`source-${"s".repeat(120)}`) },
      references: Array.from({ length: 24 }, (_, index) => ({
        refId: `reference-${index}-${"r".repeat(80)}`,
        version: `v${index}-${"v".repeat(40)}`,
        sha256: "c".repeat(256),
        verification: index % 2 === 0 ? ("verified" as const) : ("unavailable" as const),
      })),
      artifactEvidence: {
        ...artifactEvidence,
        artifacts: [
          {
            nativeCallId: "long-artifact",
            relativePath: longPath,
            expectedSha256: null,
            recordedSha256: "d".repeat(256),
            observedSha256: "d".repeat(256),
            producedOrUpdated: true,
            verification: "verified",
            classification: "commandResult",
            reasons: [],
          },
        ],
      },
    });
  });
  const container = document.createElement("div");
  container.style.cssText = "width: 280px; height: 800px;";
  await using screen = await render(
    <SuiteRunAudit environmentId={ENVIRONMENT_ID} threadId={threadId} runIds={[runId]} />,
    { container },
  );

  const summary = screen.getByRole("button", { name: /Historical input is reconstructible/ });
  await summary.click();
  const details = document.getElementById(summary.element().getAttribute("aria-controls")!)!;
  expect(details.scrollWidth).toBeLessThanOrEqual(details.clientWidth + 1);
  expect(details.scrollHeight).toBeGreaterThan(details.clientHeight);
  expect(getComputedStyle(details).overflowY).toBe("auto");
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth + 1);
});

it("displays the open Suite worktree status strip and merges changes to main", async () => {
  using _environment = installFakeEnvironment([], { linxSuiteExecution: true });
  const merge = vi.fn((input: LinxSuiteMergeContextToMainInput) =>
    Effect.succeed(
      input.suiteContextId === "ctx-conflict"
        ? {
            status: "conflict" as const,
            targetBranch: "main",
            sourceBranch: "linx/suite-ctx-1",
            commitSha: null,
            conflictingFiles: ["README.md"],
            summary: "Conflict in README.md",
          }
        : {
            status: "merged" as const,
            targetBranch: "main",
            sourceBranch: "linx/suite-ctx-1",
            commitSha: "1234567890abcdef".repeat(2) + "12345678",
            conflictingFiles: [],
            summary: "Merged cleanly.",
          },
    ),
  );
  using _merge = answerRpc(WS_METHODS.linxSuitesMergeContextToMain, merge);

  await using mergedScreen = await render(
    <SuiteThreadLifecycle
      environmentId={ENVIRONMENT_ID}
      readOnly={false}
      worktreePath="/worktrees/repo/linx-suite-ctx-1"
      replay={false}
      state={{
        suiteContextId: "ctx-open-wt",
        status: "open",
        pendingRuns: 0,
        pendingDelegations: 0,
        contextWorktreePath: "/worktrees/repo/linx-suite-ctx-1",
        contextBranch: "linx/suite-ctx-1",
        contextHeadSha: "abcdef1234567890",
        writeLeaseThreadId: null,
        mainWorkspaceDirty: true,
        pendingParallelMerges: 1,
      }}
    />,
  );
  await expect.element(mergedScreen.getByText("Shared serial worktree")).toBeVisible();
  await expect.element(mergedScreen.getByText("linx/suite-ctx-1")).toBeVisible();
  await expect.element(mergedScreen.getByText("abcdef12")).toBeVisible();
  await expect
    .element(
      mergedScreen.getByText("Created from clean HEAD: main workspace had uncommitted changes"),
    )
    .toBeVisible();
  await expect.element(mergedScreen.getByText("1 parallel branches pending merge")).toBeVisible();
  await mergedScreen.getByRole("button", { name: "Merge to main" }).click();
  await expect.element(mergedScreen.getByText("Merged into main (12345678)")).toBeVisible();
  expect(merge).toHaveBeenCalledExactlyOnceWith({
    suiteContextId: "ctx-open-wt",
    strategy: "squash",
  });

  await using conflictScreen = await render(
    <SuiteThreadLifecycle
      environmentId={ENVIRONMENT_ID}
      readOnly={true}
      worktreePath="/worktrees/repo/linx-suite-ctx-conflict"
      replay={false}
      state={{
        suiteContextId: "ctx-conflict",
        status: "open",
        pendingRuns: 0,
        pendingDelegations: 0,
        contextWorktreePath: "/worktrees/repo/linx-suite-ctx-conflict",
        contextBranch: "linx/suite-ctx-conflict",
        contextHeadSha: "fedcba9876543210",
        writeLeaseThreadId: null,
        mainWorkspaceDirty: false,
      }}
    />,
  );
  await conflictScreen.getByRole("button", { name: "Merge to main" }).click();
  await expect.element(conflictScreen.getByText("Merge conflict in: README.md")).toBeVisible();
});
