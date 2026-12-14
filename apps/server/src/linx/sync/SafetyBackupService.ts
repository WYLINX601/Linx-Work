import * as Clock from "effect/Clock";
import { SyncError, timestamp } from "./SyncValues.ts";
// @effect-diagnostics nodeBuiltinImport:off - Native filesystem and digest operations for Studio sync.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import { ServerConfig } from "../../config.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { digestDirectory, resolveSkillRoot } from "../skill/UnifiedSkillDirectoryService.ts";

export const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (e) =>
      new SyncError({ message: e instanceof Error ? e.message : "Sync filesystem error" }),
  });
export async function stat(file: string) {
  return NodeFSP.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
}

export async function checkTarget(file: string, stateDir: string) {
  if (!NodePath.isAbsolute(file) || file === NodePath.parse(file).root)
    throw Error("Invalid target");
  let root = NodePath.dirname(file);
  while (!(await stat(root))) {
    const parent = NodePath.dirname(root);
    if (parent === root) throw Error("Invalid target");
    root = parent;
  }
  const canonical = await NodeFSP.realpath(root);
  const state = await NodeFSP.realpath(stateDir).catch(() => NodePath.resolve(stateDir));
  const dest = NodePath.resolve(canonical, NodePath.relative(root, file));
  if (
    dest === state ||
    dest.startsWith(state + NodePath.sep) ||
    state.startsWith(dest + NodePath.sep) ||
    canonical !== root
  )
    throw Error("Invalid target");
  await NodeFSP.access(root, NodeFSP.constants.W_OK);
}
export async function readConfig(file: string) {
  const info = await stat(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024)
    throw Error("Unsafe configuration");
  const handle = await NodeFSP.open(
    file,
    NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NOFOLLOW,
  );
  try {
    const current = await handle.stat();
    if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1)
      throw Error("SyncContentConflict");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await handle.readFile(),
    );
  } finally {
    await handle.close();
  }
}

async function secure(file: string, dir: boolean) {
  await NodeFSP.chmod(file, dir ? 0o700 : 0o600);
  if (NodePath.sep === "\\") {
    const user = process.env.USERNAME;
    if (!user) throw Error("Missing account");
    await NodeUtil.promisify(NodeChildProcess.execFile)("icacls.exe", [
      file,
      "/inheritance:r",
      "/grant:r",
      user + ":" + (dir ? "(OI)(CI)" : "") + "F",
    ]);
  }
}
async function copyTree(source: string, dest: string) {
  const root = await resolveSkillRoot(source);
  const digest = await digestDirectory(root);
  await NodeFSP.mkdir(dest, { mode: 0o700 });
  async function walk(from: string, to: string) {
    for (const name of await NodeFSP.readdir(from)) {
      const src = NodePath.join(from, name),
        target = NodePath.join(to, name);
      const info = await NodeFSP.lstat(src);
      if (info.isDirectory()) {
        await NodeFSP.mkdir(target, { mode: 0o700 });
        await walk(src, target);
      } else if (info.isFile() && info.nlink === 1) {
        await NodeFSP.writeFile(target, await NodeFSP.readFile(src), { mode: 0o600, flag: "wx" });
      } else throw Error("SkillSecurityViolation");
    }
  }
  await walk(root, dest);
  if ((await digestDirectory(dest)) !== digest) throw Error("Skill changed");
}

export interface Asset {
  agent: string;
  type: "skill" | "mcp";
  key: string;
  file: string;
}
export const backup = Effect.fn("StudioSync.backup")(function* (asset: Asset, action: string) {
  const sql = yield* LinxSqlClient;
  const { stateDir } = yield* ServerConfig;
  const { agent, type, key, file } = asset;
  const id = NodeCrypto.randomUUID(),
    dir = NodePath.join(
      stateDir,
      "linx",
      "backups",
      "studio-sync",
      agent,
      type,
      (yield* Clock.currentTimeMillis) + "-" + id,
    ),
    data = NodePath.join(dir, "data");
  const [baseline] =
    yield* sql`SELECT 1 FROM studio_sync_backups WHERE agent_id=${agent} AND asset_type=${type} AND asset_key=${key} AND is_baseline=1`;
  const summary = yield* io(async () => {
    await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
    await secure(dir, true);
    if (!(await stat(file))) return "absent";
    if (type === "skill") await copyTree(file, data);
    else {
      const content = await readConfig(file);
      if (content === null) throw Error("SyncContentConflict");
      await NodeFSP.writeFile(data, content, { flag: "wx", mode: 0o600 });
      await secure(data, false);
    }
    return type === "skill" ? "Skill directory" : "MCP configuration";
  });
  yield* sql`INSERT INTO studio_sync_backups
 (backup_id,agent_id,asset_type,asset_key,is_baseline,action_kind,original_path,backup_dir,summary_redacted,created_at)
 VALUES(${id},${agent},${type},${key},${baseline || action === "restore" ? 0 : 1},${action},${file},${dir},${summary},${yield* timestamp})`;
  return id;
});

export const prune = Effect.fn("StudioSync.prune")(function* (asset: Asset) {
  const sql = yield* LinxSqlClient;
  const { stateDir } = yield* ServerConfig;
  const old = yield* sql<{
    backup_id: string;
    backup_dir: string;
  }>`SELECT backup_id,backup_dir FROM studio_sync_backups WHERE agent_id=${asset.agent} AND asset_type=${asset.type} AND asset_key=${asset.key} AND is_baseline=0 ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET 3`;
  for (const row of old) {
    if (
      NodePath.dirname(row.backup_dir) !==
        NodePath.join(stateDir, "linx", "backups", "studio-sync", asset.agent, asset.type) ||
      !NodePath.basename(row.backup_dir).endsWith("-" + row.backup_id)
    )
      return yield* Effect.fail(Error("Invalid backup"));
    yield* sql`DELETE FROM studio_sync_backups WHERE backup_id=${row.backup_id}`;
    yield* io(() => NodeFSP.rm(row.backup_dir, { recursive: true, force: true })).pipe(
      Effect.ignore,
    );
  }
});

export async function writeConfig(file: string, before: string | null, next: string | null) {
  const temp = file + ".linx-" + NodeCrypto.randomUUID();
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (next !== null) {
      await NodeFSP.writeFile(temp, next, { flag: "wx", mode: 0o600 });
      if ((await readConfig(temp)) !== next) throw Error("Write verification failed");
    }
    if ((await readConfig(file)) !== before) throw Error("SyncContentConflict");
    if (next === null) await NodeFSP.rm(file, { force: true });
    else await NodeFSP.rename(temp, file);
  } finally {
    await NodeFSP.rm(temp, { force: true });
  }
}
export async function project(file: string, source: string | null, link: boolean) {
  const tmp = file + ".linx-" + NodeCrypto.randomUUID(),
    old = tmp + "-old";
  await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
  let mode = "copy",
    moved = false;
  try {
    if (source) {
      if (link) {
        try {
          await NodeFSP.symlink(source, tmp, NodePath.sep === "\\" ? "junction" : "dir");
          mode = "symlink";
        } catch {
          await copyTree(source, tmp);
        }
      } else await copyTree(source, tmp);
    }
    if (await stat(file)) {
      await NodeFSP.rename(file, old);
      moved = true;
    }
    if (source) await NodeFSP.rename(tmp, file);
  } catch (error) {
    if (moved) await NodeFSP.rename(old, file);
    throw error;
  } finally {
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  }
  if (moved) await NodeFSP.rm(old, { recursive: true, force: true });
  return mode;
}
