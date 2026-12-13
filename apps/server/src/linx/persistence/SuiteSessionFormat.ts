// @effect-diagnostics nodeBuiltinImport:off - the marker is a small atomic file beside the Linx database.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import { compareExactServiceVersions } from "../../cloud/serviceProtocol.ts";
import type { ServerDerivedPaths } from "../../config.ts";

export const SUITE_SESSION_FORMAT = "suite-session/1" as const;
const SUITE_SESSION_MINIMUM_READ_VERSION = "1" as const;
const SUITE_SESSION_MINIMUM_WRITE_VERSION = "1" as const;

export class SuiteSessionFormatError extends Schema.TaggedError<SuiteSessionFormatError>()(
  "SuiteSessionFormatError",
  {
    stateDir: Schema.String,
    reason: Schema.Literals(["read", "write", "marker"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    return this.reason === "marker"
      ? `The Suite session format marker in ${this.stateDir} is invalid. A compatible release must repair it before Suite sessions can start.`
      : `This release cannot ${this.reason} the Suite session format in ${this.stateDir}. Use a compatible release; the marker must not be downgraded or removed.`;
  }
}

interface FormatMarker {
  readonly format: typeof SUITE_SESSION_FORMAT;
  readonly minimumReadVersion: string;
  readonly minimumWriteVersion: string;
}

const markerPath = (paths: Pick<ServerDerivedPaths, "stateDir">) =>
  NodePath.join(paths.stateDir, "suite-session-format.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decode = (value: unknown): FormatMarker | undefined => {
  if (!isRecord(value)) return undefined;
  const { format, minimumReadVersion, minimumWriteVersion } = value;
  if (
    format !== SUITE_SESSION_FORMAT ||
    typeof minimumReadVersion !== "string" ||
    typeof minimumWriteVersion !== "string" ||
    minimumReadVersion === "" ||
    minimumWriteVersion === ""
  )
    return undefined;
  return { format, minimumReadVersion, minimumWriteVersion };
};

const writeMarker = (path: string, value: FormatMarker) => {
  const temporary = `${path}.${process.pid}.tmp`;
  const directory = NodePath.dirname(path);
  NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  NodeFS.renameSync(temporary, path);
};

const readMarker = (path: string): FormatMarker | undefined => {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(path, "utf8");
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "ENOENT" || cause.code === "ENOTDIR")
    )
      return undefined;
    throw cause;
  }
  const value = JSON.parse(raw) as unknown;
  const marker = decode(value);
  if (marker === undefined) throw new Error("Invalid Suite session format marker.");
  return marker;
};

/**
 * Runs inside the server ownership lock. The marker may only move forward, so an
 * older release cannot reopen a directory after a newer release wrote to it.
 */
export const ensureSuiteSessionFormat = (paths: Pick<ServerDerivedPaths, "stateDir">): void => {
  const path = markerPath(paths);
  let current: FormatMarker | undefined;
  try {
    current = readMarker(path);
  } catch (cause) {
    throw new SuiteSessionFormatError({ stateDir: paths.stateDir, reason: "marker", cause });
  }
  if (current !== undefined) {
    if (
      compareExactServiceVersions(current.minimumReadVersion, SUITE_SESSION_MINIMUM_READ_VERSION) >
        0 ||
      compareExactServiceVersions(
        current.minimumWriteVersion,
        SUITE_SESSION_MINIMUM_WRITE_VERSION,
      ) > 0
    ) {
      throw new SuiteSessionFormatError({ stateDir: paths.stateDir, reason: "read" });
    }
    return;
  }
  try {
    writeMarker(path, {
      format: SUITE_SESSION_FORMAT,
      minimumReadVersion: SUITE_SESSION_MINIMUM_READ_VERSION,
      minimumWriteVersion: SUITE_SESSION_MINIMUM_WRITE_VERSION,
    });
  } catch (cause) {
    throw new SuiteSessionFormatError({ stateDir: paths.stateDir, reason: "write", cause });
  }
};
