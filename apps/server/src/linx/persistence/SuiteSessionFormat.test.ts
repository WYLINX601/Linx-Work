// @effect-diagnostics nodeBuiltinImport:off - the fixture exercises the real atomic marker file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  ensureSuiteSessionFormat,
  SUITE_SESSION_FORMAT,
  SuiteSessionFormatError,
} from "./SuiteSessionFormat.ts";

const stateDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "suite-session-format-"));

const markerPath = (directory: string) => NodePath.join(directory, "suite-session-format.json");

it.effect("writes the suite-session/1 marker once and keeps it stable", () =>
  Effect.sync(() => {
    const directory = stateDir();
    try {
      ensureSuiteSessionFormat({ stateDir: directory });
      const first = NodeFS.readFileSync(markerPath(directory), "utf8");
      assert.deepEqual(JSON.parse(first), {
        format: SUITE_SESSION_FORMAT,
        minimumReadVersion: "1",
        minimumWriteVersion: "1",
      });
      ensureSuiteSessionFormat({ stateDir: directory });
      assert.equal(NodeFS.readFileSync(markerPath(directory), "utf8"), first);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }),
);

it.effect("refuses to reopen a directory raised by a newer release", () =>
  Effect.sync(() => {
    const directory = stateDir();
    try {
      NodeFS.writeFileSync(
        markerPath(directory),
        JSON.stringify({
          format: SUITE_SESSION_FORMAT,
          minimumReadVersion: "2",
          minimumWriteVersion: "2",
        }),
      );
      assert.throws(
        () => ensureSuiteSessionFormat({ stateDir: directory }),
        SuiteSessionFormatError,
      );
      assert.throws(
        () => ensureSuiteSessionFormat({ stateDir: directory }),
        /cannot read the Suite session format/,
      );
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }),
);

it.effect("refuses an invalid marker instead of overwriting it", () =>
  Effect.sync(() => {
    const directory = stateDir();
    try {
      NodeFS.writeFileSync(markerPath(directory), JSON.stringify({ format: "other/1" }));
      assert.throws(
        () => ensureSuiteSessionFormat({ stateDir: directory }),
        /marker .* is invalid/,
      );
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }),
);
