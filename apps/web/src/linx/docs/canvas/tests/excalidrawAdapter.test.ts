import { describe, expect, it, vi } from "vite-plus/test";

import {
  EXCALIDRAW_MAX_FILE_BYTES,
  createSceneChangeGuard,
  excalidrawWithinWriteLimit,
  exportExcalidrawPngBlob,
  externalFilesReplaced,
  parseExcalidrawFile,
  readSceneFromApi,
  serializeExcalidrawScene,
  type ExcalidrawAppStateLike,
  type ExcalidrawEditorApi,
  type ExcalidrawExportToBlob,
  type ExcalidrawSceneInput,
} from "../excalidrawAdapter.ts";

const element = (id: string, version: number, extra: Record<string, unknown> = {}) => ({
  id,
  version,
  versionNonce: version * 7,
  isDeleted: false,
  type: "rectangle",
  x: 0,
  y: 0,
  ...extra,
});

const baseScene = (overrides: Partial<ExcalidrawSceneInput> = {}): ExcalidrawSceneInput => ({
  elements: [element("rect-1", 1)],
  files: {},
  appState: { viewBackgroundColor: "#ffffff", gridSize: null },
  ...overrides,
});

describe("createSceneChangeGuard", () => {
  it("treats the first onChange of a mount as the baseline", () => {
    const guard = createSceneChangeGuard();

    expect(guard.evaluate(baseScene())).toEqual({ changed: false, reason: null });
  });

  it("ignores panning, zooming and selection changes", () => {
    const guard = createSceneChangeGuard();
    guard.evaluate(baseScene());
    const elements = [element("rect-1", 1)];

    const decisions = [
      guard.evaluate({
        elements,
        files: {},
        appState: {
          viewBackgroundColor: "#ffffff",
          gridSize: null,
          scrollX: 480,
          scrollY: -120,
          zoom: { value: 1.4 },
        } as ExcalidrawAppStateLike,
      }),
      guard.evaluate({
        elements,
        files: {},
        appState: {
          viewBackgroundColor: "#ffffff",
          gridSize: null,
          selectedElementIds: { "rect-1": true },
          openMenu: "canvas",
          collaborators: new Map([["peer-1", { username: "Lin" }]]),
        } as ExcalidrawAppStateLike,
      }),
    ];

    expect(decisions).toEqual([
      { changed: false, reason: null },
      { changed: false, reason: null },
    ]);
  });

  it("reports element mutations", () => {
    const guard = createSceneChangeGuard();
    guard.evaluate(baseScene());

    expect(guard.evaluate(baseScene({ elements: [element("rect-1", 2)] }))).toEqual({
      changed: true,
      reason: "elements",
    });
    expect(
      guard.evaluate(baseScene({ elements: [element("rect-1", 2), element("rect-2", 1)] })),
    ).toEqual({ changed: true, reason: "elements" });
  });

  it("reports referenced binary file changes", () => {
    const guard = createSceneChangeGuard();
    const image = element("image-1", 1, { type: "image", fileId: "file-1" });
    guard.evaluate(baseScene({ elements: [image] }));

    expect(
      guard.evaluate(
        baseScene({
          elements: [image],
          files: {
            "file-1": {
              id: "file-1",
              mimeType: "image/png",
              dataURL: "data:image/png;base64,AAAA",
              created: 1,
            },
          },
        }),
      ),
    ).toEqual({ changed: true, reason: "files" });

    expect(
      guard.evaluate(
        baseScene({
          elements: [image],
          files: {
            "file-1": {
              id: "file-1",
              mimeType: "image/png",
              dataURL: "data:image/png;base64,BBBB",
              created: 2,
            },
          },
        }),
      ),
    ).toEqual({ changed: true, reason: "files" });
  });

  it("ignores binaries no visible element references", () => {
    const guard = createSceneChangeGuard();
    guard.evaluate(baseScene());

    expect(
      guard.evaluate(
        baseScene({
          files: {
            "orphan-1": {
              id: "orphan-1",
              mimeType: "image/png",
              dataURL: "data:image/png;base64,AAAA",
              created: 1,
            },
          },
        }),
      ),
    ).toEqual({ changed: false, reason: null });
  });

  it("notices an equal-length replacement of a referenced binary", () => {
    const guard = createSceneChangeGuard();
    const image = element("image-1", 1, { type: "image", fileId: "file-1" });
    const file = (dataURL: string) => ({
      "file-1": { id: "file-1", mimeType: "image/png", dataURL, created: 1 },
    });
    guard.evaluate(baseScene({ elements: [image], files: file("data:image/png;base64,AAAA") }));

    expect(
      guard.evaluate(baseScene({ elements: [image], files: file("data:image/png;base64,BBBB") })),
    ).toEqual({ changed: true, reason: "files" });
  });

  it("reports persisted appState changes and ignores transient keys", () => {
    const guard = createSceneChangeGuard();
    guard.evaluate(baseScene());

    expect(
      guard.evaluate({
        elements: [element("rect-1", 1)],
        files: {},
        appState: { viewBackgroundColor: "#202020", gridSize: null },
      }),
    ).toEqual({ changed: true, reason: "app-state" });

    expect(
      guard.evaluate({
        elements: [element("rect-1", 1)],
        files: {},
        appState: { viewBackgroundColor: "#ffffff", gridSize: 20 },
        scrollX: 900,
      } as ExcalidrawSceneInput),
    ).toEqual({ changed: true, reason: "app-state" });

    expect(
      guard.evaluate({
        elements: [element("rect-1", 1)],
        files: {},
        appState: { viewBackgroundColor: "#ffffff", gridSize: 20 },
        pendingImageElementId: "image-1",
      } as ExcalidrawSceneInput),
    ).toEqual({ changed: false, reason: null });
  });
});

describe("serializeExcalidrawScene", () => {
  it("writes the standard excalidraw document shape with only persisted appState", () => {
    const serialized = serializeExcalidrawScene(
      {
        elements: [
          element("img-1", 2, { type: "image", fileId: "file-1" }),
          element("img-2", 2, { type: "image", fileId: "file-2" }),
        ],
        files: {
          "file-2": {
            id: "file-2",
            mimeType: "image/webp",
            dataURL: "data:image/webp;base64,CCCC",
            created: 3,
          },
          "file-1": {
            id: "file-1",
            mimeType: "image/png",
            dataURL: "data:image/png;base64,AAAA",
            created: 1,
          },
          "file-orphan": {
            id: "file-orphan",
            mimeType: "image/png",
            dataURL: "data:image/png;base64,DDDD",
            created: 4,
          },
        },
        appState: {
          viewBackgroundColor: "#f8f9fa",
          gridSize: 20,
          scrollX: 400,
          scrollY: 250,
          zoom: { value: 2 },
          selectedElementIds: { "rect-1": true },
          collaborators: new Map(),
        } as ExcalidrawAppStateLike,
      },
      { source: "linx-work" },
    );

    const document = JSON.parse(serialized);
    expect(document.type).toBe("excalidraw");
    expect(document.version).toBe(2);
    expect(document.source).toBe("linx-work");
    expect(document.elements).toHaveLength(2);
    expect(document.appState).toEqual({ viewBackgroundColor: "#f8f9fa", gridSize: 20 });
    expect(Object.keys(document.files)).toEqual(["file-1", "file-2"]);
  });

  it("serializes equal scenes identically regardless of file insertion order", () => {
    const fileA = {
      id: "file-a",
      mimeType: "image/png",
      dataURL: "data:image/png;base64,AAAA",
      created: 1,
    };
    const fileB = {
      id: "file-b",
      mimeType: "image/png",
      dataURL: "data:image/png;base64,BBBB",
      created: 2,
    };

    const first = serializeExcalidrawScene(
      baseScene({ files: { "file-a": fileA, "file-b": fileB } }),
    );
    const second = serializeExcalidrawScene(
      baseScene({ files: { "file-b": fileB, "file-a": fileA } }),
    );

    expect(first).toBe(second);
  });
});

describe("parseExcalidrawFile", () => {
  it("round-trips a serialized scene", () => {
    const serialized = serializeExcalidrawScene(
      baseScene({ appState: { viewBackgroundColor: "#101010", gridSize: 16 } }),
    );

    const parsed = parseExcalidrawFile(serialized);

    if (!parsed.ok) throw new Error(`expected a parsed scene, got ${parsed.reason}`);
    expect(parsed.scene.elements).toEqual([element("rect-1", 1)]);
    expect(parsed.scene.files).toEqual({});
    expect(parsed.scene.appState).toEqual({ viewBackgroundColor: "#101010", gridSize: 16 });
  });

  it("rejects malformed JSON without throwing", () => {
    expect(parseExcalidrawFile("{not json")).toEqual({ ok: false, reason: "invalid_json" });
  });

  it("rejects documents that are not excalidraw scenes", () => {
    expect(parseExcalidrawFile(JSON.stringify({ type: "canvas", elements: [] }))).toEqual({
      ok: false,
      reason: "unsupported_document",
    });
    expect(parseExcalidrawFile(JSON.stringify({ type: "excalidraw" }))).toEqual({
      ok: false,
      reason: "unsupported_document",
    });
  });

  it("rejects files over the 10 MiB read limit before parsing", () => {
    const oversized = "x".repeat(EXCALIDRAW_MAX_FILE_BYTES + 1);

    expect(parseExcalidrawFile(oversized)).toEqual({ ok: false, reason: "too_large" });
  });

  it("defaults missing files and persisted appState", () => {
    const parsed = parseExcalidrawFile(
      JSON.stringify({ type: "excalidraw", version: 2, elements: [] }),
    );

    if (!parsed.ok) throw new Error(`expected a parsed scene, got ${parsed.reason}`);
    expect(parsed.scene.files).toEqual({});
    expect(parsed.scene.appState).toEqual({ viewBackgroundColor: null, gridSize: null });
  });

  it("accepts well-formed embedded files", () => {
    const files = {
      "file-1": {
        id: "file-1",
        mimeType: "image/png",
        dataURL: "data:image/png;base64,AAAA",
        created: 1,
      },
    };
    const parsed = parseExcalidrawFile(
      JSON.stringify({ type: "excalidraw", version: 2, elements: [], files }),
    );

    if (!parsed.ok) throw new Error(`expected a parsed scene, got ${parsed.reason}`);
    expect(parsed.scene.files).toEqual(files);
  });

  it.each([
    ["a scalar file entry", { "file-1": "corrupt" }],
    ["a null file entry", { "file-1": null }],
    [
      "a file without an id",
      { "file-1": { mimeType: "image/png", dataURL: "data:image/png;base64,AAAA" } },
    ],
    [
      "a file without a mime type",
      { "file-1": { id: "file-1", dataURL: "data:image/png;base64,AAAA" } },
    ],
    ["a file without a data URL", { "file-1": { id: "file-1", mimeType: "image/png" } }],
    [
      "a file with an empty data URL",
      { "file-1": { id: "file-1", mimeType: "image/png", dataURL: "   " } },
    ],
    [
      "a file whose id differs from its key",
      {
        "file-1": {
          id: "file-2",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,AAAA",
        },
      },
    ],
  ])("rejects %s instead of mounting a damaged scene", (_label, files) => {
    expect(
      parseExcalidrawFile(JSON.stringify({ type: "excalidraw", version: 2, elements: [], files })),
    ).toEqual({ ok: false, reason: "corrupt" });
  });

  it.each([
    ["a null element", [null]],
    ["a scalar element", [42]],
    [
      "an element without an id",
      [{ type: "rectangle", version: 1, versionNonce: 1, isDeleted: false }],
    ],
    [
      "an element with an empty type",
      [{ id: "rect-1", type: "", version: 1, versionNonce: 1, isDeleted: false }],
    ],
    [
      "an element without a version",
      [{ id: "rect-1", type: "rectangle", versionNonce: 1, isDeleted: false }],
    ],
  ])("rejects %s instead of mounting a damaged scene", (_label, elements) => {
    expect(
      parseExcalidrawFile(JSON.stringify({ type: "excalidraw", version: 2, elements })),
    ).toEqual({ ok: false, reason: "unsupported_document" });
  });
});

describe("externalFilesReplaced", () => {
  const file = (id: string, dataURL: string, mimeType = "image/png") => ({
    id,
    mimeType,
    dataURL,
    created: 1,
  });

  it("detects new bytes for an already mounted fileId", () => {
    expect(
      externalFilesReplaced(
        { "file-1": file("file-1", "data:image/png;base64,AAAA") },
        { "file-1": file("file-1", "data:image/png;base64,BBBB") },
      ),
    ).toBe(true);
    expect(
      externalFilesReplaced(
        { "file-1": file("file-1", "data:image/png;base64,AAAA") },
        { "file-1": file("file-1", "data:image/png;base64,AAAA", "image/webp") },
      ),
    ).toBe(true);
  });

  it("leaves new ids to addFiles and identical bytes untouched", () => {
    const existing = file("file-1", "data:image/png;base64,AAAA");

    expect(externalFilesReplaced({}, { "file-1": existing })).toBe(false);
    expect(externalFilesReplaced({ "file-1": existing }, { "file-1": existing })).toBe(false);
  });
});

describe("excalidrawWithinWriteLimit", () => {
  it("accepts a scene within the BOM-safe ceiling and refuses one past it", () => {
    expect(excalidrawWithinWriteLimit("x".repeat(EXCALIDRAW_MAX_FILE_BYTES - 3))).toBe(true);
    expect(excalidrawWithinWriteLimit("x".repeat(EXCALIDRAW_MAX_FILE_BYTES - 2))).toBe(false);
  });

  it("counts UTF-8 bytes rather than UTF-16 code units", () => {
    // Each CJK character is three bytes; this stays under the limit in code units.
    const multibyte = "中".repeat(EXCALIDRAW_MAX_FILE_BYTES / 2 + 1);
    expect(multibyte.length).toBeLessThan(EXCALIDRAW_MAX_FILE_BYTES);
    expect(excalidrawWithinWriteLimit(multibyte)).toBe(false);
  });
});

describe("readSceneFromApi", () => {
  it("reads the live scene and its referenced binaries from the editor", () => {
    const api: ExcalidrawEditorApi = {
      getSceneElements: () => [element("rect-1", 4)],
      getAppState: () =>
        ({
          viewBackgroundColor: "#101010",
          gridSize: 10,
          scrollX: 100,
          selectedElementIds: { "rect-1": true },
        }) as ExcalidrawAppStateLike,
      getFiles: () => ({
        "file-1": {
          id: "file-1",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,AAAA",
          created: 1,
        },
      }),
    };

    const scene = readSceneFromApi(api);

    expect(scene.elements).toEqual([element("rect-1", 4)]);
    expect(scene.files).toHaveProperty("file-1");
    expect(serializeExcalidrawScene(scene, { source: "linx" }).includes('"scrollX"')).toBe(false);
  });
});

describe("exportExcalidrawPngBlob", () => {
  it("exports only the persisted scene as a PNG", async () => {
    const png = new Blob(["png"], { type: "image/png" });
    const exporter = vi.fn<ExcalidrawExportToBlob>(async () => png);
    const scene = baseScene({
      appState: {
        viewBackgroundColor: "#1b1b1f",
        gridSize: 20,
        scrollX: 300,
        selectedElementIds: { "rect-1": true },
      } as ExcalidrawAppStateLike,
    });

    await expect(exportExcalidrawPngBlob(scene, exporter)).resolves.toBe(png);

    expect(exporter).toHaveBeenCalledTimes(1);
    const request = exporter.mock.calls[0]?.[0] as unknown as {
      elements: readonly unknown[];
      files: Record<string, unknown>;
      appState: Record<string, unknown>;
      mimeType: string;
    };
    expect(request.elements).toEqual(scene.elements);
    expect(request.files).toEqual(scene.files);
    expect(request.mimeType).toBe("image/png");
    expect(request.appState).toEqual({
      viewBackgroundColor: "#1b1b1f",
      exportBackground: true,
    });
  });
});
