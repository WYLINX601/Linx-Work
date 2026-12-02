import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../../test/render";
import { LinxExcalidrawDocumentHost } from "../LinxExcalidrawDocumentHost";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_REF = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread-canvas"),
} as ScopedThreadRef;

const mocks = vi.hoisted(() => ({
  executeAtomQuery: vi.fn(),
  useServerConfirmedProjectFileQueryData: vi.fn(),
  resolveConflict: vi.fn(async (..._args: unknown[]) => true),
  setProjectFileQueryData: vi.fn(),
  clearProjectFileQueryData: vi.fn(),
  submitConfirmedProjectFileQueryData: vi.fn(),
  conflict: null as null | {
    readonly baseContents: string;
    readonly expectedSha256: string | null;
    readonly actualSha256: string | null;
    readonly localContents: string;
  },
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original()),
  executeAtomQuery: (...args: unknown[]) => mocks.executeAtomQuery(...args),
}));

vi.mock("~/components/files/fileSaveSessions", () => ({
  useFileSaveConflict: () => mocks.conflict,
  resolveConflict: (
    target: unknown,
    resolution: unknown,
    copyPath?: unknown,
    diskRevision?: unknown,
  ) => mocks.resolveConflict(target, resolution, copyPath, diskRevision),
}));

vi.mock("~/components/files/projectFilesQueryState", () => ({
  getProjectFileConflictReadAtom: (...args: unknown[]) => ({ conflictRead: args }),
  useServerConfirmedProjectFileQueryData: mocks.useServerConfirmedProjectFileQueryData,
  setProjectFileQueryData: (...args: unknown[]) => mocks.setProjectFileQueryData(...args),
  clearProjectFileQueryData: (...args: unknown[]) => mocks.clearProjectFileQueryData(...args),
  submitConfirmedProjectFileQueryData: (...args: unknown[]) =>
    mocks.submitConfirmedProjectFileQueryData(...args),
}));

vi.mock("../LinxExcalidrawSurface", () => ({
  LinxExcalidrawSurface: (props: { readonly documentSha256?: string | null }) => (
    <div data-linx-canvas-surface data-document-sha={props.documentSha256 ?? ""} />
  ),
}));

vi.mock("../../markdown/FileRevisionConflictDialog", () => ({
  FileRevisionConflictDialog: ({
    open,
    notice,
    onAdoptDisk,
    onKeepLocal,
    adoptDisabled,
  }: {
    readonly open: boolean;
    readonly notice?: string | null;
    readonly onAdoptDisk: () => void | Promise<void>;
    readonly onKeepLocal: () => void | Promise<void>;
    readonly adoptDisabled?: boolean;
  }) =>
    open ? (
      <div>
        <p role="status">{notice ?? "no-notice"}</p>
        <button type="button" disabled={adoptDisabled} onClick={() => void onAdoptDisk()}>
          Use disk version
        </button>
        <button type="button" onClick={() => void onKeepLocal()}>
          Keep local version
        </button>
      </div>
    ) : null,
}));

function setup() {
  mocks.useServerConfirmedProjectFileQueryData.mockReset().mockReturnValue(null);
  mocks.executeAtomQuery.mockReset();
  mocks.executeAtomQuery.mockResolvedValue(
    AsyncResult.success({
      relativePath: "diagrams/flow.excalidraw",
      exists: false,
      contents: "",
      byteLength: 0,
      truncated: false,
    }),
  );
  mocks.resolveConflict.mockReset();
  mocks.resolveConflict.mockResolvedValue(true);
  mocks.setProjectFileQueryData.mockReset();
  mocks.clearProjectFileQueryData.mockReset();
  mocks.submitConfirmedProjectFileQueryData.mockReset();
  mocks.conflict = {
    baseContents: "base\n",
    expectedSha256: "a".repeat(64),
    actualSha256: "b".repeat(64),
    localContents: "mine\n",
  };
}

function host(contents = "") {
  return (
    <LinxExcalidrawDocumentHost
      environmentId={ENVIRONMENT_ID}
      cwd="/workspace"
      relativePath="diagrams/flow.excalidraw"
      threadRef={THREAD_REF}
      contents={contents}
      workspaceMutationId={null}
      canWriteFiles
      onPendingChange={() => undefined}
    />
  );
}

const target = {
  environmentId: ENVIRONMENT_ID,
  cwd: "/workspace",
  relativePath: "diagrams/flow.excalidraw",
};

it("keeps the local draft when the disk read fails while adopting it", async () => {
  setup();
  mocks.executeAtomQuery.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("disk read failed"))),
  );

  await using screen = await render(host());
  await userEvent.click(screen.getByRole("button", { name: "Use disk version" }));

  await vi.waitFor(() =>
    expect(screen.getByRole("status").element().textContent).toContain("local draft is still here"),
  );
  expect(mocks.resolveConflict).not.toHaveBeenCalled();
});

it.each([true, false])(
  "keeps the local canvas draft when the disk version exceeds the read limit (on dialog open: %s)",
  async (initiallyTruncated) => {
    setup();
    if (!initiallyTruncated) {
      mocks.executeAtomQuery.mockResolvedValueOnce(
        AsyncResult.success({
          relativePath: target.relativePath,
          exists: true,
          contents: "complete canvas",
          byteLength: 15,
          truncated: false,
          sha256: "c".repeat(64),
        }),
      );
    }
    mocks.executeAtomQuery.mockResolvedValue(
      AsyncResult.success({
        relativePath: target.relativePath,
        exists: true,
        contents: "partial canvas",
        byteLength: 10 * 1024 * 1024,
        truncated: true,
      }),
    );

    await using screen = await render(host());
    const adopt = screen.getByRole("button", { name: "Use disk version" });
    if (!initiallyTruncated) await userEvent.click(adopt);
    await vi.waitFor(() =>
      expect(screen.getByRole("status").element().textContent).toContain("exceeds the read limit"),
    );
    expect(adopt.element()).toBeDisabled();
    expect(mocks.resolveConflict).not.toHaveBeenCalled();
    expect(mocks.clearProjectFileQueryData).not.toHaveBeenCalled();
    expect(mocks.submitConfirmedProjectFileQueryData).not.toHaveBeenCalled();
  },
);

it("adopts the exact disk revision the dialog just read", async () => {
  setup();
  mocks.executeAtomQuery.mockResolvedValue(
    AsyncResult.success({
      relativePath: "diagrams/flow.excalidraw",
      exists: true,
      contents: "disk\n",
      byteLength: 5,
      truncated: false,
      sha256: "c".repeat(64),
    }),
  );

  await using screen = await render(host());
  await userEvent.click(screen.getByRole("button", { name: "Use disk version" }));

  await vi.waitFor(() =>
    expect(mocks.resolveConflict).toHaveBeenCalledWith(target, "reload_disk", undefined, {
      contents: "disk\n",
      sha256: "c".repeat(64),
      exists: true,
    }),
  );
  // The mounted surface shows the host cache, so adopting must publish the exact
  // disk revision as confirmed. An optimistic draft overlay would never yield to
  // a later external read and would pair these bytes with a newer digest.
  expect(mocks.submitConfirmedProjectFileQueryData).toHaveBeenCalledWith(
    ENVIRONMENT_ID,
    "/workspace",
    "diagrams/flow.excalidraw",
    "disk\n",
    "c".repeat(64),
    true,
  );
  expect(mocks.clearProjectFileQueryData).toHaveBeenCalledWith(
    ENVIRONMENT_ID,
    "/workspace",
    "diagrams/flow.excalidraw",
  );
  expect(mocks.setProjectFileQueryData).not.toHaveBeenCalled();

  // Once the preview shows the adopted bytes, the surface gets the digest that was
  // read with them, not whatever a later query refresh reports.
  await screen.rerender(host("disk\n"));
  expect(
    screen.container.querySelector("[data-linx-canvas-surface]")?.getAttribute("data-document-sha"),
  ).toBe("c".repeat(64));
});

it("passes through a later confirmed digest for the same adopted canvas text", async () => {
  setup();
  const adopted = {
    relativePath: target.relativePath,
    exists: true,
    contents: "disk\n",
    byteLength: 5,
    truncated: false,
    sha256: "c".repeat(64),
  };
  mocks.executeAtomQuery.mockResolvedValue(AsyncResult.success(adopted));
  mocks.submitConfirmedProjectFileQueryData.mockImplementation(() => {
    mocks.useServerConfirmedProjectFileQueryData.mockReturnValue(adopted);
  });

  await using screen = await render(host());
  await userEvent.click(screen.getByRole("button", { name: "Use disk version" }));
  await vi.waitFor(() => expect(mocks.submitConfirmedProjectFileQueryData).toHaveBeenCalled());

  const withBom = { ...adopted, byteLength: 8, sha256: "d".repeat(64) };
  mocks.useServerConfirmedProjectFileQueryData.mockReturnValue(withBom);
  await screen.rerender(host(withBom.contents));
  expect(
    screen.container.querySelector("[data-linx-canvas-surface]")?.getAttribute("data-document-sha"),
  ).toBe(withBom.sha256);
});

it("keeps the conflict dialog open when keep_local cannot write", async () => {
  setup();
  mocks.resolveConflict.mockResolvedValue(false);

  await using screen = await render(host());
  await userEvent.click(screen.getByRole("button", { name: "Keep local version" }));

  await vi.waitFor(() =>
    expect(screen.getByRole("status").element().textContent).toContain(
      "local edits are still here",
    ),
  );
  expect(mocks.resolveConflict).toHaveBeenCalledWith(target, "keep_local", undefined, undefined);
});
