// @effect-diagnostics-next-line nodeBuiltinImport:off - Native lstat, link counts and atomic directory renames protect package swaps.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Use native path semantics alongside the Node filesystem operations.
import * as NodePath from "node:path";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The synchronous directory digest must match SHA-256 package hashes.
import * as NodeCrypto from "node:crypto";

export const logicalKey = (name: string) => name.trim().normalize("NFC").toLowerCase();
const hash = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
export function slugify(key: string, collision = false) {
  let slug = logicalKey(key)
    .replace(/[\s/\\:*?"<>|\p{Cc}-]+/gu, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!slug) slug = "skill-" + hash(key).slice(0, 8);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(slug))
    slug = slug.includes(".") ? "reserved-" + slug : slug + "-skill";
  const suffix = collision ? "-" + hash(key).slice(0, 6) : "";
  return (
    Array.from(slug)
      .slice(0, 96 - suffix.length)
      .join("")
      .replace(/[.-]+$/g, "") + suffix
  );
}
export async function resolveSkillRoot(input: string) {
  let current = NodePath.resolve(input);
  const seen = new Set<string>();
  for (let n = 0; n <= 8; n++) {
    current = NodePath.join(
      await NodeFSP.realpath(NodePath.dirname(current)),
      NodePath.basename(current),
    );
    if (seen.has(current)) break;
    seen.add(current);
    const stat = await NodeFSP.lstat(current);
    if (stat.isDirectory()) return current;
    if (!stat.isSymbolicLink()) throw new Error("not-a-directory");
    current = NodePath.resolve(NodePath.dirname(current), await NodeFSP.readlink(current));
  }
  throw new Error("skill-link-cycle-or-depth");
}
export const ignoredFile = (name: string) =>
  [".linx-managed.json", ".DS_Store", "Thumbs.db", "linx-skill.json"].includes(name);
export function digestFiles(files: ReadonlyArray<{ path: string; bytes: number; sha256: string }>) {
  const rows = files
    .filter((f) => !ignoredFile(NodePath.basename(f.path)))
    .map((f) => [f.path.normalize("NFC"), f.bytes, f.sha256] as const);
  rows.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
  return hash("linx-dir-digest/1\0" + JSON.stringify(rows));
}
export async function digestDirectory(directory: string): Promise<string> {
  const files: { path: string; bytes: number; sha256: string }[] = [];
  const seen = new Set<string>();
  let total = 0;
  async function walk(root: string, prefix: string, depth: number) {
    if (depth > 16) throw new Error("skill-depth");
    for (const name of await NodeFSP.readdir(root)) {
      const rel = (prefix + name).normalize("NFC");
      const key = rel.toLowerCase();
      const file = NodePath.join(root, name);
      const stat = await NodeFSP.lstat(file);
      if (seen.has(key) || /[\\:\p{Cc}]/u.test(rel) || rel.length > 240)
        throw new Error("SkillSecurityViolation: " + rel);
      seen.add(key);
      if (stat.isDirectory()) {
        await walk(file, rel + "/", depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.nlink > 1) throw new Error("SkillSecurityViolation: " + rel);
      if (ignoredFile(name)) continue;
      total += stat.size;
      if (files.length >= 512 || stat.size > 2097152 || total > 8388608)
        throw new Error("skill-limit: " + rel);
      const handle = await NodeFSP.open(
        file,
        NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NOFOLLOW,
      );
      try {
        const actual = await handle.stat();
        if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.nlink !== 1)
          throw new Error("skill-changed: " + rel);
        files.push({ path: rel, bytes: stat.size, sha256: hash(await handle.readFile()) });
      } finally {
        await handle.close();
      }
    }
  }
  await walk(await resolveSkillRoot(directory), "", 0);
  return digestFiles(files);
}

export async function writeFiles(
  root: string,
  files: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
) {
  for (const file of files) {
    if (file.path.split("/").some((s) => !s || s === "." || s === "..") || /[\\:]/.test(file.path))
      throw new Error("invalid skill path");
    const dest = NodePath.join(root, file.path);
    await NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(dest, file.bytes, { flag: "wx", mode: 0o600 });
  }
}
export async function swapDirectory(
  root: string,
  slug: string,
  owned: boolean,
  files?: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
) {
  if (!slug || slug === "." || slug === ".." || /[\\/]/.test(slug)) throw new Error("invalid slug");
  await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await NodeFSP.lstat(root)).isDirectory()) throw new Error("invalid unified root");
  const dest = NodePath.join(root, slug);
  const backup = NodePath.join(root, ".old-" + NodeCrypto.randomUUID());
  const stage = files ? await NodeFSP.mkdtemp(NodePath.join(root, ".new-")) : null;
  let moved = false;
  try {
    if (stage && files) await writeFiles(stage, files);
    const existing = await NodeFSP.lstat(dest).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (existing) {
      if (!owned || !existing.isDirectory()) throw new Error("unmanaged skill directory");
      await NodeFSP.rename(dest, backup);
      moved = true;
    }
    if (stage) await NodeFSP.rename(stage, dest);
  } catch (error) {
    if (moved) await NodeFSP.rename(backup, dest);
    if (stage) await NodeFSP.rm(stage, { recursive: true, force: true });
    throw error;
  }
  return async (commit: boolean) => {
    if (!commit) {
      if (stage) await NodeFSP.rm(dest, { recursive: true, force: true });
      if (moved) await NodeFSP.rename(backup, dest);
    } else if (moved) await NodeFSP.rm(backup, { recursive: true, force: true });
  };
}
