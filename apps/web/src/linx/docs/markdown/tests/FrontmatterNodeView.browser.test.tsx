import type { Editor } from "@tiptap/core";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../../../test/render";
import { LinxMarkdownSurface, type LinxMarkdownSurfaceProps } from "../LinxMarkdownSurface";
import { markdownSample } from "../MarkdownSamples";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-fm"));
const REVISION = "f".repeat(64);

const mocks = vi.hoisted(() => ({
  changeFileSaveSession: vi.fn(),
  useFileSaveSession: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  getProjectFileQueryAtom: vi.fn(() => ({})),
  getServerConfirmedProjectFileQueryData: vi.fn(),
  openExternal: vi.fn(async () => undefined),
}));

vi.mock("~/components/files/fileSaveSessions", () => ({
  useFileSaveSession: mocks.useFileSaveSession,
  useFileSaveConflict: () => null,
  changeFileSaveSession: mocks.changeFileSaveSession,
  flush: vi.fn(async () => "saved"),
  getConfirmedFileRevision: vi.fn(() => null),
  resolveConflict: vi.fn(async () => true),
  setBlockedFileDraft: vi.fn(),
  syncExternalCleanRevision: vi.fn(),
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  clearProjectFileQueryData: vi.fn(),
  submitConfirmedProjectFileQueryData: vi.fn(),
  getProjectFileConflictReadAtom: mocks.getProjectFileQueryAtom,
  getProjectFileQueryAtom: mocks.getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: mocks.setProjectFileQueryData,
  useProjectEntriesQuery: () => ({
    data: { entries: [], truncated: false },
    error: null,
    isPending: false,
    refresh: () => undefined,
  }),
}));

vi.mock("~/state/session", async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
}));

vi.mock("~/state/projects", () => ({
  projectEnvironment: { writeFile: {} },
}));

vi.mock("~/components/chat/MermaidDiagram", () => ({
  MermaidDiagram: () => null,
}));

vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => "light",
}));

vi.mock("@pierre/diffs/react", () => ({
  FileDiff: () => null,
}));

vi.mock("~/localApi", () => ({
  readLocalApi: () => ({
    shell: {
      openExternal: mocks.openExternal,
    },
  }),
}));

function setup(contents: string, relativePath = "notes/frontmatter.md"): void {
  mocks.changeFileSaveSession.mockClear();
  mocks.useFileSaveSession.mockClear();
  mocks.setProjectFileQueryData.mockClear();
  mocks.openExternal.mockClear();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    relativePath,
    contents,
    byteLength: new TextEncoder().encode(contents).byteLength,
    truncated: false,
    sha256: REVISION,
    exists: true,
  });
}

function makeProps(
  contents: string,
  overrides: Partial<LinxMarkdownSurfaceProps> = {},
): LinxMarkdownSurfaceProps {
  return {
    environmentId: ENVIRONMENT_ID,
    cwd: "/repo",
    relativePath: "notes/frontmatter.md",
    threadRef: THREAD_REF,
    contents,
    workspaceMutationId: "revision-1",
    canWriteFiles: true,
    onPendingChange: vi.fn(),
    documentSha256: REVISION,
    ...overrides,
  };
}

function lastSavedMarkdown(): string | undefined {
  return mocks.changeFileSaveSession.mock.calls.at(-1)?.[1] as string | undefined;
}

it("TB-07.1: renders expanded table, persists collapse in memory, dispatches link clicks, and stays zero-diff on read-only views", async () => {
  const source = [
    "---",
    "title: Spec # keep",
    "homepage: https://example.com/docs",
    'wiki: "[[TargetDoc|Alias]]"',
    "rel: ./other.md#heading",
    "---",
    "",
    "# Heading",
    "",
  ].join("\n");
  const onOpenDocumentLink = vi.fn();
  setup(source);

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { onOpenDocumentLink })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));

  await expect.element(screen.getByTestId("linx-frontmatter-table")).toBeVisible();
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  await userEvent.click(screen.getByTestId("linx-frontmatter-open-homepage"));
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/docs");

  await userEvent.click(screen.getByTestId("linx-frontmatter-open-wiki"));
  expect(onOpenDocumentLink).toHaveBeenCalledWith({
    relativePath: "TargetDoc",
    heading: null,
  });

  await userEvent.click(screen.getByTestId("linx-frontmatter-open-rel"));
  expect(onOpenDocumentLink).toHaveBeenCalledWith({
    relativePath: "./other.md",
    heading: "heading",
  });

  await userEvent.click(screen.getByTestId("linx-frontmatter-mode-yaml"));
  await expect.element(screen.getByTestId("linx-frontmatter-yaml-editor")).toBeVisible();
  await userEvent.click(screen.getByTestId("linx-frontmatter-mode-table"));

  await userEvent.click(screen.getByTestId("linx-frontmatter-collapse-toggle"));
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-testid="linx-frontmatter-table"]')).toBeNull(),
  );
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  // Remounting the same docKey remembers collapsed state without writing to disk.
  await screen.unmount();
  await using remounted = await render(<LinxMarkdownSurface {...makeProps(source)} />);
  await expect.element(remounted.getByTestId("linx-frontmatter-collapse-toggle")).toBeVisible();
  expect(remounted.container.querySelector('[data-testid="linx-frontmatter-table"]')).toBeNull();
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
});

it("TB-07.2: keeps CRLF zero-diff on YAML textarea focus/blur and preserves CRLF on real edits", async () => {
  const source = ["---", "title: crlf", "---", "", "Body line.", ""].join("\r\n");
  setup(source, "notes/crlf.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/crlf.md" })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));

  await userEvent.click(screen.getByTestId("linx-frontmatter-mode-yaml"));
  const yamlArea = screen
    .getByTestId("linx-frontmatter-yaml-editor")
    .element() as HTMLTextAreaElement;
  await userEvent.click(yamlArea);
  await act(() => {
    yamlArea.blur();
  });
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  await userEvent.click(yamlArea);
  await act(() => {
    yamlArea.setSelectionRange(yamlArea.value.length, yamlArea.value.length);
  });
  await cdp().send("Input.insertText", { text: "owner: amelia" });
  await act(() => {
    yamlArea.blur();
  });

  await vi.waitFor(() => expect(mocks.changeFileSaveSession).toHaveBeenCalled());
  const saved = lastSavedMarkdown();
  expect(saved).toBe(
    ["---", "title: crlf", "owner: amelia", "---", "", "Body line.", ""].join("\r\n"),
  );
  expect(saved?.replaceAll("\r\n", "")).not.toContain("\n");
});

it("TB-07.3: flushes pending scalar drafts synchronously before Cmd/Ctrl+Shift+M and external source switch", async () => {
  const source = markdownSample("yaml-frontmatter").markdown;
  setup(source, "notes/flush.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/flush.md" })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));

  const ownerInput = screen.getByLabelText("owner").element() as HTMLInputElement;
  await userEvent.click(ownerInput);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "-dev" });

  // Immediately toggle to source via Ctrl+Shift+M before the 300ms debounce timer fires. A
  // synthetic event from inside the frontmatter NodeView never reaches the surface's root
  // listener, so this presses the shortcut from the focused field like a user would.
  await userEvent.keyboard("{Control>}{Shift>}m{/Shift}{/Control}");

  await expect.element(screen.getByTestId("linx-markdown-source")).toBeVisible();
  const sourceArea = screen.getByTestId("linx-markdown-source").element() as HTMLTextAreaElement;
  expect(sourceArea.value).toContain("owner: linx-dev");
  expect(lastSavedMarkdown()).toContain("owner: linx-dev");

  // Switch back to WYSIWYG and verify external renderMarkdown={false} also flushes synchronously.
  await userEvent.click(screen.getByTestId("linx-markdown-source-escape"));
  await expect.element(screen.getByLabelText("owner")).toBeVisible();
  const ownerAgain = screen.getByLabelText("owner").element() as HTMLInputElement;
  await userEvent.click(ownerAgain);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "-ext" });

  await screen.rerender(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/flush.md", renderMarkdown: false })}
    />,
  );
  const rawAfterPropSwitch = screen
    .getByTestId("linx-markdown-source")
    .element() as HTMLTextAreaElement;
  expect(rawAfterPropSwitch.value).toContain("owner: linx-dev-ext");
});

it("TB-07.4: blocks commits and tag splitting during Chinese IME composition", async () => {
  const source = markdownSample("yaml-frontmatter").markdown;
  setup(source, "notes/ime.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/ime.md" })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));

  const ownerInput = screen.getByLabelText("owner").element() as HTMLInputElement;
  await userEvent.click(ownerInput);
  await userEvent.keyboard("{End}");

  const session = cdp();
  await session.send("Input.imeSetComposition", {
    text: "zh",
    selectionStart: 2,
    selectionEnd: 2,
  });
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  await session.send("Input.insertText", { text: "中文" });
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("owner: linx中文"));

  mocks.changeFileSaveSession.mockClear();
  const tagInput = screen.getByLabelText("tags").element() as HTMLInputElement;
  await userEvent.click(tagInput);
  await act(() => {
    tagInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    tagInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    tagInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }),
    );
  });
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
  await expect.element(screen.getByTestId("linx-frontmatter-tag-tags-docs")).toBeVisible();
  await expect.element(screen.getByTestId("linx-frontmatter-tag-tags-canvas")).toBeVisible();

  await act(() => {
    tagInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  await cdp().send("Input.insertText", { text: "新标签" });
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("tags: [docs, canvas, 新标签]"));
});

it("TB-07.5: stopEvent prevents Backspace deletion of the block, Mod+Z undoes tag edits, and syntax repair unlocks Table without auto-leaving YAML", async () => {
  const source = markdownSample("yaml-frontmatter").markdown;
  setup(source, "notes/undo-lock.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/undo-lock.md" })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  const editor = await vi.waitFor(() => {
    expect(ready?.view.dom.isConnected).toBe(true);
    return ready as Editor;
  });

  const yamlBtn = screen.getByTestId("linx-frontmatter-mode-yaml").element() as HTMLButtonElement;
  await act(() => {
    yamlBtn.focus();
  });
  await userEvent.keyboard("{Backspace}");
  expect(editor.getJSON().content?.some((node) => node.type === "frontmatter")).toBe(true);
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  // Remove one tag then undo via Mod+Z on the non-input wrapper button.
  await userEvent.click(screen.getByRole("button", { name: "Remove docs" }));
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("tags: [canvas]"));

  const tableBtn = screen.getByTestId("linx-frontmatter-mode-table").element() as HTMLButtonElement;
  await act(() => {
    tableBtn.focus();
    tableBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "z",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("tags: [docs, canvas]"));
  await expect.element(screen.getByTestId("linx-frontmatter-tag-tags-docs")).toBeVisible();

  // Switch to YAML, break syntax, then repair syntax: Table unlocks while view remains YAML.
  await userEvent.click(yamlBtn);
  const yamlArea = screen
    .getByTestId("linx-frontmatter-yaml-editor")
    .element() as HTMLTextAreaElement;
  await userEvent.click(yamlArea);
  await act(() => {
    yamlArea.select();
  });
  await cdp().send("Input.insertText", { text: "broken: [" });
  await act(() => {
    yamlArea.blur();
  });

  await expect.element(screen.getByTestId("linx-frontmatter-yaml-warning")).toBeVisible();
  await expect.element(screen.getByTestId("linx-frontmatter-mode-table")).toBeDisabled();

  await userEvent.click(yamlArea);
  await act(() => {
    yamlArea.select();
  });
  await cdp().send("Input.insertText", { text: "owner: fixed" });
  await act(() => {
    yamlArea.blur();
  });

  await expect.element(screen.getByTestId("linx-frontmatter-mode-table")).not.toBeDisabled();
  expect(
    screen.container
      .querySelector('[data-linx-raw-block="frontmatter"]')
      ?.getAttribute("data-linx-frontmatter-mode"),
  ).toBe("yaml");
});

it("TB-07.6: disables controls when read-only or connection drops, and inserts frontmatter idempotently", async () => {
  const fmSource = markdownSample("yaml-frontmatter").markdown;
  setup(fmSource, "notes/readonly.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(fmSource, { relativePath: "notes/readonly.md", canWriteFiles: true })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));
  await expect.element(screen.getByTestId("linx-frontmatter-add-trigger")).toBeVisible();

  // Simulated WebSocket drop (connectionReadOnly) disables inputs and hides mutation actions.
  await screen.rerender(
    <LinxMarkdownSurface
      {...makeProps(fmSource, { relativePath: "notes/readonly.md", canWriteFiles: false })}
    />,
  );
  await expect.element(screen.getByLabelText("owner")).toBeDisabled();
  expect(screen.container.querySelector('[data-testid="linx-frontmatter-add-trigger"]')).toBeNull();
  expect(
    screen.container.querySelector('[data-testid="linx-frontmatter-delete-owner"]'),
  ).toBeNull();

  // Writable doc without frontmatter inserts CRLF frontmatter idempotently at pos 0.
  const noFm = ["# Heading", "", "Body paragraph.", ""].join("\r\n");
  setup(noFm, "notes/insert2.md");
  let ready2: Editor | null = null;
  await using screen2 = await render(
    <LinxMarkdownSurface
      {...makeProps(noFm, { relativePath: "notes/insert2.md", canWriteFiles: true })}
      onEditorReady={(ed) => {
        ready2 = ed;
      }}
    />,
  );
  const editor2 = await vi.waitFor(() => {
    expect(ready2?.view.dom.isConnected).toBe(true);
    return ready2 as Editor;
  });

  let inserted = false;
  let secondInsert = true;
  await act(async () => {
    inserted = editor2.commands.insertFrontmatter("\r\n");
    secondInsert = editor2.commands.insertFrontmatter("\r\n");
  });
  expect(inserted).toBe(true);
  expect(secondInsert).toBe(false);
  await vi.waitFor(() => expect(lastSavedMarkdown()).toBe(`---\r\n---\r\n\r\n${noFm}`));
  await expect.element(screen2.getByTestId("linx-frontmatter-collapse-toggle")).toBeVisible();

  // Existing frontmatter anywhere in the document blocks a duplicate insertion.
  const noFmTrailing = ["---\ntitle: tail\n---", "", "Paragraph."].join("\n");
  setup(noFmTrailing, "notes/insert-non0.md");
  let ready3: Editor | null = null;
  await using screen3 = await render(
    <LinxMarkdownSurface
      {...makeProps("Paragraph.\n", { relativePath: "notes/insert-non0.md", canWriteFiles: true })}
      onEditorReady={(ed) => {
        ready3 = ed;
      }}
    />,
  );
  const editor3 = await vi.waitFor(() => {
    expect(ready3?.view.dom.isConnected).toBe(true);
    return ready3 as Editor;
  });
  await expect.element(screen3.getByText("Paragraph.")).toBeVisible();
  let insertBlocked = true;
  await act(async () => {
    editor3.commands.insertContentAt(editor3.state.doc.content.size, {
      type: "frontmatter",
      attrs: { raw: "---\ntitle: tail\n---" },
    });
    insertBlocked = editor3.commands.insertFrontmatter("\n");
  });
  expect(insertBlocked).toBe(false);
});

it("TB-07.7: verifies idle autosave, Add/Delete controls, complex protection, unmount flush, single-step tag undo, YAML Enter flush, and accessibility tokens", async () => {
  const source = [
    "---",
    "owner: linx",
    "count: 3",
    "constructor: https://example.com/ctor",
    "tags: [docs, canvas]",
    "nested:",
    "  a: 1",
    "---",
    "",
    "# Doc",
    "",
  ].join("\n");
  setup(source, "notes/tb07-extended.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/tb07-extended.md" })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));

  // Complex row hides delete action; link uses warning-foreground; tag input exposes inset focus ring + key aria-label.
  expect(
    screen.container.querySelector('[data-testid="linx-frontmatter-delete-nested"]'),
  ).toBeNull();
  const ctorInput = screen.getByLabelText("constructor").element() as HTMLInputElement;
  expect(ctorInput.className).toContain("text-warning-foreground");
  await userEvent.click(screen.getByTestId("linx-frontmatter-open-constructor"));
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com/ctor");

  const tagsInput = screen.getByLabelText("tags").element() as HTMLInputElement;
  expect(tagsInput.className).toContain(
    "focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
  );

  // 1. Add typed property via UI form, verify YAML output, then delete it.
  await userEvent.click(screen.getByTestId("linx-frontmatter-add-trigger"));
  await userEvent.click(screen.getByLabelText("Property name"));
  await cdp().send("Input.insertText", { text: "score" });
  const typeSelect = screen.getByLabelText("Property type").element() as HTMLSelectElement;
  await userEvent.selectOptions(typeSelect, "number");
  await userEvent.click(screen.getByLabelText("Property value"));
  await cdp().send("Input.insertText", { text: "9" });
  await userEvent.click(screen.getByTestId("linx-frontmatter-add-confirm"));
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("score: 9\n"));

  await userEvent.click(screen.getByTestId("linx-frontmatter-delete-score"));
  await vi.waitFor(() => expect(lastSavedMarkdown()).not.toContain("score: 9"));
  expect(lastSavedMarkdown()).toContain("nested:\n  a: 1\n");

  // 2. Two rapid tag additions undo one at a time directly from empty tag input via Mod+Z.
  await userEvent.click(tagsInput);
  await cdp().send("Input.insertText", { text: "alpha" });
  await userEvent.keyboard("{Enter}");
  await cdp().send("Input.insertText", { text: "beta" });
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(lastSavedMarkdown()).toContain("tags: [docs, canvas, alpha, beta]"),
  );

  await act(() => {
    tagsInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("tags: [docs, canvas, alpha]"));
  await act(() => {
    tagsInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("tags: [docs, canvas]"));

  // 3. Focused 300ms idle autosave commits without blur/Enter/mode switch.
  mocks.changeFileSaveSession.mockClear();
  const ownerInput = screen.getByLabelText("owner").element() as HTMLInputElement;
  await userEvent.click(ownerInput);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "-idle" });
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(lastSavedMarkdown()).toContain("owner: linx-idle\n"), {
    timeout: 1500,
  });

  // 4. YAML textarea Mod+Enter flushes immediately before debounce.
  await userEvent.click(screen.getByTestId("linx-frontmatter-mode-yaml"));
  const yamlArea = screen
    .getByTestId("linx-frontmatter-yaml-editor")
    .element() as HTMLTextAreaElement;
  await userEvent.click(yamlArea);
  await act(() => {
    yamlArea.setSelectionRange(yamlArea.value.length, yamlArea.value.length);
  });
  mocks.changeFileSaveSession.mockClear();
  await cdp().send("Input.insertText", { text: "added_yaml: true\n" });
  await act(() => {
    yamlArea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(lastSavedMarkdown()).toContain("added_yaml: true\n");

  // 5. Switching back to Table and unmounting within <300ms while input stays focused still flushes.
  await userEvent.click(screen.getByTestId("linx-frontmatter-mode-table"));
  mocks.changeFileSaveSession.mockClear();
  const ownerBeforeClose = screen.getByLabelText("owner").element() as HTMLInputElement;
  await userEvent.click(ownerBeforeClose);
  await userEvent.keyboard("{End}");
  await cdp().send("Input.insertText", { text: "-closing" });
  await screen.unmount();
  expect(lastSavedMarkdown()).toContain("owner: linx-idle-closing\n");
});

it("TB-07.8: preserves empty number type across debounce pause and flushes retained draft on reconnect", async () => {
  const source = ["---", "owner: linx", "count: 3", "---", "", "# Doc", ""].join("\n");
  setup(source, "notes/tb07-timers.md");

  let ready: Editor | null = null;
  await using screen = await render(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/tb07-timers.md" })}
      onEditorReady={(ed) => {
        ready = ed;
      }}
    />,
  );
  await vi.waitFor(() => expect(ready?.view.dom.isConnected).toBe(true));

  const countInput = screen.getByLabelText("count").element() as HTMLInputElement;
  await userEvent.click(countInput);
  await act(() => {
    countInput.select();
  });
  await userEvent.keyboard("{Backspace}");

  using _timers = fakeTimers();
  mocks.changeFileSaveSession.mockClear();
  await act(() => vi.advanceTimersByTime(350));
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  const setInputValue = (input: HTMLInputElement, nextValue: string) => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    valueSetter?.call(input, nextValue);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  await act(() => {
    setInputValue(countInput, "12");
    vi.advanceTimersByTime(350);
  });
  expect(lastSavedMarkdown()).toContain("count: 12\n");

  // Type a draft, disconnect before debounce fires, ignore read-only Undo, then reconnect.
  mocks.changeFileSaveSession.mockClear();
  const ownerInput = screen.getByLabelText("owner").element() as HTMLInputElement;
  await act(() => {
    ownerInput.focus();
    setInputValue(ownerInput, "linx-draft");
  });
  await screen.rerender(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/tb07-timers.md", canWriteFiles: false })}
    />,
  );
  const tableBtn = screen.getByTestId("linx-frontmatter-mode-table").element() as HTMLButtonElement;
  await act(() => {
    tableBtn.focus();
    tableBtn.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }),
    );
    vi.advanceTimersByTime(350);
  });
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  await screen.rerender(
    <LinxMarkdownSurface
      {...makeProps(source, { relativePath: "notes/tb07-timers.md", canWriteFiles: true })}
    />,
  );
  await act(() => vi.advanceTimersByTime(350));
  expect(lastSavedMarkdown()).toContain("owner: linx-draft\n");
});
