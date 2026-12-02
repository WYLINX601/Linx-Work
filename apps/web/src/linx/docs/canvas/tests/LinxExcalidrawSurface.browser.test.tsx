import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { ExcalidrawImperativeAPI, NormalizedZoomValue } from "@excalidraw/excalidraw/types";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import type { ReactElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";

import { act, render } from "../../../../../test/render";
import { LinxExcalidrawSurface } from "../LinxExcalidrawSurface";
import { serializeExcalidrawScene } from "../excalidrawAdapter";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF: ScopedThreadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-canvas"));
const REVISION = "b".repeat(64);

const mocks = vi.hoisted(() => ({
  changeFileSaveSession: vi.fn(),
  useFileSaveSession: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  serializeOverride: null as null | ((scene: unknown, options?: unknown) => string),
  exportPng: null as null | (() => Promise<Blob>),
  getConfirmedFileRevision: vi.fn(
    (): { readonly contents: string; readonly sha256: string | null } | null => null,
  ),
  uploadPendingAttachment: vi.fn(),
  releaseAttachmentUpload: vi.fn(),
  getServerConfirmedProjectFileQueryData: vi.fn((): Record<string, unknown> | undefined => ({
    sha256: "b".repeat(64),
  })),
  externalOpen: { canOpen: false, open: vi.fn() },
  uploadsByImageId: {} as Record<string, unknown>,
  syncExternalCleanRevision: vi.fn(),
  setBlockedFileDraft: vi.fn(),
}));

vi.mock("~/components/files/fileSaveSessions", () => ({
  useFileSaveSession: mocks.useFileSaveSession,
  changeFileSaveSession: mocks.changeFileSaveSession,
  getConfirmedFileRevision: () => mocks.getConfirmedFileRevision(),
  syncExternalCleanRevision: mocks.syncExternalCleanRevision,
  setBlockedFileDraft: mocks.setBlockedFileDraft,
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  getServerConfirmedProjectFileQueryData: mocks.getServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: mocks.setProjectFileQueryData,
}));

vi.mock("../excalidrawAdapter", async (original) => {
  const actual = await original<typeof import("../excalidrawAdapter")>();
  return {
    ...actual,
    serializeExcalidrawScene: (
      scene: Parameters<typeof actual.serializeExcalidrawScene>[0],
      options?: Parameters<typeof actual.serializeExcalidrawScene>[1],
    ) =>
      mocks.serializeOverride?.(scene, options) ?? actual.serializeExcalidrawScene(scene, options),
    exportExcalidrawPngBlob: (...args: Parameters<typeof actual.exportExcalidrawPngBlob>) =>
      mocks.exportPng === null ? actual.exportExcalidrawPngBlob(...args) : mocks.exportPng(),
  };
});

vi.mock("~/lib/attachmentUploadQueue", async () => {
  const Effect = await import("effect/Effect");
  return {
    uploadPendingAttachment: (input: unknown) => {
      mocks.uploadPendingAttachment(input);
      return Effect.succeed({ status: "uploaded", attachmentId: "attachment-snapshot" });
    },
    useAttachmentUploadStore: {
      setState: (
        updater: (state: { uploadsByImageId: Record<string, unknown> }) => {
          uploadsByImageId: Record<string, unknown>;
        },
      ) => {
        mocks.uploadsByImageId = updater({
          uploadsByImageId: mocks.uploadsByImageId,
        }).uploadsByImageId;
      },
      getState: () => ({ uploadsByImageId: mocks.uploadsByImageId }),
    },
    releaseAttachmentUpload: mocks.releaseAttachmentUpload,
  };
});

vi.mock("../canvasExternalOpen", () => ({
  useCanvasExternalOpen: () => mocks.externalOpen,
}));

const initialContents = serializeExcalidrawScene({
  elements: [],
  files: {},
  appState: { viewBackgroundColor: "#ffffff", gridSize: null },
});

const rectangle = (): ExcalidrawElement =>
  ({
    id: "rect-1",
    type: "rectangle",
    x: 40,
    y: 30,
    width: 120,
    height: 80,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "hachure",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: 1,
    index: null,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
  }) as unknown as ExcalidrawElement;

/** Excalifont is family 5; the canvas loads that font only when a text element uses it. */
const textElement = (text = "Offline canvas"): ExcalidrawElement =>
  ({
    ...rectangle(),
    id: "text-1",
    type: "text",
    x: 60,
    y: 60,
    width: 220,
    height: 25,
    seed: 2,
    versionNonce: 2,
    fontSize: 20,
    fontFamily: 5,
    text,
    textAlign: "left",
    verticalAlign: "top",
    containerId: null,
    originalText: text,
    lineHeight: 1.25,
    autoResize: true,
  }) as unknown as ExcalidrawElement;

function setup() {
  mocks.changeFileSaveSession.mockClear();
  mocks.useFileSaveSession.mockClear();
  mocks.setProjectFileQueryData.mockClear();
  mocks.serializeOverride = null;
  mocks.exportPng = null;
  mocks.getConfirmedFileRevision.mockReset();
  mocks.getConfirmedFileRevision.mockReturnValue(null);
  mocks.uploadPendingAttachment.mockClear();
  mocks.releaseAttachmentUpload.mockClear();
  mocks.getServerConfirmedProjectFileQueryData.mockReset();
  mocks.externalOpen.canOpen = false;
  mocks.externalOpen.open.mockClear();
  mocks.uploadsByImageId = {};
  mocks.syncExternalCleanRevision.mockClear();
  mocks.setBlockedFileDraft.mockClear();
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
}

function surfaceElement(
  contents: string,
  onApiReady?: (api: ExcalidrawImperativeAPI) => void,
  options: { readonly truncated?: boolean; readonly documentSha256?: string | null } = {},
) {
  return (
    <div style={{ height: 600 }}>
      <LinxExcalidrawSurface
        environmentId={ENVIRONMENT_ID}
        cwd="/workspace"
        relativePath="diagrams/flow.excalidraw"
        threadRef={THREAD_REF}
        contents={contents}
        workspaceMutationId={null}
        canWriteFiles
        onPendingChange={() => undefined}
        {...(options.truncated === true ? { truncated: true } : {})}
        {...(options.documentSha256 === undefined
          ? {}
          : { documentSha256: options.documentSha256 })}
        {...(onApiReady === undefined ? {} : { onApiReady })}
      />
    </div>
  );
}

async function renderSurface(
  contents: string,
  onApiReady?: (api: ExcalidrawImperativeAPI) => void,
  options: { readonly truncated?: boolean; readonly documentSha256?: string | null } = {},
) {
  return render(surfaceElement(contents, onApiReady, options), { router: false });
}

it("keeps the editor bundle unloaded and shows a structured error card for a corrupt file", async () => {
  setup();
  const loadedEditorBundles = () =>
    performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((name) => /excalidraw/i.test(name) && /node_modules|\.vite\/deps/i.test(name));
  expect(loadedEditorBundles()).toEqual([]);

  // The surface is a bare editor host; no route or router is involved.
  await using screen = await renderSurface("{not json");

  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("alert").element().getAttribute("data-linx-canvas-error")).toBe(
    "invalid_json",
  );
  expect(screen.container.querySelector(".excalidraw")).toBeNull();
  expect(screen.container.textContent).not.toContain("Open in external app");
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
  expect(loadedEditorBundles()).toEqual([]);

  await userEvent.click(screen.getByRole("button", { name: "View raw JSON" }));
  expect(screen.container.querySelector("[data-linx-canvas-raw]")?.textContent).toBe("{not json");
});

it("lazily mounts the editor and persists only semantic scene changes", async () => {
  setup();
  const onApiReady = vi.fn();
  let api: ExcalidrawImperativeAPI | null = null;

  // The surface is a bare editor host; no route or router is involved.
  await using screen = await renderSurface(initialContents, (ready) => {
    api = ready;
    onApiReady(ready);
  });

  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  const excalidraw = api as ExcalidrawImperativeAPI | null;
  if (excalidraw === null) throw new Error("expected the Excalidraw API");
  await act(async () => {});

  expect(screen.container.querySelector(".excalidraw")).not.toBeNull();
  expect(mocks.useFileSaveSession).toHaveBeenCalledWith(
    { environmentId: ENVIRONMENT_ID, cwd: "/workspace", relativePath: "diagrams/flow.excalidraw" },
    expect.any(Function),
    { revisionPolicy: "required", debounceMs: 1500 },
  );
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();

  // Persisted appState is a real scene change and must save.
  await act(async () => {
    excalidraw.updateScene({ appState: { viewBackgroundColor: "#1b1b1f" } });
  });
  await vi.waitFor(() => expect(mocks.changeFileSaveSession).toHaveBeenCalledTimes(1), {
    timeout: 5_000,
  });
  const saved = JSON.parse(mocks.changeFileSaveSession.mock.calls[0]?.[1] ?? "{}") as {
    elements: unknown[];
    appState: Record<string, unknown>;
  };
  expect(saved.appState).toEqual({ viewBackgroundColor: "#1b1b1f", gridSize: 20 });
  expect(saved.appState).not.toHaveProperty("scrollX");
  expect(saved.appState).not.toHaveProperty("zoom");
  const saves = mocks.changeFileSaveSession.mock.calls.length;

  // Pan, zoom and selection churn must not save.
  await act(async () => {
    excalidraw.updateScene({ appState: { scrollX: 220, scrollY: -80 } });
  });
  await act(async () => {
    excalidraw.updateScene({ appState: { zoom: { value: 1.5 as NormalizedZoomValue } } });
  });
  await act(async () => {
    excalidraw.updateScene({ appState: { selectedElementIds: { "rect-1": true } } });
  });
  expect(mocks.changeFileSaveSession).toHaveBeenCalledTimes(saves);

  // A new element is scene content and must save.
  await act(async () => {
    excalidraw.updateScene({ elements: [rectangle()] });
  });
  await vi.waitFor(() => expect(mocks.changeFileSaveSession).toHaveBeenCalledTimes(saves + 1), {
    timeout: 5_000,
  });
  // The optimistic cache must carry the same bytes the save session writes; the confirm
  // step compares against it and otherwise leaves the file pending forever.
  expect(mocks.setProjectFileQueryData).toHaveBeenCalledWith(
    ENVIRONMENT_ID,
    "/workspace",
    "diagrams/flow.excalidraw",
    mocks.changeFileSaveSession.mock.calls.at(-1)?.[1],
  );

  // An unsaved scene must not produce a snapshot that pins the previous revision.
  const pendingListener = mocks.useFileSaveSession.mock.calls[0]?.[1] as (
    path: string,
    pending: boolean,
  ) => void;
  const snapshotButton = () =>
    screen.getByRole("button", { name: "Send PNG snapshot to composer" }).element();
  await act(async () => pendingListener("diagrams/flow.excalidraw", true));
  expect(snapshotButton().hasAttribute("disabled")).toBe(true);
  await act(async () => pendingListener("diagrams/flow.excalidraw", false));
  expect(snapshotButton().hasAttribute("disabled")).toBe(false);
});

it("refuses to write a scene larger than the 10 MiB read ceiling", async () => {
  setup();
  mocks.serializeOverride = () => "x".repeat(10 * 1024 * 1024 + 1);
  let api: ExcalidrawImperativeAPI | null = null;

  // The surface is a bare editor host; no route or router is involved.
  await using screen = await renderSurface(initialContents, (ready) => {
    api = ready;
  });

  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  const excalidraw = api as ExcalidrawImperativeAPI | null;
  if (excalidraw === null) throw new Error("expected the Excalidraw API");
  await act(async () => {
    excalidraw.updateScene({ appState: { viewBackgroundColor: "#101010" } });
  });

  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-linx-canvas-write-error]")).not.toBeNull(),
  );
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
  expect(mocks.setProjectFileQueryData).not.toHaveBeenCalled();
  // Changes larger than the save ceiling may not be pinned to a revision as a snapshot.
  const snapshotButton = screen
    .getByRole("button", { name: "Send PNG snapshot to composer" })
    .element();
  expect(snapshotButton.hasAttribute("disabled")).toBe(true);
  expect(mocks.uploadPendingAttachment).not.toHaveBeenCalled();
});

it("pairs an adopted disk revision with the digest read from the same bytes", async () => {
  setup();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({ sha256: "a".repeat(64) });
  const onApiReady = vi.fn();
  await using screen = await renderSurface(initialContents, onApiReady);
  await vi.waitFor(() => expect(onApiReady).toHaveBeenCalled(), { timeout: 5_000 });

  const adoptedContents = serializeExcalidrawScene({
    elements: [rectangle()],
    files: {},
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
  });
  // The regular cache already reports a newer revision C while the host adopts B:
  // the digest handed over with these bytes must win for the session baseline.
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({ sha256: "c".repeat(64) });
  await screen.rerender(
    surfaceElement(adoptedContents, undefined, { documentSha256: "b".repeat(64) }),
  );

  const target = {
    environmentId: ENVIRONMENT_ID,
    cwd: "/workspace",
    relativePath: "diagrams/flow.excalidraw",
  };
  await vi.waitFor(() =>
    expect(mocks.syncExternalCleanRevision).toHaveBeenCalledWith(target, {
      contents: adoptedContents,
      sha256: "b".repeat(64),
    }),
  );
  expect(mocks.syncExternalCleanRevision).not.toHaveBeenCalledWith(expect.anything(), {
    contents: adoptedContents,
    sha256: "c".repeat(64),
  });
});

it("keeps a mounted editor and its oversized draft when the disk bytes become corrupt", async () => {
  setup();
  mocks.serializeOverride = () => "x".repeat(10 * 1024 * 1024 + 1);
  let api: ExcalidrawImperativeAPI | null = null;

  await using screen = await renderSurface(initialContents, (ready) => {
    api = ready;
  });
  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  const excalidraw = api as ExcalidrawImperativeAPI | null;
  if (excalidraw === null) throw new Error("expected the Excalidraw API");
  await act(async () => {
    excalidraw.updateScene({ elements: [rectangle()] });
  });
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-linx-canvas-write-error]")).not.toBeNull(),
  );

  await screen.rerender(surfaceElement("{not json"));
  await act(async () => {});
  expect(screen.container.querySelector(".excalidraw")).not.toBeNull();
  expect(screen.container.querySelector("[role='alert']")).toBeNull();

  await screen.rerender(surfaceElement("{not json", undefined, { truncated: true }));
  await act(async () => {});
  expect(screen.container.querySelector(".excalidraw")).not.toBeNull();
  expect(screen.container.querySelector("[data-linx-canvas-error]")).toBeNull();
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
});

it("keeps the editor closed when the read was truncated at the byte ceiling", async () => {
  setup();

  // The surface is a bare editor host; no route or router is involved.
  await using screen = await renderSurface(initialContents, undefined, { truncated: true });

  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("alert").element().getAttribute("data-linx-canvas-error")).toBe(
    "truncated",
  );
  expect(screen.container.querySelector(".excalidraw")).toBeNull();
  expect(mocks.changeFileSaveSession).not.toHaveBeenCalled();
});

it("offers the external app only when the environment supports it", async () => {
  setup();
  mocks.externalOpen.canOpen = true;

  // The surface is a bare editor host; no route or router is involved.
  await using screen = await renderSurface("{not json");

  await userEvent.click(screen.getByRole("button", { name: "Open in external app" }));
  expect(mocks.externalOpen.open).toHaveBeenCalledTimes(1);
});

it("renders fonts and icons with every non-local request blocked", async () => {
  setup();
  const session = cdp();
  const blockedUrls: string[] = [];
  const localFontUrls: string[] = [];
  const localHost = location.host;

  session.on("Fetch.requestPaused", (event) => {
    const url = new URL(event.request.url);
    if (url.host === localHost || url.protocol === "data:" || url.protocol === "blob:") {
      if (url.pathname.includes("/excalidraw-assets/fonts/")) localFontUrls.push(url.pathname);
      void session.send("Fetch.continueRequest", { requestId: event.requestId });
      return;
    }
    blockedUrls.push(event.request.url);
    void session.send("Fetch.failRequest", {
      requestId: event.requestId,
      errorReason: "BlockedByClient",
    });
  });
  await session.send("Fetch.enable", {
    // Font-only: intercepting every request would pause other test files' module loads.
    patterns: [{ urlPattern: "*", requestStage: "Request", resourceType: "Font" }],
  });

  try {
    const contents = serializeExcalidrawScene({
      elements: [textElement("Offline canvas 中文")],
      files: {},
      appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    });

    // The surface is a bare editor host; no route or router is involved.
    await using screen = await renderSurface(contents);

    await vi.waitFor(() => expect(screen.container.querySelector(".excalidraw")).not.toBeNull(), {
      timeout: 5_000,
    });
    await vi.waitFor(
      () => expect(document.fonts.check("20px Excalifont", "Offline canvas 中文")).toBe(true),
      { timeout: 5_000 },
    );
    // CJK text pulls the Xiaolai fallback family; its subsets must also be local.
    await vi.waitFor(() => expect(document.fonts.check("20px Xiaolai", "中")).toBe(true), {
      timeout: 5_000,
    });

    expect(localFontUrls.some((path) => path.includes("/Xiaolai/"))).toBe(true);
    expect(localFontUrls.length).toBeGreaterThan(0);
    expect(screen.container.querySelectorAll(".excalidraw .ToolIcon__icon").length).toBeGreaterThan(
      0,
    );
    expect(blockedUrls).toEqual([]);

    // Resource timing covers every resource type, not just the intercepted fonts.
    const externalResources = performance
      .getEntriesByType("resource")
      .map((entry) => new URL(entry.name))
      .filter(
        (url) => url.host !== localHost && url.protocol !== "data:" && url.protocol !== "blob:",
      );
    expect(externalResources.map((url) => url.href)).toEqual([]);
  } finally {
    await session.send("Fetch.disable");
  }
});

it("attaches an exported PNG snapshot to the composer with its document source", async () => {
  setup();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    exists: true,
    contents: initialContents,
    sha256: REVISION,
  });
  let api: ExcalidrawImperativeAPI | null = null;

  // The surface is a bare editor host; no route or router is involved.
  await using screen = await renderSurface(initialContents, (ready) => {
    api = ready;
  });

  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  const excalidraw = api as ExcalidrawImperativeAPI | null;
  if (excalidraw === null) throw new Error("expected the Excalidraw API");
  await act(async () => {
    excalidraw.updateScene({ elements: [rectangle()] });
  });

  await userEvent.click(screen.getByRole("button", { name: "Send PNG snapshot to composer" }));

  await vi.waitFor(
    () => expect(screen.container.querySelector("[data-linx-snapshot-status]")).not.toBeNull(),
    { timeout: 10_000 },
  );
  expect(
    screen.container
      .querySelector("[data-linx-snapshot-status]")
      ?.getAttribute("data-linx-snapshot-status"),
  ).toBe("sent");

  expect(mocks.uploadPendingAttachment).toHaveBeenCalledTimes(1);
  const upload = mocks.uploadPendingAttachment.mock.calls[0]?.[0] as {
    mimeType: string;
    name: string;
    file: File;
  };
  expect(upload.mimeType).toBe("image/png");
  expect(upload.name).toBe("flow.excalidraw.png");
  expect(upload.file.type).toBe("image/png");
  expect(upload.file.size).toBeGreaterThan(0);

  const draft = useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(THREAD_REF)];
  expect(draft?.images).toHaveLength(1);
  expect(draft?.images[0]?.documentSource).toMatchObject({
    kind: "workspace-document-snapshot",
    relativePath: "diagrams/flow.excalidraw",
    documentRevision: REVISION,
    exportFormat: "excalidraw-png",
  });
  expect(draft?.images[0]?.documentSource?.capturedAt).toEqual(expect.any(String));

  const imageId = draft?.images[0]?.id ?? "";
  expect(mocks.uploadsByImageId[imageId]).toMatchObject({
    status: "ready",
    environmentId: ENVIRONMENT_ID,
    attachmentId: "attachment-snapshot",
  });
});

it("does not deliver a snapshot whose confirmed revision moved during export", async () => {
  setup();
  mocks.getConfirmedFileRevision.mockReturnValue({ contents: "", sha256: REVISION });
  let finishExport!: (png: Blob) => void;
  mocks.exportPng = () =>
    new Promise<Blob>((resolve) => {
      finishExport = resolve;
    });
  let api: ExcalidrawImperativeAPI | null = null;

  await using screen = await renderSurface(initialContents, (ready) => {
    api = ready;
  });

  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  await userEvent.click(screen.getByRole("button", { name: "Send PNG snapshot to composer" }));

  // A save confirms a newer revision while the PNG is still being rendered.
  mocks.getConfirmedFileRevision.mockReturnValue({ contents: "", sha256: "c".repeat(64) });
  await act(async () => finishExport(new Blob(["png"], { type: "image/png" })));

  await vi.waitFor(
    () =>
      expect(
        screen.container
          .querySelector("[data-linx-snapshot-status]")
          ?.getAttribute("data-linx-snapshot-status"),
      ).toBe("unsaved_changes"),
    { timeout: 5_000 },
  );
  expect(mocks.uploadPendingAttachment).not.toHaveBeenCalled();
});

function canvasUi(
  contents: string,
  onApiReady?: (api: ExcalidrawImperativeAPI) => void,
): ReactElement {
  return (
    <div style={{ height: 600 }}>
      <LinxExcalidrawSurface
        environmentId={ENVIRONMENT_ID}
        cwd="/workspace"
        relativePath="diagrams/flow.excalidraw"
        threadRef={THREAD_REF}
        contents={contents}
        workspaceMutationId={null}
        canWriteFiles
        onPendingChange={() => undefined}
        {...(onApiReady === undefined ? {} : { onApiReady })}
      />
    </div>
  );
}

it("remounts the editor when an external revision replaces a referenced image's bytes", async () => {
  setup();
  const image = {
    ...rectangle(),
    id: "image-1",
    type: "image",
    fileId: "file-1",
  } as unknown as ExcalidrawElement;
  const scene = (dataURL: string) =>
    serializeExcalidrawScene({
      elements: [image],
      files: { "file-1": { id: "file-1", mimeType: "image/png", dataURL, created: 1 } },
      appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    });
  const apis: ExcalidrawImperativeAPI[] = [];

  await using screen = await render(
    canvasUi(scene("data:image/png;base64,AAAA"), (ready) => {
      apis.push(ready);
    }),
    { router: false },
  );

  await vi.waitFor(() => expect(apis.length).toBeGreaterThan(0), { timeout: 5_000 });
  await vi.waitFor(() => expect(apis[0]?.getFiles()["file-1"]?.dataURL).toContain("AAAA"), {
    timeout: 5_000,
  });

  await act(async () => {
    await screen.rerender(
      canvasUi(scene("data:image/png;base64,BBBB"), (ready) => {
        apis.push(ready);
      }),
    );
  });

  // `addFiles` would skip the existing id; the new mount must carry the new bytes.
  await vi.waitFor(() => expect(apis.length).toBeGreaterThan(1), { timeout: 5_000 });
  await vi.waitFor(() => expect(apis.at(-1)?.getFiles()["file-1"]?.dataURL).toContain("BBBB"), {
    timeout: 5_000,
  });
});

it("keeps the adopted digest when replacing image bytes remounts the editor", async () => {
  setup();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({ sha256: "a".repeat(64) });
  const image = {
    ...rectangle(),
    id: "image-1",
    type: "image",
    fileId: "file-1",
  } as unknown as ExcalidrawElement;
  const scene = (dataURL: string) =>
    serializeExcalidrawScene({
      elements: [image],
      files: { "file-1": { id: "file-1", mimeType: "image/png", dataURL, created: 1 } },
      appState: { viewBackgroundColor: "#ffffff", gridSize: null },
    });
  const apis: ExcalidrawImperativeAPI[] = [];

  await using screen = await render(
    surfaceElement(scene("data:image/png;base64,AAAA"), (ready) => {
      apis.push(ready);
    }),
    { router: false },
  );

  await vi.waitFor(() => expect(apis.length).toBeGreaterThan(0), { timeout: 5_000 });
  await vi.waitFor(() => expect(apis[0]?.getFiles()["file-1"]?.dataURL).toContain("AAAA"), {
    timeout: 5_000,
  });

  const adopted = scene("data:image/png;base64,BBBB");
  const adoptedSha = "b".repeat(64);
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({ sha256: "c".repeat(64) });
  await screen.rerender(
    surfaceElement(adopted, (ready) => apis.push(ready), { documentSha256: adoptedSha }),
  );

  // `addFiles` would skip the existing id; the new mount must carry the new bytes.
  await vi.waitFor(() => expect(apis.length).toBeGreaterThan(1), { timeout: 5_000 });
  await vi.waitFor(() => expect(apis.at(-1)?.getFiles()["file-1"]?.dataURL).toContain("BBBB"), {
    timeout: 5_000,
  });
  await act(async () => {});
  expect(mocks.syncExternalCleanRevision.mock.calls).toEqual([
    [
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/workspace",
        relativePath: "diagrams/flow.excalidraw",
      },
      { contents: adopted, sha256: adoptedSha },
    ],
  ]);
});

it("adopts a same-scene external revision digest so its next save is not a self-conflict", async () => {
  setup();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    exists: true,
    contents: initialContents,
    sha256: REVISION,
  });
  const nextRevision = "e".repeat(64);

  await using screen = await render(canvasUi(initialContents), { router: false });

  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    exists: true,
    contents: initialContents,
    sha256: nextRevision,
  });
  await act(async () => {
    await screen.rerender(canvasUi(initialContents));
  });

  await vi.waitFor(() =>
    expect(mocks.syncExternalCleanRevision).toHaveBeenCalledWith(
      {
        environmentId: ENVIRONMENT_ID,
        cwd: "/workspace",
        relativePath: "diagrams/flow.excalidraw",
      },
      { contents: initialContents, sha256: nextRevision },
    ),
  );
});

it("registers an oversized canvas draft with the close and unload guards", async () => {
  setup();
  const oversized = "x".repeat(10 * 1024 * 1024 + 1);
  mocks.serializeOverride = () => oversized;
  let api: ExcalidrawImperativeAPI | null = null;
  const target = {
    environmentId: ENVIRONMENT_ID,
    cwd: "/workspace",
    relativePath: "diagrams/flow.excalidraw",
  };

  await using _screen = await renderSurface(initialContents, (ready) => {
    api = ready;
  });

  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  const excalidraw = api as ExcalidrawImperativeAPI | null;
  if (excalidraw === null) throw new Error("expected the Excalidraw API");
  await act(async () => {
    excalidraw.updateScene({ appState: { viewBackgroundColor: "#101010" } });
  });

  await vi.waitFor(() =>
    expect(mocks.setBlockedFileDraft).toHaveBeenCalledWith(target, oversized, {
      discardOnExit: true,
    }),
  );

  // A later edit that fits the ceiling releases the blocked draft.
  mocks.serializeOverride = null;
  await act(async () => {
    excalidraw.updateScene({ appState: { viewBackgroundColor: "#202020" } });
  });
  await vi.waitFor(() => expect(mocks.setBlockedFileDraft).toHaveBeenLastCalledWith(target, null));
});

it("does not let an external refresh replace an oversized local draft", async () => {
  setup();
  const oversized = "x".repeat(10 * 1024 * 1024 + 1);
  // Build the external revision before the serializer mock starts returning the
  // oversized scene, so the host refresh carries a valid file.
  const external = serializeExcalidrawScene({
    elements: [textElement()],
    files: {},
    appState: { viewBackgroundColor: "#ffffff", gridSize: null },
  });
  mocks.serializeOverride = () => oversized;
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    exists: true,
    contents: initialContents,
    sha256: REVISION,
  });
  let api: ExcalidrawImperativeAPI | null = null;
  const target = {
    environmentId: ENVIRONMENT_ID,
    cwd: "/workspace",
    relativePath: "diagrams/flow.excalidraw",
  };
  const apis: ExcalidrawImperativeAPI[] = [];

  await using screen = await render(
    canvasUi(initialContents, (ready) => {
      api = ready;
      apis.push(ready);
    }),
    { router: false },
  );
  await vi.waitFor(() => expect(api).not.toBeNull(), { timeout: 5_000 });
  const excalidraw = api as ExcalidrawImperativeAPI | null;
  if (excalidraw === null) throw new Error("expected the Excalidraw API");
  await act(async () => {
    excalidraw.updateScene({ appState: { viewBackgroundColor: "#101010" } });
  });
  await vi.waitFor(() =>
    expect(mocks.setBlockedFileDraft).toHaveBeenCalledWith(target, oversized, {
      discardOnExit: true,
    }),
  );
  await vi.waitFor(() =>
    expect(screen.container.querySelector("[data-linx-canvas-write-error]")).not.toBeNull(),
  );

  mocks.setBlockedFileDraft.mockClear();
  mocks.getServerConfirmedProjectFileQueryData.mockReturnValue({
    exists: true,
    contents: external,
    sha256: "e".repeat(64),
  });
  await act(async () => {
    await screen.rerender(
      canvasUi(external, (ready) => {
        apis.push(ready);
      }),
    );
  });
  await act(async () => {});

  // The oversized scene only exists in this editor; a disk refresh must neither
  // replace it nor clear the blocked-draft registration behind the tab prompt.
  expect(apis).toHaveLength(1);
  expect(excalidraw.getAppState().viewBackgroundColor).toBe("#101010");
  expect(mocks.setBlockedFileDraft).not.toHaveBeenCalledWith(target, null);
  expect(screen.container.querySelector("[data-linx-canvas-write-error]")).not.toBeNull();
});
