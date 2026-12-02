import { describe, expect, it, vi } from "vite-plus/test";

import {
  AnnotationPathError,
  LINX_ANNOTATIONS_DIR,
  type AnnotationRecord,
  type AnnotationSidecar,
  serializeAnnotationSidecar,
} from "../annotationSchema.ts";
import {
  createAnnotationSidecarStore,
  interpretGitCheckIgnore,
  LINX_GITIGNORE_CONTENTS,
  LINX_GITIGNORE_PATH,
  type AnnotationSidecarReadOutcome,
  type AnnotationSidecarWriteOutcome,
  type GitCheckIgnoreOutput,
} from "../AnnotationSidecarStore.ts";

const CREATED_AT = "2026-12-01T00:00:00.000Z";
const DOCUMENT_PATH = "notes/today.md";
const SIDECAR_PATH = `${LINX_ANNOTATIONS_DIR}/notes/today.md.json`;

function annotation(id: string, overrides: Partial<AnnotationRecord> = {}): AnnotationRecord {
  return {
    id,
    body: `Body for ${id}`,
    headingPath: [],
    approxCharOffset: 0,
    exact: "quote",
    prefix: "",
    suffix: "",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

interface FakeFile {
  readonly contents: string;
  readonly sha256: string | null;
}

function setup(
  options: {
    readonly initialFiles?: Readonly<Record<string, FakeFile>>;
    readonly gitIgnoreConflict?: boolean;
  } = {},
) {
  const files = new Map<string, FakeFile>(Object.entries(options.initialFiles ?? {}));
  const reads: Array<{
    readonly cwd: string;
    readonly relativePath: string;
    readonly allowMissing: boolean;
  }> = [];
  const writes: Array<{
    readonly cwd: string;
    readonly relativePath: string;
    readonly contents: string;
    readonly expectedSha256: string | null;
  }> = [];
  let writeCount = 0;

  const readFile = vi.fn(
    async (input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly allowMissing: true;
    }): Promise<AnnotationSidecarReadOutcome> => {
      reads.push(input);
      const file = files.get(input.relativePath);
      return file === undefined
        ? { _tag: "Success", file: { exists: false, contents: "", sha256: null } }
        : { _tag: "Success", file: { exists: true, contents: file.contents, sha256: file.sha256 } };
    },
  );

  const writeFile = vi.fn(
    async (input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly contents: string;
      readonly expectedSha256: string | null;
    }): Promise<AnnotationSidecarWriteOutcome> => {
      writes.push(input);
      if (options.gitIgnoreConflict && input.relativePath === LINX_GITIGNORE_PATH) {
        return { _tag: "Conflict", expectedSha256: null, actualSha256: "sha-concurrent" };
      }
      const existing = files.get(input.relativePath);
      if (input.expectedSha256 === null) {
        if (existing !== undefined) {
          return {
            _tag: "Conflict",
            expectedSha256: null,
            actualSha256: existing.sha256,
          };
        }
      } else if (existing === undefined || existing.sha256 !== input.expectedSha256) {
        return {
          _tag: "Conflict",
          expectedSha256: input.expectedSha256,
          actualSha256: existing?.sha256 ?? null,
        };
      }
      writeCount += 1;
      const sha256 = `sha-${writeCount}`;
      files.set(input.relativePath, { contents: input.contents, sha256 });
      return { _tag: "Success", sha256 };
    },
  );

  const store = createAnnotationSidecarStore({ readFile, writeFile });
  const handle = store.open({ cwd: "/workspace", documentPath: DOCUMENT_PATH });

  return { files, reads, writes, readFile, writeFile, store, handle };
}

describe("annotation sidecar paths", () => {
  it("maps a normalized document path under .linx/annotations", () => {
    const { handle, store } = setup();

    expect(handle.documentPath).toBe("notes/today.md");
    expect(handle.sidecarPath).toBe(SIDECAR_PATH);
    expect(store.open({ cwd: "/workspace", documentPath: "./notes//today.md" }).sidecarPath).toBe(
      SIDECAR_PATH,
    );
  });

  it("rejects absolute, escaping, empty, and NUL paths", () => {
    const { store } = setup();
    const open = (documentPath: string) => () => store.open({ cwd: "/workspace", documentPath });

    expect(open("")).toThrow(AnnotationPathError);
    expect(open(".")).toThrow(AnnotationPathError);
    expect(open("/etc/passwd")).toThrow(AnnotationPathError);
    expect(open("C:\\notes\\today.md")).toThrow(AnnotationPathError);
    expect(open("../outside.md")).toThrow(AnnotationPathError);
    expect(open("notes/../../outside.md")).toThrow(AnnotationPathError);
    expect(open("notes\\..\\..\\outside.md")).toThrow(AnnotationPathError);
    expect(open("notes/\0today.md")).toThrow(AnnotationPathError);
  });

  it("rejects a document path whose sidecar would exceed the workspace path limit", () => {
    const { store } = setup();

    expect(() => store.open({ cwd: "/workspace", documentPath: `${"a".repeat(1002)}.md` })).toThrow(
      AnnotationPathError,
    );
  });
});

describe("annotation sidecar reads", () => {
  it("reads a missing sidecar with allowMissing and starts at create-only", async () => {
    const { handle, reads } = setup();

    const loaded = await handle.load();

    expect(reads).toEqual([{ cwd: "/workspace", relativePath: SIDECAR_PATH, allowMissing: true }]);
    expect(loaded).toEqual({
      ok: true,
      status: "missing",
      sha256: null,
      sidecar: {
        version: 1,
        documentPath: DOCUMENT_PATH,
        annotations: [],
      },
    });
  });

  it("returns the stored annotations and digest for an existing sidecar", async () => {
    const sidecar: AnnotationSidecar = {
      version: 1,
      documentPath: DOCUMENT_PATH,
      annotations: [annotation("a")],
    };
    const { handle } = setup({
      initialFiles: {
        [SIDECAR_PATH]: { contents: serializeAnnotationSidecar(sidecar), sha256: "sha-disk" },
      },
    });

    await expect(handle.load()).resolves.toEqual({
      ok: true,
      status: "present",
      sha256: "sha-disk",
      sidecar,
    });
  });

  it("refuses to parse invalid JSON, an invalid schema, or another document's sidecar", async () => {
    const otherDocument: AnnotationSidecar = {
      version: 1,
      documentPath: "notes/other.md",
      annotations: [],
    };
    const cases = [
      {
        contents: "{ not json",
        reason: "invalid_json",
      },
      {
        contents: JSON.stringify({ version: 1, documentPath: DOCUMENT_PATH }),
        reason: "invalid_schema",
      },
      {
        contents: serializeAnnotationSidecar(otherDocument),
        reason: "document_path_mismatch",
      },
      {
        contents: JSON.stringify({
          version: 2,
          documentPath: DOCUMENT_PATH,
          annotations: [],
        }),
        reason: "invalid_schema",
      },
    ] as const;

    for (const testCase of cases) {
      const { handle, writes } = setup({
        initialFiles: {
          [SIDECAR_PATH]: { contents: testCase.contents, sha256: "sha-disk" },
        },
      });

      const loaded = await handle.load();
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) expect(loaded.reason).toBe(testCase.reason);

      const saved = await handle.saveAnnotations([annotation("a")]);
      expect(saved.ok).toBe(false);
      expect(writes).toHaveLength(0);
    }
  });

  it("degrades a sidecar read without a digest to a non-writable revision", async () => {
    const sidecar: AnnotationSidecar = {
      version: 1,
      documentPath: DOCUMENT_PATH,
      annotations: [annotation("a")],
    };
    const { handle, writes } = setup({
      initialFiles: {
        [SIDECAR_PATH]: { contents: serializeAnnotationSidecar(sidecar), sha256: null },
      },
    });

    await expect(handle.load()).resolves.toMatchObject({ ok: true, sha256: null });
    const saved = await handle.saveAnnotations([annotation("b")]);
    expect(saved).toMatchObject({ ok: false, reason: "missing_revision" });
    expect(writes).toHaveLength(0);
  });
});

describe("annotation sidecar writes", () => {
  it("refuses to write a sidecar larger than its own 1 MiB read ceiling", async () => {
    const { handle, writes } = setup();
    await handle.load();
    const annotations = Array.from({ length: 1000 }, (_, index) =>
      annotation(`a${index}`, { body: "x".repeat(2000) }),
    );

    const saved = await handle.saveAnnotations(annotations);

    expect(saved).toMatchObject({ ok: false, reason: "too_large" });
    expect(writes).toHaveLength(0);
  });

  it("creates with expectedSha256 null, then updates with the returned digest", async () => {
    const { handle, writes } = setup();

    await handle.load();
    const first = await handle.saveAnnotations([annotation("a")]);
    const second = await handle.saveAnnotations([annotation("a"), annotation("b")]);

    expect(first).toMatchObject({ ok: true, sha256: "sha-1" });
    expect(second).toMatchObject({ ok: true, sha256: "sha-2" });
    expect(writes.map((write) => write.expectedSha256)).toEqual([null, "sha-1"]);
    expect(writes.every((write) => write.relativePath === SIDECAR_PATH)).toBe(true);
  });

  it("serializes deterministically: sorted, fixed keys, two-space JSON, LF only", async () => {
    const { handle, writes } = setup();
    const later = annotation("b", {
      body: "Later note",
      approxCharOffset: 40,
      headingPath: ["Guide"],
      exact: "second",
      prefix: "pre-2",
      suffix: "post-2",
      createdAt: "2026-12-01T00:00:01.000Z",
      updatedAt: "2026-12-01T00:00:02.000Z",
    });
    const earlier = annotation("a", {
      body: "Earlier note",
      approxCharOffset: 10,
      exact: "first",
    });

    await handle.load();
    const saved = await handle.saveAnnotations([
      later,
      { ...earlier, from: 3, to: 9 } as AnnotationRecord,
    ]);

    expect(saved.ok).toBe(true);
    const written = writes[0]?.contents ?? "";
    expect(written.endsWith("\n")).toBe(true);
    expect(written).not.toContain("\r");
    expect(written).not.toContain("\uFEFF");
    expect(written).not.toContain('"from"');
    expect(written).not.toContain('"to"');
    expect(Object.keys(JSON.parse(written) as object)).toEqual([
      "version",
      "documentPath",
      "annotations",
    ]);
    expect(Object.keys((JSON.parse(written) as AnnotationSidecar).annotations[0] ?? {})).toEqual([
      "id",
      "body",
      "headingPath",
      "approxCharOffset",
      "exact",
      "prefix",
      "suffix",
      "createdAt",
      "updatedAt",
    ]);
    expect((JSON.parse(written) as AnnotationSidecar).annotations.map((item) => item.id)).toEqual([
      "a",
      "b",
    ]);
    expect(written).toBe(
      `${JSON.stringify(
        {
          version: 1,
          documentPath: DOCUMENT_PATH,
          annotations: [earlier, later],
        },
        null,
        2,
      )}\n`,
    );
  });

  it("orders equal offsets by createdAt and then id", async () => {
    const { handle, writes } = setup();

    await handle.load();
    await handle.saveAnnotations([
      annotation("c", { approxCharOffset: 5, createdAt: "2026-12-01T00:00:02.000Z" }),
      annotation("b", { approxCharOffset: 5, createdAt: "2026-12-01T00:00:01.000Z" }),
      annotation("a", { approxCharOffset: 5, createdAt: "2026-12-01T00:00:01.000Z" }),
    ]);

    const parsed = JSON.parse(writes[0]?.contents ?? "") as AnnotationSidecar;
    expect(parsed.annotations.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("rejects a sidecar whose documentPath does not match the handle", async () => {
    const { handle, writes } = setup();
    await handle.load();

    const saved = await handle.save({
      version: 1,
      documentPath: "notes/other.md",
      annotations: [],
    });

    expect(saved).toMatchObject({ ok: false, reason: "document_path_mismatch" });
    expect(writes).toHaveLength(0);
  });

  it("reports a revision conflict without overwriting the disk sidecar", async () => {
    const { handle, files, writes } = setup();
    await handle.load();
    const diskSidecar: AnnotationSidecar = {
      version: 1,
      documentPath: DOCUMENT_PATH,
      annotations: [annotation("disk")],
    };
    files.set(SIDECAR_PATH, {
      contents: serializeAnnotationSidecar(diskSidecar),
      sha256: "sha-disk",
    });

    const local = annotation("local");
    const saved = await handle.saveAnnotations([local]);

    expect(saved).toMatchObject({
      ok: false,
      reason: "conflict",
      conflict: {
        expectedSha256: null,
        actualSha256: "sha-disk",
        localSidecar: { annotations: [local] },
      },
    });
    expect(writes).toHaveLength(1);
    expect(files.get(SIDECAR_PATH)?.sha256).toBe("sha-disk");
  });

  it("refuses a save that started before an existing sidecar finished loading", async () => {
    const diskSidecar: AnnotationSidecar = {
      version: 1,
      documentPath: DOCUMENT_PATH,
      annotations: [annotation("disk")],
    };
    const { handle, files, writes } = setup({
      initialFiles: {
        [SIDECAR_PATH]: {
          contents: serializeAnnotationSidecar(diskSidecar),
          sha256: "sha-disk",
        },
      },
    });

    // The read resolves, but the caller never adopted its baseline; writing the local list
    // with the disk digest here would replace the on-disk annotations with an empty list.
    const saved = await handle.saveAnnotations([annotation("local")]);

    expect(saved).toMatchObject({ ok: false, reason: "baseline_unloaded" });
    expect(writes).toHaveLength(0);
    expect(files.get(SIDECAR_PATH)?.sha256).toBe("sha-disk");
  });

  it("creates a missing sidecar without a prior load", async () => {
    const { handle, writes } = setup();

    const saved = await handle.saveAnnotations([annotation("first")]);

    expect(saved).toMatchObject({ ok: true, sha256: "sha-1" });
    expect(writes[0]).toMatchObject({ expectedSha256: null });
  });

  it("turns a concurrent first creation into a conflict", async () => {
    const { store, handle } = setup();
    await handle.load();
    const otherTab = store.open({ cwd: "/workspace", documentPath: DOCUMENT_PATH });
    await otherTab.load();

    const first = await handle.saveAnnotations([annotation("first")]);
    const second = await otherTab.saveAnnotations([annotation("second")]);

    expect(first.ok).toBe(true);
    expect(second).toMatchObject({
      ok: false,
      reason: "conflict",
      conflict: { expectedSha256: null, actualSha256: "sha-1" },
    });
  });
});

describe("annotation sidecar conflict resolutions", () => {
  async function conflictingHandle() {
    const harness = setup();
    await harness.handle.load();
    const diskSidecar: AnnotationSidecar = {
      version: 1,
      documentPath: DOCUMENT_PATH,
      annotations: [annotation("disk")],
    };
    harness.files.set(SIDECAR_PATH, {
      contents: serializeAnnotationSidecar(diskSidecar),
      sha256: "sha-disk",
    });
    await harness.handle.saveAnnotations([annotation("local")]);
    return harness;
  }

  it("reloads the disk sidecar", async () => {
    const { handle } = await conflictingHandle();

    const resolved = await handle.resolveConflict("reload_disk");

    expect(resolved).toMatchObject({
      ok: true,
      action: "reload_disk",
      sha256: "sha-disk",
      status: "present",
      sidecar: { annotations: [{ id: "disk" }] },
    });
  });

  it("keeps the local sidecar by anchoring the next write to the disk digest", async () => {
    const { handle, writes } = await conflictingHandle();

    const resolved = await handle.resolveConflict("keep_local");

    expect(resolved).toMatchObject({
      ok: true,
      action: "keep_local",
      sha256: "sha-1",
    });
    expect(writes.at(-1)).toMatchObject({ expectedSha256: "sha-disk" });
  });

  it("saves a copy with create-only semantics", async () => {
    const { handle, writes } = await conflictingHandle();

    const resolved = await handle.resolveConflict("save_copy");

    expect(resolved).toMatchObject({ ok: true, action: "save_copy" });
    if (resolved.ok && resolved.action === "save_copy") {
      expect(resolved.copyPath).toMatch(/^\.linx\/annotations\/notes\/today\.md\.copy-\d+\.json$/);
    }
    expect(writes.at(-1)).toMatchObject({ expectedSha256: null });
    expect(writes.at(-1)?.relativePath).toContain(".copy-");
  });

  it("reports when there is no conflict to resolve", async () => {
    const { handle } = setup();
    await handle.load();

    await expect(handle.resolveConflict("reload_disk")).resolves.toMatchObject({
      ok: false,
      reason: "no_conflict",
    });
  });
});

describe(LINX_GITIGNORE_PATH, () => {
  it("creates the file once with create-only semantics and only ignores runtime temp files", async () => {
    const { handle, reads, writes } = setup();

    const result = await handle.ensureLinxIgnoreFile();

    expect(result).toEqual({ status: "created" });
    expect(reads).toEqual([
      { cwd: "/workspace", relativePath: LINX_GITIGNORE_PATH, allowMissing: true },
    ]);
    expect(writes).toEqual([
      {
        cwd: "/workspace",
        relativePath: LINX_GITIGNORE_PATH,
        contents: LINX_GITIGNORE_CONTENTS,
        expectedSha256: null,
      },
    ]);
    expect(LINX_GITIGNORE_CONTENTS).toContain(".linx-tmp-*");
    expect(LINX_GITIGNORE_CONTENTS).not.toMatch(/^\.linx\/?$/m);
    expect(LINX_GITIGNORE_CONTENTS).not.toContain("*.json");
  });

  it("never overwrites an existing .linx/.gitignore or the project .gitignore", async () => {
    const custom = "# mine\n*.tmp\n";
    const { handle, writes } = setup({
      initialFiles: {
        [LINX_GITIGNORE_PATH]: { contents: custom, sha256: "sha-ignore" },
        ".gitignore": { contents: "node_modules\n", sha256: "sha-root" },
      },
    });

    await expect(handle.ensureLinxIgnoreFile()).resolves.toEqual({ status: "present" });
    expect(writes).toHaveLength(0);
  });

  it("treats a concurrent create as present", async () => {
    const { handle } = setup({ gitIgnoreConflict: true });

    await expect(handle.ensureLinxIgnoreFile()).resolves.toEqual({ status: "present" });
  });

  it("probes whether .linx/annotations is ignored by an upper-level ignore file", async () => {
    const probeGitIgnore = vi.fn(async (_input: { cwd: string; relativePath: string }) => ({
      exitCode: 0,
      stdout: "/repo/.gitignore:3:.linx/\t.linx/annotations/notes/today.md.json\n",
    }));
    const store = createAnnotationSidecarStore({
      readFile: async () => ({
        _tag: "Success",
        file: { exists: false, contents: "", sha256: null },
      }),
      writeFile: async () => ({ _tag: "Success", sha256: "sha-1" }),
      probeGitIgnore,
    });
    const handle = store.open({ cwd: "/workspace", documentPath: DOCUMENT_PATH });

    await expect(handle.checkAnnotationsIgnored()).resolves.toEqual({
      state: "ignored",
      matchedBy: "/repo/.gitignore:3:.linx/",
    });
    expect(probeGitIgnore).toHaveBeenCalledWith({
      cwd: "/workspace",
      relativePath: SIDECAR_PATH,
    });
  });

  it("reports an unknown ignore state without a probe", async () => {
    const { handle } = setup();

    await expect(handle.checkAnnotationsIgnored()).resolves.toEqual({
      state: "unknown",
      detail: "probe_unavailable",
    });
  });
});

describe("interpretGitCheckIgnore", () => {
  it.each([
    [
      { exitCode: 0, stdout: "/repo/.gitignore:3:.linx/\t.linx/annotations/a.md.json\n" },
      { state: "ignored", matchedBy: "/repo/.gitignore:3:.linx/" },
    ],
    [{ exitCode: 1, stdout: "" }, { state: "not_ignored" }],
    [
      { exitCode: 128, stdout: "", stderr: "fatal: not a git repository" },
      { state: "unknown", detail: "git_check_ignore_exit_128" },
    ],
  ] satisfies ReadonlyArray<readonly [GitCheckIgnoreOutput, unknown]>)(
    "classifies %j",
    (output, expected) => {
      expect(interpretGitCheckIgnore(output)).toEqual(expected);
    },
  );
});
