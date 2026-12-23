import { expect, it } from "vite-plus/test";

import {
  releaseVersionFromReleaseEntry,
  releaseVersionFromTag,
  resolveNextReleaseVersion,
} from "./release-version.ts";

it("extracts stable versions from release directories and artifacts", () => {
  expect(releaseVersionFromReleaseEntry("linxwork-0.1.29")).toBe("0.1.29");
  expect(releaseVersionFromReleaseEntry("Linxwork-0.1.29-arm64.dmg")).toBe("0.1.29");
  expect(releaseVersionFromReleaseEntry("Linxwork-0.1.29-x64.zip.blockmap")).toBe("0.1.29");
  expect(releaseVersionFromReleaseEntry("linxwork-0.1.29-preview.1")).toBeUndefined();
  expect(releaseVersionFromReleaseEntry("linxwork-01.1.29")).toBeUndefined();
  expect(releaseVersionFromReleaseEntry("linx-suite-20261222-arm64")).toBeUndefined();
});

it("extracts stable versions from Git tags", () => {
  expect(releaseVersionFromTag("v0.1.24")).toBe("0.1.24");
  expect(releaseVersionFromTag("v0.1.24-preview.1")).toBeUndefined();
  expect(releaseVersionFromTag("0.1.24")).toBeUndefined();
  expect(releaseVersionFromTag("v01.2.3")).toBeUndefined();
});

it("bumps the highest stable version across releases, tags and manifests", () => {
  const candidates = {
    releaseEntries: [
      "linxwork-0.1.9",
      "linxwork-0.1.10",
      "linxwork-0.2.0-preview.1",
      "Linxwork-0.1.11-arm64.dmg",
    ],
    tags: ["v0.1.24", "v0.2.0", "v0.3.0-nightly.20261223.1"],
    manifestVersion: "0.1.16",
  };

  expect(resolveNextReleaseVersion(candidates, "patch")).toEqual({
    current: "0.2.0",
    next: "0.2.1",
  });
  expect(resolveNextReleaseVersion(candidates, "minor")).toEqual({
    current: "0.2.0",
    next: "0.3.0",
  });
  expect(resolveNextReleaseVersion(candidates, "major")).toEqual({
    current: "0.2.0",
    next: "1.0.0",
  });
});

it("returns undefined when no stable version candidate exists", () => {
  expect(resolveNextReleaseVersion({}, "patch")).toBeUndefined();
  expect(
    resolveNextReleaseVersion(
      {
        releaseEntries: ["linxwork-0.1.29-preview.1"],
        tags: ["v0.1.24-rc.1"],
        manifestVersion: "0.1.16-preview.2",
      },
      "patch",
    ),
  ).toBeUndefined();
});
