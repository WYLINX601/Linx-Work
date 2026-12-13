// @effect-diagnostics nodeBuiltinImport:off - exercises POSIX symlink publication on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { projectFrozenSkills, frozenRefKey } from "../suite/FrozenSkillProjection.ts";
import { prepareFrozenSkillProjection } from "./FrozenSkillProjection.ts";

type Input = Parameters<typeof prepareFrozenSkillProjection>[0];
const temporaryDirectories: string[] = [];

const fixture = async () => {
  const temporary = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "skill-projection-"));
  temporaryDirectories.push(temporary);
  const parent = await NodeFSP.realpath(temporary);
  const root = NodePath.join(parent, "store");
  const worktree = NodePath.join(parent, "worktree");
  await NodeFSP.mkdir(worktree);
  const resources = new Map([
    ["entry", Buffer.from("# Approved skill\n")],
    ["note", Buffer.from("Registered note")],
  ]);
  const files = [...resources].map(([resourcePath, bytes]) => ({
    path: resourcePath === "entry" ? "SKILL.md" : "references/note.md",
    bytes: bytes.byteLength,
    sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    resourcePath,
  }));
  const skill = {
    ref: { packageId: `skill_${"1".repeat(24)}`, revision: 2, contentHash: "2".repeat(64) },
    name: "Reviewer",
    entryPath: "SKILL.md",
    files,
  };
  const input: Input = { root, worktree, assemblyHash: "3".repeat(64), packages: [skill] };
  const readResource = async (path: string) => {
    const bytes = resources.get(path);
    if (bytes === undefined) throw new Error("Unknown resource");
    return bytes;
  };
  return { input, skill, readResource };
};

const allowCleanup = async (path: string) => {
  await NodeFSP.chmod(path, 0o700);
  for (const entry of await NodeFSP.readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await allowCleanup(NodePath.join(path, entry.name));
  }
};

afterEach(async () => {
  for (const path of temporaryDirectories.splice(0)) {
    await allowCleanup(path);
    await NodeFSP.rm(path, { recursive: true, force: true });
  }
});

describe.skipIf(process.geteuid === undefined)("Frozen Skill projection", () => {
  it("publishes a link-only assembly, reuses exact immutable packages, and cleans concurrent stages", async () => {
    const { input, skill, readResource } = await fixture();
    const [view, concurrentView] = await Promise.all([
      prepareFrozenSkillProjection(input, readResource),
      prepareFrozenSkillProjection(input, readResource),
    ]);
    expect(concurrentView).toBe(view);
    expect(await NodeFSP.readdir(view)).toEqual([skill.name]);
    const link = NodePath.join(view, skill.name);
    expect((await NodeFSP.lstat(link)).isSymbolicLink()).toBe(true);
    const target = await NodeFSP.realpath(link);
    expect(NodePath.dirname(target)).toBe(NodePath.join(input.root, "packages"));
    expect((await NodeFSP.stat(view)).mode & 0o222).toBe(0);
    expect((await NodeFSP.stat(target)).mode & 0o222).toBe(0);
    const entry = NodePath.join(target, "SKILL.md");
    expect((await NodeFSP.stat(entry)).mode & 0o222).toBe(0);
    expect(await NodeFSP.readFile(entry, "utf8")).toBe("# Approved skill\n");
    expect(await NodeFSP.readFile(NodePath.join(link, "references/note.md"), "utf8")).toBe(
      "Registered note",
    );

    const otherView = await prepareFrozenSkillProjection(
      { ...input, assemblyHash: "4".repeat(64) },
      async () => {
        throw new Error("An exact verified package should be reused");
      },
    );
    expect(await NodeFSP.realpath(NodePath.join(otherView, skill.name))).toBe(target);
    expect(await NodeFSP.readdir(NodePath.join(input.root, "packages"))).toEqual([
      NodePath.basename(target),
    ]);
    expect((await NodeFSP.readdir(NodePath.dirname(view))).sort()).toEqual([
      NodePath.basename(view),
      NodePath.basename(otherView),
    ]);
  });

  it("publishes an empty assembly without replacing an existing winner", async () => {
    const { input, readResource } = await fixture();
    const empty = { ...input, packages: [] };
    const view = await prepareFrozenSkillProjection(empty, readResource);
    const first = await NodeFSP.stat(view);
    expect(await prepareFrozenSkillProjection(empty, readResource)).toBe(view);
    expect((await NodeFSP.stat(view)).ino).toBe(first.ino);
    expect(await NodeFSP.readdir(view)).toEqual([]);
  });

  it.each(["CON", "lpt².txt", "..", "A.", "A ", "C:Drive", "\\\\unc\\share", "a/b", "e\u0301"])(
    "rejects unsafe logical name %s",
    async (name) => {
      const { input, skill, readResource } = await fixture();
      await expect(
        prepareFrozenSkillProjection({ ...input, packages: [{ ...skill, name }] }, readResource),
      ).rejects.toThrow("cannot be projected safely");
    },
  );

  it("rejects folded logical name collisions and noncanonical legacy entries", async () => {
    const { input, skill, readResource } = await fixture();
    await expect(
      prepareFrozenSkillProjection(
        { ...input, packages: [skill, { ...skill, name: skill.name.toUpperCase() }] },
        readResource,
      ),
    ).rejects.toThrow("duplicate name");
    await expect(
      prepareFrozenSkillProjection(
        { ...input, packages: [{ ...skill, entryPath: "references/note.md" }] },
        readResource,
      ),
    ).rejects.toThrow("SKILL.md entry");
  });

  it("rejects unsafe file paths and case collisions in any directory component", async () => {
    const { input, skill, readResource } = await fixture();
    const file = skill.files[0]!;
    for (const path of ["outside/../payload", "references/Con.txt", "references/new."]) {
      await expect(
        prepareFrozenSkillProjection(
          { ...input, packages: [{ ...skill, files: [...skill.files, { ...file, path }] }] },
          readResource,
        ),
      ).rejects.toThrow("cannot be projected safely");
    }
    await expect(
      prepareFrozenSkillProjection(
        {
          ...input,
          packages: [
            { ...skill, files: [...skill.files, { ...file, path: "References/other.md" }] },
          ],
        },
        readResource,
      ),
    ).rejects.toThrow("paths collide");
  });

  it("rejects a projection root inside the writable worktree or with a symlink at its root", async () => {
    const { input, readResource } = await fixture();
    await expect(
      prepareFrozenSkillProjection(
        { ...input, root: NodePath.join(input.worktree, "view") },
        readResource,
      ),
    ).rejects.toThrow("separate from the writable worktree");
    await NodeFSP.symlink(input.worktree, input.root, "dir");
    await expect(prepareFrozenSkillProjection(input, readResource)).rejects.toThrow(
      "directory failed verification",
    );
  });

  it("rejects a replaced outer link on reuse even when it points at a copy of the approved entry", async () => {
    const { input, skill, readResource } = await fixture();
    const view = await prepareFrozenSkillProjection(input, readResource);
    const link = NodePath.join(view, skill.name);
    await NodeFSP.copyFile(
      NodePath.join(link, "SKILL.md"),
      NodePath.join(input.worktree, "SKILL.md"),
    );
    await NodeFSP.chmod(view, 0o755);
    await NodeFSP.unlink(link);
    await NodeFSP.symlink(input.worktree, link, "dir");
    await NodeFSP.chmod(view, 0o555);
    await expect(prepareFrozenSkillProjection(input, readResource)).rejects.toThrow(
      "projection link failed verification",
    );
  });

  it("rejects a registered file replaced by a symlink inside the package", async () => {
    const { input, skill, readResource } = await fixture();
    const view = await prepareFrozenSkillProjection(input, readResource);
    const packagePath = await NodeFSP.realpath(NodePath.join(view, skill.name));
    const entry = NodePath.join(packagePath, "SKILL.md");
    const copy = NodePath.join(input.worktree, "SKILL.md");
    await NodeFSP.copyFile(entry, copy);
    await NodeFSP.chmod(packagePath, 0o755);
    await NodeFSP.unlink(entry);
    await NodeFSP.symlink(copy, entry);
    await NodeFSP.chmod(packagePath, 0o555);
    await expect(prepareFrozenSkillProjection(input, readResource)).rejects.toThrow(
      "file failed verification",
    );
  });

  it("revalidates cached package content even when the file size and permissions match", async () => {
    const { input, skill, readResource } = await fixture();
    const view = await prepareFrozenSkillProjection(input, readResource);
    const entry = NodePath.join(view, skill.name, "SKILL.md");
    await NodeFSP.chmod(entry, 0o644);
    await NodeFSP.writeFile(entry, Buffer.alloc(skill.files[0]!.bytes, 42));
    await NodeFSP.chmod(entry, 0o444);
    await expect(prepareFrozenSkillProjection(input, readResource)).rejects.toThrow("file changed");
  });

  it("rejects changed resource bytes and cleans an unpublished package", async () => {
    const { input } = await fixture();
    await expect(
      prepareFrozenSkillProjection(input, async () => Buffer.from("unregistered content")),
    ).rejects.toMatchObject({ _tag: "LinxSkillIntegrityError" });
    expect(await NodeFSP.readdir(NodePath.join(input.root, "packages"))).toEqual([]);
    expect(await NodeFSP.readdir(NodePath.join(input.root, "assemblies"))).toEqual([]);
  });
});

it("isolates simultaneous workflow views and enforces depth across a shared subtree", () => {
  const refs = Array.from({ length: 10 }, (_, i) => ({
    packageId: "skill_" + String(i).padStart(24, "0"),
    revision: 1,
    contentHash: "a".repeat(64),
  }));
  const names = new Map(refs.map((ref) => [frozenRefKey(ref), ref.packageId]));
  const group = (nodes: typeof refs) => ({
    assemblyHash: nodes[0]!.packageId,
    nodes,
    edges: nodes.slice(1).map((child, i) => [nodes[i]!, child] as const),
  });
  const expert = group(refs.slice(0, 1));
  for (const index of [1, 2, 0]) {
    const view = projectFrozenSkills(expert, index ? group([refs[0]!, refs[index]!]) : null, names);
    expect(view.ok && view.nodes).toEqual(index ? [refs[0], refs[index]] : [refs[0]]);
  }
  expect(projectFrozenSkills(group(refs.slice(0, 6)), group(refs.slice(5)), names).ok).toBe(false);
});
