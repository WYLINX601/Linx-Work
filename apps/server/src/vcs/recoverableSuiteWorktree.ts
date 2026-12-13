// @effect-diagnostics nodeBuiltinImport:off - lstat must reject symlinks without following them.
import * as NodeFSP from "node:fs/promises";

import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { GitVcsDriver } from "./GitVcsDriver.ts";

const reservationSchema = Schema.Struct({
  commonDir: Schema.String,
  branch: Schema.String,
  commit: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)),
  nonce: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/)),
});

const reservationCodec = Schema.fromJsonString(reservationSchema);
type Execute = GitVcsDriver["Service"]["execute"];

const lstat = (path: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.lstat(path),
    catch: (cause) => ({
      cause,
      missing:
        typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT",
    }),
  });

export const reserveSuiteWorktree = Effect.fn("reserveSuiteWorktree")(function* (input: {
  readonly execute: Execute;
  readonly cwd: string;
  readonly worktreesDirectory: string;
  readonly commonDir: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly recoveryFile: string;
  readonly nonce: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { cwd, execute, recoveryFile, commonDir, branch } = input;
  const refuse = (detail: string) =>
    new GitCommandError({
      operation: "GitVcsDriver.SuiteWorktreeRecovery",
      command: "git worktree",
      cwd,
      detail,
    });
  const parentDir = path.dirname(recoveryFile);
  const worktreeParent = path.join(input.worktreesDirectory, path.basename(path.resolve(cwd)));

  const readRegular = Effect.fnUntraced(function* (file: string) {
    if (!(yield* lstat(file)).isFile()) {
      return yield* refuse("The Suite checkout record is not a regular file.");
    }
    return yield* fs.readFileString(file);
  });

  // A crash must never leave a truncated record at the authoritative path. A
  // concurrent attempt can keep its reservation once it links a complete file.
  const writeRecord = Effect.fnUntraced(function* (file: string, value: string, replace: boolean) {
    const candidate = `${file}.${input.nonce}.tmp`;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(candidate, { flag: "wx", mode: 0o600 });
        yield* handle.writeAll(new TextEncoder().encode(value));
        yield* handle.sync;
      }),
    ).pipe(
      Effect.andThen(replace ? fs.rename(candidate, file) : fs.link(candidate, file)),
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
      Effect.ensuring(fs.remove(candidate).pipe(Effect.ignore)),
    );
  });

  const reservation = yield* Effect.gen(function* () {
    yield* fs.makeDirectory(parentDir, { recursive: true, mode: 0o700 });
    if ((yield* fs.realPath(parentDir)) !== parentDir) {
      return yield* refuse("The Suite worktree reservation directory is not canonical.");
    }
    if (!(yield* fs.exists(recoveryFile))) {
      const { stdout: commit, stdoutTruncated } = yield* execute({
        operation: "GitVcsDriver.SuiteWorktreeRecovery.resolveBase",
        cwd,
        args: ["rev-parse", "--verify", "--end-of-options", `${input.baseRef}^{commit}`],
      });
      if (stdoutTruncated) return yield* refuse("The Suite worktree base could not be pinned.");
      yield* writeRecord(
        recoveryFile,
        yield* Schema.encodeEffect(reservationCodec)({
          commonDir,
          branch,
          commit: commit.trim(),
          nonce: input.nonce,
        }),
        false,
      );
    }
    return yield* Schema.decodeEffect(reservationCodec)(yield* readRegular(recoveryFile));
  }).pipe(
    Effect.mapError(() => refuse("The Suite worktree reservation is unavailable or invalid.")),
  );
  if (reservation.commonDir !== commonDir || reservation.branch !== branch) {
    return yield* refuse(
      "The Suite worktree reservation belongs to a different repository or branch.",
    );
  }

  const worktreePath = path.join(worktreeParent, `linx-suite-${reservation.nonce}`);
  const lockReason = `t3-suite-${reservation.nonce}`;
  const readyFile = `${recoveryFile}.ready`;
  const fingerprint = Effect.gen(function* () {
    const checkout = yield* lstat(worktreePath);
    const gitFile = path.join(worktreePath, ".git");
    const gitLink = yield* lstat(gitFile);
    if (
      !checkout.isDirectory() ||
      !gitLink.isFile() ||
      (yield* fs.realPath(worktreePath)) !== worktreePath
    ) {
      return yield* refuse("The Suite checkout or its Git link has been replaced.");
    }
    const gitLinkText = yield* fs.readFileString(gitFile);
    const linkedPath = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(gitLinkText)?.[1];
    if (linkedPath === undefined)
      return yield* refuse("The Suite worktree has an invalid Git link.");
    const admin = path.resolve(worktreePath, linkedPath);
    const registration = yield* lstat(admin);
    if (
      path.dirname(admin) !== path.join(commonDir, "worktrees") ||
      (yield* fs.realPath(admin)) !== admin ||
      !registration.isDirectory() ||
      !(yield* lstat(path.join(admin, "gitdir"))).isFile() ||
      path.resolve(admin, (yield* fs.readFileString(path.join(admin, "gitdir"))).trim()) !== gitFile
    ) {
      return yield* refuse("The Suite checkout is not linked to its reserved repository.");
    }
    return {
      admin,
      value: [
        `${checkout.dev}:${checkout.ino}`,
        `${gitLink.dev}:${gitLink.ino}`,
        `${registration.dev}:${registration.ino}`,
        admin,
      ].join("\0"),
    };
  }).pipe(Effect.mapError(() => refuse("The Suite checkout or its Git registration has changed.")));

  const markReady = Effect.fnUntraced(
    function* (replace: boolean) {
      const { stdout: ref } = yield* execute({
        operation: "GitVcsDriver.SuiteWorktreeRecovery.verifyCheckoutBranch",
        cwd: worktreePath,
        args: ["symbolic-ref", "--quiet", "HEAD"],
      });
      const { stdout: tip } = yield* execute({
        operation: "GitVcsDriver.SuiteWorktreeRecovery.verifyCheckoutTip",
        cwd: worktreePath,
        args: ["rev-parse", "--verify", "HEAD"],
      });
      if (ref.trimEnd() !== `refs/heads/${branch}` || tip.trimEnd() !== reservation.commit) {
        return yield* refuse(
          "The Suite checkout no longer points to its pinned branch and commit.",
        );
      }
      const { value: expected } = yield* fingerprint;
      yield* writeRecord(readyFile, expected, replace);
      if ((yield* readRegular(readyFile)) !== expected) {
        return yield* refuse("The Suite checkout does not match its completed registration.");
      }
    },
    Effect.mapError(() => refuse("The completed Suite checkout could not be recorded.")),
  );

  const recover = Effect.fnUntraced(function* (
    readFilterOverrides: (cwd: string) => Effect.Effect<ReadonlyArray<string>, GitCommandError>,
  ) {
    const occupied = yield* lstat(worktreePath).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.missing,
        () => Effect.succeed(false),
      ),
      Effect.mapError(() => refuse("The Suite checkout destination could not be inspected.")),
    );
    if (!occupied) {
      if (
        yield* fs
          .exists(readyFile)
          .pipe(Effect.mapError(() => refuse("The Suite checkout receipt is unavailable.")))
      ) {
        return yield* refuse("The completed Suite checkout is missing.");
      }
      return false;
    }
    const { stdout, stdoutTruncated } = yield* execute({
      operation: "GitVcsDriver.SuiteWorktreeRecovery.list",
      cwd,
      args: ["worktree", "list", "--porcelain", "-z"],
    });
    if (stdoutTruncated)
      return yield* refuse("The Suite checkout registration could not be verified.");
    const registration = stdout
      .split("\0\0")
      .map((record) => record.split("\0"))
      .find((entries) => entries[0] === `worktree ${worktreePath}`);
    if (registration === undefined) {
      return yield* refuse("The reserved Suite checkout path is occupied.");
    }
    if (
      !registration.includes(`branch refs/heads/${branch}`) ||
      !registration.includes(`HEAD ${reservation.commit}`) ||
      registration.some((field) => field.startsWith("prunable"))
    ) {
      return yield* refuse("The Suite checkout no longer points to its pinned branch and commit.");
    }
    if (
      registration.some((field) => field.startsWith("locked") && field !== `locked ${lockReason}`)
    ) {
      return yield* refuse("The reserved Suite checkout is locked by another owner.");
    }
    const { value: actual, admin } = yield* fingerprint;
    if (
      yield* fs
        .exists(readyFile)
        .pipe(Effect.mapError(() => refuse("The Suite checkout receipt is unavailable.")))
    ) {
      const saved = yield* readRegular(readyFile).pipe(
        Effect.mapError(() => refuse("The Suite checkout receipt is unavailable.")),
      );
      if (actual !== saved) return yield* refuse("The Suite checkout identity has changed.");
    } else if (!registration.includes(`locked ${lockReason}`)) {
      return yield* refuse("The Suite checkout does not have a trusted ownership record.");
    }
    const adminFiles = yield* fs
      .readDirectory(admin)
      .pipe(Effect.mapError(() => refuse("The Suite checkout's Git state is unavailable.")));
    if (
      [
        "index.lock",
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
      ].some((state) => adminFiles.includes(state))
    ) {
      return yield* refuse("The Suite checkout has an in-progress Git operation.");
    }
    const filterOverrides = yield* readFilterOverrides(worktreePath);
    const readCheckout = (args: ReadonlyArray<string>) =>
      execute({
        operation: "GitVcsDriver.SuiteWorktreeRecovery.inspect",
        cwd: worktreePath,
        args: [
          ...filterOverrides,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.ignoreStat=false",
          "-c",
          "core.trustctime=true",
          "-c",
          "core.checkStat=default",
          ...args,
        ],
        maxOutputBytes: 16 * 1024 * 1024,
      });
    const [topLevel, index] = yield* Effect.all([
      readCheckout(["rev-parse", "--show-toplevel"]),
      readCheckout(["ls-files", "-v", "--stage", "-z"]),
    ]);
    if (
      [topLevel, index].some((result) => result.stdoutTruncated) ||
      topLevel.stdout.trimEnd() !== worktreePath ||
      index.stdout.split("\0").some((entry) => /^[S a-z]/.test(entry))
    ) {
      return yield* refuse("The orphaned Suite checkout is incomplete or modified.");
    }
    for (const entry of index.stdout.split("\0")) {
      if (!entry.startsWith("H 160000 ")) continue;
      const submodule = path.resolve(worktreePath, entry.slice(entry.indexOf("\t") + 1));
      const location = yield* lstat(submodule).pipe(
        Effect.catchIf(
          (error) => error.missing,
          () => Effect.succeed(null),
        ),
        Effect.mapError(() => refuse("The Suite checkout contains an invalid submodule path.")),
      );
      if (location === null) continue;
      const empty = yield* Effect.gen(function* () {
        return (
          location.isDirectory() &&
          (yield* fs.realPath(submodule)) === submodule &&
          (yield* fs.readDirectory(submodule)).length === 0
        );
      }).pipe(Effect.orElseSucceed(() => false));
      if (!empty) {
        return yield* refuse("The Suite checkout contains a populated or replaced submodule.");
      }
    }
    const state = yield* readCheckout([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored",
      "--ignore-submodules=all",
    ]);
    if (state.stdoutTruncated || state.stdout !== "") {
      return yield* refuse("The orphaned Suite checkout is incomplete or modified.");
    }
    yield* markReady(false);
    return true;
  });
  // Creating the ref with its ownership record in Git lets a retry distinguish
  // a pre-checkout interruption from an unrelated branch at the same commit.
  const claimBranch = Effect.gen(function* () {
    const ref = `refs/heads/${branch}`;
    const symbolic = yield* execute({
      operation: "GitVcsDriver.SuiteWorktreeRecovery.verifyBranch",
      cwd,
      args: ["symbolic-ref", "--quiet", "--", ref],
      allowNonZeroExit: true,
    });
    const registrations = yield* execute({
      operation: "GitVcsDriver.SuiteWorktreeRecovery.verifyBranch",
      cwd,
      args: ["worktree", "list", "--porcelain", "-z"],
    });
    if (
      symbolic.exitCode !== 1 ||
      registrations.stdoutTruncated ||
      registrations.stdout
        .split("\0")
        .some((field) => field === `branch ${ref}` || field === `worktree ${worktreePath}`)
    ) {
      return yield* refuse("The Suite branch or checkout is already in use.");
    }
    const create = yield* execute({
      operation: "GitVcsDriver.SuiteWorktreeRecovery.claimBranch",
      cwd,
      args: [
        "update-ref",
        "--no-deref",
        "--create-reflog",
        "-m",
        lockReason,
        ref,
        reservation.commit,
        "0".repeat(reservation.commit.length),
      ],
      allowNonZeroExit: true,
    });
    if (create.exitCode === 0) return;
    const log = yield* execute({
      operation: "GitVcsDriver.SuiteWorktreeRecovery.verifyBranch",
      cwd,
      args: ["reflog", "show", "-2", "--format=%H%x00%gs", ref, "--"],
      allowNonZeroExit: true,
    });
    if (
      log.exitCode !== 0 ||
      log.stdoutTruncated ||
      log.stdout.trimEnd() !== `${reservation.commit}\0${lockReason}`
    ) {
      return yield* refuse("The Suite branch is unavailable or belongs to another checkout.");
    }
  });
  return { worktreePath, commit: reservation.commit, lockReason, markReady, recover, claimBranch };
});
