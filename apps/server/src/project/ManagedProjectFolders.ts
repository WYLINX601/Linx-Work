import {
  CommandId,
  GitCommandError,
  type GitManagerServiceError,
  ProjectId,
  type ProjectScript,
  type ThreadId,
  VcsProcessSpawnError,
} from "@t3tools/contracts";
import { foldLatinDiacritics, newProjectFolderName } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProjectService from "./ProjectService.ts";

export class ScratchUnavailableError extends Schema.TaggedError<ScratchUnavailableError>()(
  "ScratchUnavailableError",
  {
    baseDir: Schema.String,
    repositoryRoot: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.repositoryRoot === undefined) {
      return "Threads without a project are not available on this environment.";
    }
    return `Threads without a project are off because the T3 home ${this.baseDir} is inside the Git repository ${this.repositoryRoot}. If that repository was created by mistake, move ${this.repositoryRoot}/.git out of the way; otherwise point T3CODE_HOME (or --base-dir) at a folder outside it. Then restart T3 Code.`;
  }
}

export class ScratchFolderError extends Schema.TaggedError<ScratchFolderError>()(
  "ScratchFolderError",
  {
    folder: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the folder for threads without a project.";
  }
}

export class ScratchProjectError extends Schema.TaggedError<ScratchProjectError>()(
  "ScratchProjectError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the project for threads without a project.";
  }
}

/** Where No project threads keep their folders, whether or not this T3 home allows them. */
export const scratchFolderRoot = (baseDir: string, path: Path.Path) =>
  path.resolve(baseDir, "scratch");

export type ScratchError = ScratchUnavailableError | ScratchFolderError | ScratchProjectError;

const SuiteScratchDirectoryOwner = Schema.Struct({
  version: Schema.Literal(1),
  projectId: ProjectId,
  suiteContextId: Schema.String,
  threadId: Schema.String,
  commandId: Schema.String,
  directoryId: Schema.String,
  rootDevice: Schema.String,
  rootInode: Schema.String,
  device: Schema.String,
  inode: Schema.String,
  createdAt: Schema.String,
});
const decodeSuiteScratchDirectoryOwner = Schema.decodeUnknownOption(
  Schema.fromJsonString(SuiteScratchDirectoryOwner),
);
const encodeSuiteScratchDirectoryOwner = Schema.encodeSync(
  Schema.fromJsonString(SuiteScratchDirectoryOwner),
);

// The spawner checks cwd before spawning, so NotFound from spawn itself means a missing executable.
const isMissingExecutable = (cause: unknown) =>
  PlatformError.isPlatformError(cause) &&
  cause.reason._tag === "NotFound" &&
  cause.reason.method === "spawn";

const isGitCommandError = Schema.is(GitCommandError);

export class NamedProjectFolderError extends Schema.TaggedError<NamedProjectFolderError>()(
  "NamedProjectFolderError",
  {
    folder: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return isGitCommandError(this.cause) && isMissingExecutable(this.cause.cause)
      ? "Git isn't installed on this machine. Install Git to create a project."
      : "Failed to create the project folder.";
  }
}

export class NamedProjectCreateError extends Schema.TaggedError<NamedProjectCreateError>()(
  "NamedProjectCreateError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create the project.";
  }
}

export type NamedProjectError = NamedProjectFolderError | NamedProjectCreateError;

export class ManagedProjectFolders extends Context.Service<
  ManagedProjectFolders,
  {
    readonly scratchRoot: Effect.Effect<Option.Option<string>>;
    /** Like scratchRoot, but waits out failed Git checks until Git answers. */
    readonly settledScratchRoot: Effect.Effect<Option.Option<string>>;
    readonly ensureScratchProject: Effect.Effect<{ readonly projectId: ProjectId }, ScratchError>;
    readonly isScratchProject: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly suiteScratchRoot: Effect.Effect<Option.Option<string>>;
    readonly suiteScratchFolderForThread: (input: {
      readonly projectId: ProjectId;
      readonly suiteContextId: string;
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
    }) => Effect.Effect<Option.Option<string>, ScratchFolderError>;
    readonly isSuiteScratchThreadFolder: (
      threadId: ThreadId,
      folder: string,
    ) => Effect.Effect<boolean>;
    /** Removes a released Suite Scratch directory after rechecking its owner and root identity. */
    readonly reclaimSuiteScratchFolder: (input: {
      readonly folder: string;
      readonly projectId: ProjectId;
      readonly suiteContextId: string;
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
    }) => Effect.Effect<"reclaimed" | "missing" | "unverified", never>;
    readonly folderForThread: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<Option.Option<string>, ScratchFolderError>;
    readonly namedProjectsRoot: string;
    /** Removes failed/cancelled creations' folders only while no project owns them. */
    readonly createNamedProject: (input: {
      readonly name: string;
      readonly scripts?: readonly ProjectScript[];
    }) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspaceRoot: string;
        readonly commitError?: string;
      },
      NamedProjectError
    >;
  }
>()("t3/project/ManagedProjectFolders") {}

const folderWords = (text: string) =>
  foldLatinDiacritics(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 5)
    .join("-")
    .slice(0, 48)
    .replace(/-+$/, "");

const ICON_BACKGROUNDS = [
  "#dc2626",
  "#ea580c",
  "#d97706",
  "#16a34a",
  "#059669",
  "#0d9488",
  "#0891b2",
  "#0284c7",
  "#2563eb",
  "#4f46e5",
  "#7c3aed",
  "#9333ea",
  "#c026d3",
  "#db2777",
  "#e11d48",
] as const;

const MAX_NAMED_FOLDER_ATTEMPTS = 100;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// ProjectFaviconResolver finds assets/icon.svg on every clone.
function namedProjectIconSvg(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const initials =
    words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] ?? "")
      .join("")
      .toUpperCase() ||
    Array.from(name.trim())[0] ||
    "?";
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  const background = ICON_BACKGROUNDS[hash % ICON_BACKGROUNDS.length];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`,
    `  <rect width="64" height="64" rx="14" fill="${background}"/>`,
    `  <text x="32" y="32" dy="0.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="${initials.length > 1 ? 26 : 32}" font-weight="600" fill="#ffffff">${escapeXml(initials)}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}

function namedProjectReadme(name: string): string {
  return [
    `<img src="assets/icon.svg" width="64" height="64" alt="">`,
    "",
    `# ${name}`,
    "",
    "Created in [T3 Code](https://t3.codes).",
    "",
  ].join("\n");
}

function describeCommitFailure(stderr: string): string {
  if (/identity unknown|tell me who you are|no (name|email) was given/i.test(stderr)) {
    return "Git has no name or email on this machine. Set user.name and user.email, then commit.";
  }
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "Git could not make the first commit.";
}

const settledProbeRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

const isVcsProcessSpawnError = Schema.is(VcsProcessSpawnError);

const isGitMissing = (error: GitManagerServiceError) =>
  error._tag === "GitManagerError" &&
  isVcsProcessSpawnError(error.cause) &&
  PlatformError.isPlatformError(error.cause.cause) &&
  error.cause.cause.reason._tag === "NotFound";

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;

  // Non-recursive mkdir atomically claims a name; racers move on after AlreadyExists.
  const claimFreeFolder = Effect.fnUntraced(function* <E>(
    folderFor: (attempt: number) => Effect.Effect<Option.Option<string>, E>,
    onError: (folder: string, cause: PlatformError.PlatformError) => E,
  ) {
    for (let attempt = 1; ; attempt++) {
      const folder = yield* folderFor(attempt);
      if (Option.isNone(folder)) return folder;
      const claimed = yield* fileSystem.makeDirectory(folder.value).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
        Effect.mapError((cause) => onError(folder.value, cause)),
      );
      if (claimed) return folder;
    }
  });

  // Scratch inside a checkout would inherit its git status and checkpoints; require a data dir outside work trees.
  const [probe, invalidate] = yield* Effect.cachedInvalidateWithTTL(
    gitWorkflow.repositoryRoot(config.baseDir).pipe(
      Effect.catchIf(isGitMissing, () => Effect.succeed(null)),
      Effect.flatMap(
        (repositoryRoot): Effect.Effect<Result.Result<string, ScratchUnavailableError>> => {
          if (repositoryRoot === null) {
            return Effect.succeed(Result.succeed(scratchFolderRoot(config.baseDir, path)));
          }
          const unavailable = new ScratchUnavailableError({
            baseDir: config.baseDir,
            repositoryRoot,
          });
          return Effect.logWarning(unavailable.message).pipe(Effect.as(Result.fail(unavailable)));
        },
      ),
    ),
    // A failed git check (say, a timeout on a busy machine) is not an answer; ask again next time.
    Exit.match({ onSuccess: () => Duration.infinity, onFailure: () => Duration.zero }),
  );
  const scratchProbe = probe.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.succeed(Result.fail(new ScratchUnavailableError({ baseDir: config.baseDir }))),
    ),
    Effect.onInterrupt(() => invalidate),
  );
  interface WorkspaceRootIdentity {
    readonly requested: string;
    readonly canonical: string;
    readonly device: bigint | null;
    readonly inode: bigint | null;
  }

  const workspaceRootIdentity = Effect.fn("ManagedProjectFolders.workspaceRootIdentity")(function* (
    root: string,
  ) {
    const requested = path.resolve(root);
    const canonical = yield* fileSystem
      .realPath(requested)
      .pipe(Effect.orElseSucceed(() => requested));
    const info = yield* fileSystem.stat(requested).pipe(Effect.option);
    return {
      requested,
      canonical,
      device: Option.isSome(info) ? info.value.dev : null,
      inode: Option.isSome(info) ? Option.getOrNull(info.value.ino) : null,
    };
  });

  const sameWorkspaceRoot = (left: WorkspaceRootIdentity, right: WorkspaceRootIdentity) =>
    left.canonical === right.canonical ||
    (left.device !== null &&
      right.device === left.device &&
      left.inode !== null &&
      right.inode === left.inode);

  const locateScratchProject = Effect.fn("ManagedProjectFolders.locateScratchProject")(function* (
    root: string,
  ) {
    const candidate = yield* workspaceRootIdentity(root);
    const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => null));
    if (shells === null) return { _tag: "conflict" } as const;
    const matches: Array<{ readonly root: string; readonly projectId: ProjectId }> = [];
    for (const project of shells) {
      const persisted = yield* workspaceRootIdentity(project.workspaceRoot);
      if (sameWorkspaceRoot(candidate, persisted)) {
        matches.push({ root: project.workspaceRoot, projectId: project.id });
      }
    }
    if (matches.length === 0) return { _tag: "none" } as const;
    if (matches.length > 1) return { _tag: "conflict" } as const;
    return { _tag: "one", ...matches[0]! } as const;
  });

  const scratchProjectRoot = (root: string) =>
    locateScratchProject(root).pipe(
      Effect.map((located) =>
        located._tag === "one"
          ? Option.some(located.root)
          : located._tag === "none"
            ? Option.some(root)
            : Option.none<string>(),
      ),
      Effect.orElseSucceed(() => Option.some(root)),
    );
  const rootFromProbe = (probed: Result.Result<string, ScratchUnavailableError>) =>
    Result.isSuccess(probed) ? scratchProjectRoot(probed.success) : Effect.succeedNone;
  const scratchRoot = scratchProbe.pipe(Effect.flatMap(rootFromProbe));
  const settledScratchRoot = probe.pipe(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- the scratch folder can appear at any time; backs off to a minute until the scope closes
    Effect.retry({ schedule: settledProbeRetry }),
    Effect.orElseSucceed(() =>
      Result.fail(new ScratchUnavailableError({ baseDir: config.baseDir })),
    ),
    Effect.onInterrupt(() => invalidate),
    Effect.flatMap(rootFromProbe),
  );

  const makeScratchFolder = (folder: string) =>
    fileSystem
      .makeDirectory(folder, { recursive: true })
      .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));

  const ensureScratchProject: ManagedProjectFolders["Service"]["ensureScratchProject"] = Effect.gen(
    function* () {
      const probedRoot = yield* scratchProbe.pipe(Effect.flatMap(Effect.fromResult));
      yield* makeScratchFolder(probedRoot);
      const located = yield* locateScratchProject(probedRoot);
      if (located._tag === "conflict") {
        return yield* new ScratchProjectError({
          workspaceRoot: probedRoot,
          cause: "More than one project claims the No project folder.",
        });
      }
      if (located._tag === "one") {
        return { projectId: located.projectId };
      }
      const workspaceRoot = probedRoot;
      const id = yield* random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })));
      const bootstrapped = yield* projects
        .bootstrap({
          commandId: CommandId.make(`scratch-project:${id}`),
          projectId: ProjectId.make(id),
          title: "No project",
          workspaceRoot,
        })
        .pipe(
          // bootstrap reads before locking; racing creates return the winner in a conflict.
          Effect.catchTags({
            ProjectConflictError: (conflict) =>
              Effect.succeed({
                project: { id: conflict.conflictingProjectId },
                created: false,
              }),
          }),
          Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })),
        );
      if (bootstrapped.created) {
        // Set once at create, so a user's own icon choice is never overwritten.
        yield* projects
          .update({
            commandId: CommandId.make(`scratch-project-icon:${id}`),
            projectId: bootstrapped.project.id,
            projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
          })
          .pipe(Effect.mapError((cause) => new ScratchProjectError({ workspaceRoot, cause })));
      }
      return { projectId: bootstrapped.project.id };
    },
  );

  const isScratchRoot = Effect.fn("ManagedProjectFolders.isScratchRoot")(
    function* (projectId: ProjectId, root: string) {
      const project = yield* projects.getById(projectId);
      if (Option.isNone(project)) return false;
      const [expected, actual] = yield* Effect.all([
        workspaceRootIdentity(project.value.workspaceRoot),
        workspaceRootIdentity(root),
      ]);
      return sameWorkspaceRoot(expected, actual);
    },
    Effect.orElseSucceed(() => false),
  );

  const isScratchProject: ManagedProjectFolders["Service"]["isScratchProject"] = (projectId) =>
    scratchRoot.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: (root) => isScratchRoot(projectId, root),
        }),
      ),
    );

  const suiteScratchRoot = scratchProbe.pipe(
    Effect.flatMap((probed) =>
      Result.isSuccess(probed)
        ? Effect.gen(function* () {
            const baseDir = yield* fileSystem
              .realPath(path.resolve(config.baseDir))
              .pipe(Effect.orElseSucceed(() => path.resolve(config.baseDir)));
            const requested = path.join(baseDir, "suite-scratch");
            const info = yield* fileSystem.lstat(requested).pipe(Effect.option);
            if (Option.isSome(info) && info.value.type !== "Directory") return Option.none();
            const canonical = yield* fileSystem
              .realPath(requested)
              .pipe(Effect.orElseSucceed(() => requested));
            return Option.some(canonical);
          })
        : Effect.succeedNone,
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  const pathSegment = (value: string) => {
    const cleaned = value.replaceAll(/[^a-zA-Z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "");
    let hash = 2166136261;
    for (const char of value) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619) >>> 0;
    return `${cleaned.slice(0, 48) || "suite"}-${hash.toString(16).padStart(8, "0")}`;
  };

  const directoryIdentity = Effect.fn("ManagedProjectFolders.directoryIdentity")(function* (
    folder: string,
  ) {
    const info = yield* fileSystem.lstat(folder).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") return null;
    const inode = Option.getOrNull(info.value.ino);
    if (inode === null) return null;
    return { device: info.value.dev.toString(), inode: inode.toString() };
  });

  const readSuiteScratchOwner = Effect.fn("ManagedProjectFolders.readSuiteScratchOwner")(function* (
    folder: string,
  ) {
    const raw = yield* fileSystem
      .readFileString(path.join(folder, ".t3-suite-owner.json"))
      .pipe(Effect.option);
    if (Option.isNone(raw)) return null;
    return Option.getOrNull(decodeSuiteScratchDirectoryOwner(raw.value));
  });

  const verifySuiteScratchFolder = Effect.fn("ManagedProjectFolders.verifySuiteScratchFolder")(
    function* (input: {
      readonly folder: string;
      readonly projectId: ProjectId;
      readonly suiteContextId: string;
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
    }) {
      const owner = yield* readSuiteScratchOwner(input.folder);
      const identity = yield* directoryIdentity(input.folder);
      const root = yield* suiteScratchRoot;
      const rootIdentity = Option.isSome(root) ? yield* directoryIdentity(root.value) : null;
      if (
        owner === null ||
        identity === null ||
        rootIdentity === null ||
        owner.version !== 1 ||
        owner.projectId !== input.projectId ||
        owner.suiteContextId !== input.suiteContextId ||
        owner.threadId !== input.threadId ||
        owner.commandId !== input.commandId ||
        owner.rootDevice !== rootIdentity.device ||
        owner.rootInode !== rootIdentity.inode ||
        owner.device !== identity.device ||
        owner.inode !== identity.inode
      ) {
        return null;
      }
      return owner;
    },
  );

  const suiteScratchFolderForThread = Effect.fn(
    "ManagedProjectFolders.suiteScratchFolderForThread",
  )(function* (input: {
    readonly projectId: ProjectId;
    readonly suiteContextId: string;
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
  }) {
    const root = yield* suiteScratchRoot;
    if (Option.isNone(root) || !(yield* isScratchProject(input.projectId))) {
      return Option.none();
    }
    yield* fileSystem
      .makeDirectory(root.value, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder: root.value, cause })));
    const rootIdentity = yield* directoryIdentity(root.value);
    const canonicalRoot = yield* fileSystem
      .realPath(root.value)
      .pipe(Effect.orElseSucceed(() => root.value));
    if (rootIdentity === null) {
      return yield* new ScratchFolderError({
        folder: root.value,
        cause: "The Suite Scratch root identity could not be verified.",
      });
    }
    const contextFolder = path.join(canonicalRoot, pathSegment(input.suiteContextId));
    const folder = path.join(contextFolder, pathSegment(input.threadId));
    yield* fileSystem
      .makeDirectory(contextFolder, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder: contextFolder, cause })));
    const contextIdentity = yield* directoryIdentity(contextFolder);
    const canonicalContext = yield* fileSystem
      .realPath(contextFolder)
      .pipe(Effect.orElseSucceed(() => contextFolder));
    if (
      contextIdentity === null ||
      canonicalContext !== contextFolder ||
      path.dirname(canonicalContext) !== canonicalRoot
    ) {
      return yield* new ScratchFolderError({
        folder: contextFolder,
        cause: "The Suite Scratch context folder is not a managed directory.",
      });
    }
    const existing = yield* directoryIdentity(folder);
    if (existing !== null) {
      const owner = yield* verifySuiteScratchFolder({ ...input, folder });
      if (owner === null) {
        return yield* new ScratchFolderError({
          folder,
          cause: "The Suite Scratch folder has no matching ownership record.",
        });
      }
      return Option.some(folder);
    }
    const created = yield* fileSystem.makeDirectory(folder, { mode: 0o700 }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.succeed(false),
      ),
      Effect.mapError((cause) => new ScratchFolderError({ folder, cause })),
    );
    if (!created) {
      const owner = yield* verifySuiteScratchFolder({ ...input, folder });
      if (owner === null) {
        return yield* new ScratchFolderError({
          folder,
          cause: "The Suite Scratch folder was claimed without a matching owner.",
        });
      }
      return Option.some(folder);
    }
    const writeOwner = Effect.gen(function* () {
      const identity = yield* directoryIdentity(folder);
      if (identity === null) {
        return yield* new ScratchFolderError({
          folder,
          cause: "The Suite Scratch folder identity could not be read.",
        });
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      const directoryId = yield* random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));
      const owner = {
        version: 1 as const,
        projectId: input.projectId,
        suiteContextId: input.suiteContextId,
        threadId: input.threadId,
        commandId: input.commandId,
        directoryId,
        rootDevice: rootIdentity.device,
        rootInode: rootIdentity.inode,
        device: identity.device,
        inode: identity.inode,
        createdAt: now,
      };
      const temp = path.join(folder, `.t3-suite-owner-${directoryId}.tmp`);
      yield* fileSystem
        .writeFileString(temp, `${encodeSuiteScratchDirectoryOwner(owner)}\n`, {
          mode: 0o600,
        })
        .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));
      yield* fileSystem
        .rename(temp, path.join(folder, ".t3-suite-owner.json"))
        .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));
      yield* fileSystem
        .chmod(folder, 0o700)
        .pipe(Effect.mapError((cause) => new ScratchFolderError({ folder, cause })));
    });
    yield* writeOwner.pipe(
      Effect.onError(() =>
        // An incomplete ownership record is never adopted; remove only the folder this call created.
        fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore),
      ),
    );
    return Option.some(folder);
  });

  const isSuiteScratchThreadFolder = Effect.fn("ManagedProjectFolders.isSuiteScratchThreadFolder")(
    function* (threadId: ThreadId, folder: string) {
      const root = yield* suiteScratchRoot;
      if (Option.isNone(root)) return false;
      const resolved = path.resolve(folder);
      const relative = path.relative(root.value, resolved);
      if (
        relative === "" ||
        path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(".." + path.sep)
      ) {
        return false;
      }
      const owner = yield* readSuiteScratchOwner(resolved);
      const identity = yield* directoryIdentity(resolved);
      const rootIdentity = yield* directoryIdentity(root.value);
      return (
        owner !== null &&
        identity !== null &&
        rootIdentity !== null &&
        owner.threadId === threadId &&
        owner.rootDevice === rootIdentity.device &&
        owner.rootInode === rootIdentity.inode &&
        owner.device === identity.device &&
        owner.inode === identity.inode
      );
    },
  );

  const reclaimSuiteScratchFolder = Effect.fn("ManagedProjectFolders.reclaimSuiteScratchFolder")(
    function* (input: {
      readonly folder: string;
      readonly projectId: ProjectId;
      readonly suiteContextId: string;
      readonly threadId: ThreadId;
      readonly commandId: CommandId;
    }) {
      const root = yield* suiteScratchRoot;
      if (Option.isNone(root)) return "unverified" as const;
      const resolved = path.resolve(input.folder);
      const relative = path.relative(root.value, resolved);
      if (
        relative === "" ||
        path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(".." + path.sep) ||
        relative.split(path.sep).length !== 2
      ) {
        return "unverified" as const;
      }
      if (!(yield* fileSystem.exists(resolved).pipe(Effect.orElseSucceed(() => false)))) {
        return "missing" as const;
      }
      const owner = yield* verifySuiteScratchFolder({ ...input, folder: resolved });
      if (owner === null) return "unverified" as const;
      yield* fileSystem.remove(resolved, { recursive: true }).pipe(Effect.ignore);
      const removed = !(yield* fileSystem.exists(resolved).pipe(Effect.orElseSucceed(() => true)));
      if (!removed) return "unverified" as const;
      const contextFolder = path.dirname(resolved);
      const remaining = yield* fileSystem
        .readDirectory(contextFolder)
        .pipe(Effect.orElseSucceed(() => ["sentinel"]));
      if (remaining.length === 0) yield* fileSystem.remove(contextFolder).pipe(Effect.ignore);
      return "reclaimed" as const;
    },
  );

  const folderForThread: ManagedProjectFolders["Service"]["folderForThread"] = Effect.fn(
    "ManagedProjectFolders.folderForThread",
  )(function* (input) {
    const root = yield* scratchRoot;
    if (Option.isNone(root)) return Option.none();
    if (!(yield* isScratchRoot(input.projectId, root.value))) return Option.none();
    const date = DateTime.formatIso(yield* DateTime.now).slice(0, 10);
    const words = folderWords(input.text);
    const id = input.threadId.toLowerCase().replace(/[^a-z0-9]/g, "");
    const folderFor = (idPart: string) =>
      path.join(root.value, [date, words, idPart].filter(Boolean).join("-"));
    yield* makeScratchFolder(root.value);
    const fullFolder = folderFor(id);
    return yield* claimFreeFolder(
      (attempt) =>
        attempt === 1
          ? Effect.succeedSome(folderFor(id.slice(-8)))
          : attempt === 2
            ? Effect.succeedSome(fullFolder)
            : random.uuidV4().pipe(
                Effect.map((uuid) => Option.some(`${fullFolder}-${uuid.slice(0, 8)}`)),
                Effect.mapError((cause) => new ScratchFolderError({ folder: fullFolder, cause })),
              ),
      (folder, cause) => new ScratchFolderError({ folder, cause }),
    );
  });

  const namedProjectsRoot = path.resolve(config.baseDir, "projects");

  const claimNamedFolder = Effect.fn("ManagedProjectFolders.claimNamedFolder")(function* (
    name: string,
  ) {
    yield* fileSystem
      .makeDirectory(namedProjectsRoot, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new NamedProjectFolderError({ folder: namedProjectsRoot, cause }),
        ),
      );
    const folderName = newProjectFolderName(name);
    const claimed = yield* claimFreeFolder(
      (attempt) =>
        Effect.succeed(
          attempt > MAX_NAMED_FOLDER_ATTEMPTS
            ? Option.none()
            : Option.some(
                path.join(
                  namedProjectsRoot,
                  attempt === 1 ? folderName : `${folderName}-${attempt}`,
                ),
              ),
        ),
      (folder, cause) => new NamedProjectFolderError({ folder, cause }),
    );
    if (Option.isSome(claimed)) return claimed.value;
    return yield* new NamedProjectFolderError({
      folder: path.join(namedProjectsRoot, folderName),
      cause: `Every folder name for "${folderName}" is taken.`,
    });
  });

  const scaffoldRepository = Effect.fn("ManagedProjectFolders.scaffoldRepository")(function* (
    cwd: string,
    name: string,
  ) {
    const branch =
      (yield* git
        .readConfigValue(cwd, "init.defaultBranch")
        .pipe(Effect.orElseSucceed(() => null))) ?? "main";
    yield* git.execute({
      operation: "ManagedProjectFolders.init",
      cwd,
      args: ["init", `--initial-branch=${branch}`],
      timeoutMs: 10_000,
    });
    yield* fileSystem.writeFileString(path.join(cwd, "README.md"), namedProjectReadme(name));
    yield* fileSystem.makeDirectory(path.join(cwd, "assets"));
    yield* fileSystem.writeFileString(
      path.join(cwd, "assets", "icon.svg"),
      namedProjectIconSvg(name),
    );
    // Force explicit filenames so global ignore rules cannot drop them, and keep
    // core.safecrlf=true from refusing the LF files under CRLF conversion.
    yield* git.execute({
      operation: "ManagedProjectFolders.add",
      cwd,
      args: ["-c", "core.safecrlf=false", "add", "--force", "--", "README.md", "assets/icon.svg"],
      timeoutMs: 10_000,
    });
    return yield* git
      .execute({
        operation: "ManagedProjectFolders.commit",
        cwd,
        args: ["commit", "--message", "Initial commit"],
        allowNonZeroExit: true,
        timeoutMs: 30_000,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? undefined : describeCommitFailure(result.stderr),
        ),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
  });

  const createNamedProject: ManagedProjectFolders["Service"]["createNamedProject"] = Effect.fn(
    "ManagedProjectFolders.createNamedProject",
  )(function* (input) {
    const workspaceRoot = yield* claimNamedFolder(input.name);
    const removeFolder = fileSystem
      .remove(workspaceRoot, { recursive: true })
      .pipe(Effect.ignoreCause);
    const prepared = yield* Effect.all([
      scaffoldRepository(workspaceRoot, input.name).pipe(
        Effect.mapError((cause) => new NamedProjectFolderError({ folder: workspaceRoot, cause })),
      ),
      random
        .uuidV4()
        .pipe(Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause }))),
    ]).pipe(Effect.onError(() => removeFolder));
    const [commitError, id] = prepared;
    const project = yield* projects
      .create({
        commandId: CommandId.make(`named-project:${id}`),
        projectId: ProjectId.make(id),
        title: input.name,
        workspaceRoot,
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
      })
      .pipe(
        // Re-check ownership (deleted projects included) before removing the folder; interruption after commit can leave an owner.
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ||
          Option.exists(
            Cause.findErrorOption(exit.cause),
            (error) => error._tag === "ProjectConflictError",
          )
            ? Effect.void
            : projects.getByWorkspaceRoot(workspaceRoot, { includeDeleted: true }).pipe(
                Effect.flatMap((owner) => (Option.isNone(owner) ? removeFolder : Effect.void)),
                Effect.ignoreCause,
              ),
        ),
        Effect.mapError((cause) => new NamedProjectCreateError({ workspaceRoot, cause })),
      );
    return {
      projectId: project.id,
      workspaceRoot,
      ...(commitError === undefined ? {} : { commitError }),
    };
  });

  return ManagedProjectFolders.of({
    scratchRoot,
    settledScratchRoot,
    ensureScratchProject,
    isScratchProject,
    suiteScratchRoot,
    suiteScratchFolderForThread,
    reclaimSuiteScratchFolder,
    isSuiteScratchThreadFolder,
    folderForThread,
    namedProjectsRoot,
    createNamedProject,
  });
});

export const layer = Layer.effect(ManagedProjectFolders, make);
