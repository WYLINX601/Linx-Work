import { describe, expect, it } from "vite-plus/test";

import { decideMarkdownSaveProbe } from "../MarkdownSaveController.ts";

const sha = (value: string) => value.repeat(64);

describe("decideMarkdownSaveProbe", () => {
  it("does nothing without a disk digest", () => {
    expect(
      decideMarkdownSaveProbe({
        baseSha256: sha("a"),
        localContents: "local",
        disk: { contents: "disk", sha256: null },
      }),
    ).toEqual({ kind: "none" });
  });

  it("retries when the disk still matches the save session's anchor", () => {
    expect(
      decideMarkdownSaveProbe({
        baseSha256: sha("a"),
        localContents: "local",
        disk: { contents: "base", sha256: sha("a") },
      }),
    ).toEqual({ kind: "retry" });
  });

  it("retries when the write landed but the confirmation was lost", () => {
    expect(
      decideMarkdownSaveProbe({
        baseSha256: sha("a"),
        localContents: "local",
        disk: { contents: "local", sha256: sha("b") },
      }),
    ).toEqual({ kind: "retry" });
  });

  it("reports a conflict when someone else changed the disk", () => {
    expect(
      decideMarkdownSaveProbe({
        baseSha256: sha("a"),
        localContents: "local",
        disk: { contents: "disk", sha256: sha("b") },
      }),
    ).toEqual({ kind: "conflict", actualSha256: sha("b") });
  });
});
