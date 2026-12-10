// @effect-diagnostics nodeBuiltinImport:off - publishing verified read-only directories requires POSIX filesystem operations.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { LinxSkillRef } from "@t3tools/contracts";

import { LinxSkillIntegrityError } from "../persistence/Errors.ts";

interface ProjectionFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly resourcePath: string;
}

interface ProjectionPackage {
  readonly ref: LinxSkillRef;
  readonly name: string;
  readonly entryPath: string;
  readonly files: ReadonlyArray<ProjectionFile>;
}

interface ProjectionInput {
  readonly root: string;
  readonly worktree: string;
  readonly assemblyHash: string;
  readonly packages: ReadonlyArray<ProjectionPackage>;
}

type DirectoryEntry = { readonly name: string; readonly file?: ProjectionFile };
type PackageLayout = ReadonlyMap<string, ReadonlyMap<string, DirectoryEntry>>;
type ResourceReader = (resourcePath: string, expectedBytes: number) => Promise<Uint8Array>;

const fs = NodeFS.promises;
const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const isDigest = (value: string) => /^[0-9a-f]{64}$/.test(value);
const isErrno = (cause: unknown, code: string) => (cause as NodeJS.ErrnoException)?.code === code;

const foldedName = (name: string) => name.toUpperCase().toLowerCase().normalize("NFC");

const checkComponent = (name: string) => {
  const stem = name.split(".")[0]?.trimEnd() ?? "";
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(stem);
  if (
    name === "" ||
    name.normalize("NFC") !== name ||
    /[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(name) ||
    /[. ]$/.test(name) ||
    reserved
  ) {
    throw new Error("Skill contains a name that cannot be projected safely.");
  }
};

const layoutFor = (skill: ProjectionPackage): PackageLayout => {
  if (skill.entryPath !== "SKILL.md" || !skill.files.some((file) => file.path === "SKILL.md")) {
    throw new Error("A projected skill requires a registered SKILL.md entry.");
  }
  const root = new Map<string, DirectoryEntry>();
  const layout = new Map([["", root]]);
  for (const file of skill.files) {
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || !isDigest(file.sha256)) {
      throw new Error("Skill file metadata is invalid.");
    }
    let directory = "";
    let entries = root;
    const segments = file.path.split("/");
    for (const [index, name] of segments.entries()) {
      checkComponent(name);
      const key = foldedName(name);
      const leaf = index === segments.length - 1;
      const existing = entries.get(key);
      if (existing !== undefined && (existing.name !== name || leaf || existing.file)) {
        throw new Error("Skill file paths collide in the projected package.");
      }
      if (leaf) {
        entries.set(key, { name, file });
        continue;
      }
      if (existing === undefined) entries.set(key, { name });
      directory = NodePath.join(directory, name);
      const next = layout.get(directory) ?? new Map<string, DirectoryEntry>();
      layout.set(directory, next);
      entries = next;
    }
  }
  return layout;
};

const canonicalPathMatches = async (path: string) =>
  (await fs.realpath(path)).normalize("NFC") === path.normalize("NFC");

const verifyDirectory = async (path: string, sealed: boolean) => {
  const stat = await fs.lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.geteuid?.() ||
    (stat.mode & (sealed ? 0o222 : 0o077)) !== 0 ||
    !(await canonicalPathMatches(path))
  ) {
    throw new Error("Skill projection directory failed verification.");
  }
};

const ensurePrivateDirectory = async (path: string) => {
  try {
    await fs.mkdir(path, { mode: 0o700 });
  } catch (cause) {
    if (!isErrno(cause, "EEXIST")) throw cause;
  }
  await verifyDirectory(path, false);
};

const contains = (root: string, candidate: string) => {
  const relative = NodePath.relative(foldedName(root), foldedName(candidate));
  return (
    relative === "" ||
    (!NodePath.isAbsolute(relative) && relative !== ".." && !relative.startsWith("../"))
  );
};

const exists = async (path: string) => {
  try {
    await fs.lstat(path);
    return true;
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) return false;
    throw cause;
  }
};

const verifyFile = async (path: string, file: ProjectionFile) => {
  const checked = await fs.lstat(path);
  const sameFile = (stat: NodeFS.Stats) =>
    stat.dev === checked.dev &&
    stat.ino === checked.ino &&
    stat.ctimeMs === checked.ctimeMs &&
    stat.mtimeMs === checked.mtimeMs &&
    stat.size === checked.size;
  if (
    !checked.isFile() ||
    checked.nlink !== 1 ||
    checked.uid !== process.geteuid?.() ||
    (checked.mode & 0o222) !== 0 ||
    checked.size !== file.bytes ||
    !(await canonicalPathMatches(path))
  ) {
    throw new Error("Projected skill file failed verification.");
  }

  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await fs.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!sameFile(await handle.stat())) throw new Error("Projected skill file changed.");
    const bytes = Buffer.alloc(file.bytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (
      offset !== file.bytes ||
      sha256(bytes.subarray(0, offset)) !== file.sha256 ||
      !sameFile(await handle.stat()) ||
      !sameFile(await fs.lstat(path))
    ) {
      throw new Error("Projected skill file changed.");
    }
  } finally {
    await handle.close();
  }
};

const verifyPackage = async (path: string, layout: PackageLayout) => {
  for (const [relative, entries] of layout) {
    const directory = NodePath.join(path, relative);
    await verifyDirectory(directory, true);
    const names = await fs.readdir(directory);
    const expectedNames = new Set([...entries.values()].map(({ name }) => name));
    if (
      names.length !== expectedNames.size ||
      names.some((name) => !expectedNames.delete(name.normalize("NFC")))
    ) {
      throw new Error("Projected skill contains unregistered entries.");
    }
    for (const { name, file } of entries.values()) {
      if (file !== undefined) await verifyFile(NodePath.join(directory, name), file);
    }
  }
};

const writePackage = async (
  stage: string,
  ref: LinxSkillRef,
  layout: PackageLayout,
  readResource: ResourceReader,
) => {
  const directories: string[] = [];
  for (const [relative, entries] of layout) {
    const directory = NodePath.join(stage, relative);
    if (relative !== "") await fs.mkdir(directory, { mode: 0o700 });
    directories.push(directory);
    for (const { name, file } of entries.values()) {
      if (file === undefined) continue;
      const bytes = await readResource(file.resourcePath, file.bytes).catch(() => {
        throw new LinxSkillIntegrityError(ref);
      });
      if (bytes.byteLength !== file.bytes || sha256(bytes) !== file.sha256) {
        throw new LinxSkillIntegrityError(ref);
      }
      await fs.writeFile(NodePath.join(directory, name), bytes, { mode: 0o444, flag: "wx" });
    }
  }
  for (const directory of directories.reverse()) await fs.chmod(directory, 0o555);
};

const removeStage = async (path: string) => {
  if (!(await exists(path))) return;
  const reset = async (directory: string): Promise<void> => {
    const stat = await fs.lstat(directory);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.geteuid?.() ||
      !(await canonicalPathMatches(directory))
    ) {
      throw new Error("Skill staging directory changed before cleanup.");
    }
    await fs.chmod(directory, 0o700);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await reset(NodePath.join(directory, entry.name));
    }
  };
  await reset(path);
  await fs.rm(path, { recursive: true, force: true });
};

const publish = async (
  parent: string,
  target: string,
  write: (stage: string) => Promise<void>,
  verify: (path: string) => Promise<void>,
) => {
  if (await exists(target)) {
    await verify(target);
    return;
  }
  const stage = await fs.mkdtemp(NodePath.join(parent, ".stage-"));
  try {
    await write(stage);
    await verify(stage);
    try {
      await fs.rename(stage, target);
    } catch (cause) {
      // macOS can report EACCES when the competing publication is already read-only.
      if (
        (!isErrno(cause, "EEXIST") && !isErrno(cause, "ENOTEMPTY") && !isErrno(cause, "EACCES")) ||
        !(await exists(target))
      ) {
        throw cause;
      }
      await verify(target);
    }
  } finally {
    await removeStage(stage);
  }
};

const verifyAssembly = async (path: string, links: ReadonlyMap<string, string>) => {
  await verifyDirectory(path, true);
  const names = await fs.readdir(path);
  if (names.length !== links.size) throw new Error("Skill projection has an unexpected link set.");
  const expected = new Map(links);
  for (const basename of names) {
    const name = basename.normalize("NFC");
    const target = expected.get(name);
    expected.delete(name);
    const link = NodePath.join(path, basename);
    if (
      target === undefined ||
      !(await fs.lstat(link)).isSymbolicLink() ||
      (await fs.readlink(link)) !== target ||
      (await fs.realpath(link)).normalize("NFC") !== target.normalize("NFC")
    ) {
      throw new Error("Skill projection link failed verification.");
    }
  }
};

/** The caller must provide a private store and a Harness without write access to it. */
export const prepareFrozenSkillProjection = async (
  input: ProjectionInput,
  readResource: ResourceReader,
): Promise<string> => {
  if (process.geteuid === undefined || NodeFS.constants.O_NOFOLLOW === undefined) {
    throw new Error("This platform cannot verify Skill projection directory links.");
  }
  if (
    !isDigest(input.assemblyHash) ||
    !NodePath.isAbsolute(input.root) ||
    !NodePath.isAbsolute(input.worktree)
  ) {
    throw new Error("Skill projection requires a digest and absolute directory paths.");
  }

  const requestedRoot = NodePath.resolve(input.root);
  const worktree = await fs.realpath(input.worktree);
  const parent = await fs.realpath(NodePath.dirname(requestedRoot));
  const root = NodePath.join(parent, NodePath.basename(requestedRoot));
  if (
    !(await fs.stat(worktree)).isDirectory() ||
    contains(worktree, root) ||
    contains(root, worktree)
  ) {
    throw new Error("Skill projection must be separate from the writable worktree.");
  }
  const names = new Set<string>();
  const packages = input.packages.map((skill) => {
    const { packageId, revision, contentHash } = skill.ref;
    checkComponent(skill.name);
    const folded = foldedName(skill.name);
    if (
      names.has(folded) ||
      !/^skill_[a-f0-9]{24}$/.test(packageId) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !isDigest(contentHash)
    ) {
      throw new Error("Skill projection contains a duplicate name or invalid package reference.");
    }
    names.add(folded);
    return {
      key: `${packageId}-${revision}-${contentHash}`,
      ref: skill.ref,
      name: skill.name,
      layout: layoutFor(skill),
    };
  });

  const parentStat = await fs.lstat(parent);
  if (
    !parentStat.isDirectory() ||
    parentStat.uid !== process.geteuid?.() ||
    (parentStat.mode & 0o022) !== 0
  ) {
    throw new Error("Skill projection requires a server-owned parent directory.");
  }
  await ensurePrivateDirectory(root);
  const packageRoot = NodePath.join(root, "packages");
  const assemblyRoot = NodePath.join(root, "assemblies");
  await ensurePrivateDirectory(packageRoot);
  await ensurePrivateDirectory(assemblyRoot);

  const links = new Map<string, string>();
  for (const { key, ref, name, layout } of packages) {
    const target = NodePath.join(packageRoot, key);
    await publish(
      packageRoot,
      target,
      (stage) => writePackage(stage, ref, layout, readResource),
      (path) => verifyPackage(path, layout),
    );
    links.set(name, target);
  }

  const view = NodePath.join(assemblyRoot, input.assemblyHash);
  if (links.size === 0) {
    // A rename can replace an empty destination. mkdir keeps the first publication.
    try {
      await fs.mkdir(view, { mode: 0o555 });
    } catch (cause) {
      if (!isErrno(cause, "EEXIST")) throw cause;
    }
    await verifyAssembly(view, links);
    return view;
  }

  await publish(
    assemblyRoot,
    view,
    async (stage) => {
      for (const [name, target] of links) {
        await fs.symlink(target, NodePath.join(stage, name), "dir");
      }
      await fs.chmod(stage, 0o555);
    },
    (path) => verifyAssembly(path, links),
  );
  return view;
};
