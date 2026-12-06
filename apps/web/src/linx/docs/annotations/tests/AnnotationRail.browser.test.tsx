import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../../test/render";
import type { AnnotationResolution } from "../AnnotationAnchorResolver.ts";
import type { AnnotationRecord } from "../annotationSchema.ts";
import { AnnotationDrawer, type AnnotationDrawerProps } from "../AnnotationDrawer";
import {
  type AnnotationRailItem,
  type AnnotationRailSelection,
  type AnnotationRailStatus,
} from "../AnnotationRail";

const CREATED_AT = "2026-12-01T00:00:00.000Z";
const DOCUMENT_PATH = "notes/today.md";
const DOCUMENT_TEXT = [
  "# Guide",
  "",
  "Alpha target text beta.",
  "",
  "wrap target text end",
  "wrap target text end",
].join("\n");

function annotation(id: string, overrides: Partial<AnnotationRecord> = {}): AnnotationRecord {
  return {
    id,
    body: `Body for ${id}`,
    headingPath: [],
    approxCharOffset: 0,
    exact: "Alpha target text beta.",
    prefix: "",
    suffix: "",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

function anchoredItem(
  id: string,
  quote = "Alpha target text beta.",
  overrides: Partial<AnnotationRecord> = {},
): AnnotationRailItem {
  const startOffset = DOCUMENT_TEXT.indexOf(quote);
  return {
    annotation: annotation(id, { exact: quote, approxCharOffset: startOffset, ...overrides }),
    resolution: {
      state: "anchored",
      annotationId: id,
      startOffset,
      endOffset: startOffset + quote.length,
      strategy: "unique-exact",
      score: 0,
    },
  };
}

function ambiguousItem(id: string): AnnotationRailItem {
  const first = DOCUMENT_TEXT.indexOf("target");
  const second = DOCUMENT_TEXT.indexOf("target", first + 1);
  return {
    annotation: annotation(id, { exact: "target" }),
    resolution: {
      state: "ambiguous",
      annotationId: id,
      candidates: [
        {
          startOffset: first,
          endOffset: first + "target".length,
          score: 5,
          headingPath: [],
        },
        {
          startOffset: second,
          endOffset: second + "target".length,
          score: 5,
          headingPath: [],
        },
      ],
    },
  };
}

function orphanedItem(id: string): AnnotationRailItem {
  return {
    annotation: annotation(id, { exact: "removed sentence" }),
    resolution: { state: "orphaned", annotationId: id },
  };
}

const SELECTION: AnnotationRailSelection = {
  startOffset: DOCUMENT_TEXT.indexOf("Alpha"),
  endOffset: DOCUMENT_TEXT.indexOf("Alpha") + "Alpha target text".length,
  quote: "Alpha target text",
};

const READY: AnnotationRailStatus = { kind: "ready" };

/** The drawer's required verbs, spread first so each test overrides only what it asserts. */
const DRAWER_DEFAULTS: Omit<
  AnnotationDrawerProps,
  "documentPath" | "documentText" | "items" | "selectedId" | "status"
> = {
  selection: null,
  writable: true,
  composerFocusToken: 0,
  onCreate: () => ({ ok: true as const }),
  onUpdate: () => undefined,
  onDelete: () => undefined,
  onReanchor: () => undefined,
  onDeliverReviewComment: () => undefined,
  onResolveConflict: () => undefined,
  onSelect: () => undefined,
  onClose: () => undefined,
  onDiscardSelection: () => undefined,
  canPin: true,
  pinned: true,
  onTogglePin: () => undefined,
};

it("lists anchored annotations and reports selection and deletion", async () => {
  const onSelect = vi.fn();
  const onDelete = vi.fn();

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[anchoredItem("a1", "Alpha target text beta.", { body: "Check this passage" })]}
      status={READY}
      onSelect={onSelect}
      onDelete={onDelete}
    />,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: /Check this passage/ }));
  expect(onSelect).toHaveBeenCalledWith("a1");

  await userEvent.click(screen.getByRole("button", { name: "Delete annotation" }));
  expect(onDelete).toHaveBeenCalledWith("a1");
});

it("creates an annotation from the current editor selection", async () => {
  const onCreate = vi.fn();

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[]}
      selection={SELECTION}
      status={READY}
      onCreate={onCreate}
    />,
    { router: false },
  );

  expect(screen.container.textContent).toContain("Alpha target text");
  const textarea = screen.getByPlaceholder("Write a note about the selected text...");
  expect(screen.getByRole("button", { name: "Add annotation" }).element()).toBeDisabled();

  await userEvent.type(textarea, "Looks wrong");
  await userEvent.click(screen.getByRole("button", { name: "Add annotation" }));

  expect(onCreate).toHaveBeenCalledWith({ body: "Looks wrong", selection: SELECTION });
});

it("disables every annotation write while the baseline is loading", async () => {
  const onCreate = vi.fn();
  const onDelete = vi.fn();
  const onReanchor = vi.fn();

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[anchoredItem("a1"), orphanedItem("a2")]}
      selection={SELECTION}
      status={{ kind: "loading" }}
      onCreate={onCreate}
      onDelete={onDelete}
      onReanchor={onReanchor}
    />,
    { router: false },
  );

  const textarea = screen.getByPlaceholder("Write a note about the selected text...");
  await userEvent.type(textarea, "Too early");
  expect(screen.getByRole("button", { name: "Add annotation" }).element()).toBeDisabled();
  for (const button of screen.getByRole("button", { name: "Delete annotation" }).elements()) {
    expect(button).toBeDisabled();
  }
  expect(screen.getByRole("button", { name: "Re-anchor to selection" }).element()).toBeDisabled();

  expect(onCreate).not.toHaveBeenCalled();
  expect(onDelete).not.toHaveBeenCalled();
  expect(onReanchor).not.toHaveBeenCalled();
});

it("shows ambiguous candidates and re-anchors only on an explicit choice", async () => {
  const onReanchor = vi.fn();
  const item = ambiguousItem("a2");
  const resolution = item.resolution as Extract<AnnotationResolution, { state: "ambiguous" }>;

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[item]}
      status={READY}
      onReanchor={onReanchor}
    />,
    { router: false },
  );

  expect(onReanchor).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Use match 2" }));
  const candidate = resolution.candidates[1]!;
  expect(onReanchor).toHaveBeenCalledWith("a2", {
    startOffset: candidate.startOffset,
    endOffset: candidate.endOffset,
    quote: DOCUMENT_TEXT.slice(candidate.startOffset, candidate.endOffset),
  });
});

it("re-anchors an orphan to the current selection", async () => {
  const onReanchor = vi.fn();

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[orphanedItem("a3")]}
      selection={SELECTION}
      status={READY}
      onReanchor={onReanchor}
    />,
    { router: false },
  );

  await userEvent.click(screen.getByRole("button", { name: "Re-anchor to selection" }));
  expect(onReanchor).toHaveBeenCalledWith("a3", SELECTION);
});

it("delivers an anchored annotation as a review comment record", async () => {
  const onDeliverReviewComment = vi.fn();

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[anchoredItem("a4", "Alpha target text beta.", { body: "Check this passage" })]}
      status={READY}
      onDeliverReviewComment={onDeliverReviewComment}
    />,
    { router: false },
  );

  await userEvent.hover(screen.getByText("Check this passage"));
  await userEvent.click(screen.getByRole("button", { name: "Send to composer" }));

  expect(onDeliverReviewComment).toHaveBeenCalledWith({
    id: "a4",
    sectionId: `file:${DOCUMENT_PATH}`,
    sectionTitle: "File comment",
    filePath: DOCUMENT_PATH,
    startIndex: 2,
    endIndex: 2,
    rangeLabel: "L3",
    text: "Check this passage",
    diff: "Alpha target text beta.",
    fenceLanguage: "md",
  });
});

it("offers the three sidecar conflict resolutions", async () => {
  const onResolveConflict = vi.fn();

  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[]}
      status={{
        kind: "conflict",
        conflict: { expectedSha256: "sha-old", actualSha256: "sha-disk" },
      }}
      onResolveConflict={onResolveConflict}
    />,
    { router: false },
  );

  expect(screen.container.textContent).toContain("Annotations changed on disk");

  await userEvent.click(screen.getByRole("button", { name: "Reload from disk" }));
  await userEvent.click(screen.getByRole("button", { name: "Keep local" }));
  await userEvent.click(screen.getByRole("button", { name: "Save copy" }));

  expect(onResolveConflict.mock.calls).toEqual([["reload_disk"], ["keep_local"], ["save_copy"]]);
});

it("reports an unreadable sidecar", async () => {
  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[]}
      status={{ kind: "invalid", message: "The sidecar is unreadable." }}
    />,
    { router: false },
  );

  expect(screen.container.textContent).toContain("Annotations could not be loaded");
  expect(screen.container.textContent).toContain("The sidecar is unreadable.");
});

it("renders the sidecar's stored notes without an ignore banner", async () => {
  await using screen = await render(
    <AnnotationDrawer
      {...DRAWER_DEFAULTS}
      selectedId={null}
      documentPath={DOCUMENT_PATH}
      documentText={DOCUMENT_TEXT}
      items={[anchoredItem("a9", "Alpha target text beta.", { body: "Still listed" })]}
      status={READY}
    />,
    { router: false },
  );

  expect(screen.container.textContent).toContain("Still listed");
});

it("keeps the empty state centered and stationary when a selection composer opens at the top", async () => {
  await using screen = await render(
    <div style={{ width: 304, height: 600 }}>
      <AnnotationDrawer
        {...DRAWER_DEFAULTS}
        selectedId={null}
        documentPath={DOCUMENT_PATH}
        documentText={DOCUMENT_TEXT}
        items={[]}
        selection={null}
        status={READY}
      />
    </div>,
    { router: false },
  );

  const emptyText = screen.getByText("No annotations yet.").element() as HTMLElement;
  const emptyBox = emptyText.parentElement as HTMLElement;
  const bodyRect = (emptyBox.parentElement as HTMLElement).getBoundingClientRect();
  const before = emptyText.getBoundingClientRect();
  expect(
    Math.abs(before.left + before.width / 2 - (bodyRect.left + bodyRect.width / 2)),
  ).toBeLessThanOrEqual(2);
  // Centered within the drawer body (allowing for the subtitle line directly beneath it).
  expect(
    Math.abs(before.top + before.height / 2 - (bodyRect.top + bodyRect.height / 2)),
  ).toBeLessThan(30);

  await screen.rerender(
    <div style={{ width: 304, height: 600 }}>
      <AnnotationDrawer
        {...DRAWER_DEFAULTS}
        selectedId={null}
        documentPath={DOCUMENT_PATH}
        documentText={DOCUMENT_TEXT}
        items={[]}
        selection={SELECTION}
        status={READY}
      />
    </div>,
  );

  const after = screen.getByText("No annotations yet.").element().getBoundingClientRect();
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.left - before.left)).toBeLessThanOrEqual(1);
});
