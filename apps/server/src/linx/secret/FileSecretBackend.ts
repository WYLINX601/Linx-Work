// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - OS secret storage boundary.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const queues = new Map<string, Promise<void>>();
async function serialized<T>(path: string, work: () => Promise<T>) {
  const result = (queues.get(path) ?? Promise.resolve()).then(work);
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(path, tail);
  try {
    return await result;
  } finally {
    if (queues.get(path) === tail) queues.delete(path);
  }
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function read(path: string) {
  try {
    const stat = await NodeFSP.lstat(path);
    if (
      !stat.isFile() ||
      (HostProcess.Platform.defaultValue() !== "win32" &&
        (stat.uid !== NodeOS.userInfo().uid || (stat.mode & 0o077) !== 0))
    )
      throw new Error("unsafe-file");
    return await NodeFSP.readFile(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

const system32 = () => NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const restrict = async (path: string, dir: boolean) => {
  await NodeUtil.promisify(NodeChildProcess.execFile)(
    NodePath.join(system32(), "icacls.exe"),
    [
      path,
      "/inheritance:r",
      "/grant:r",
      NodeOS.userInfo().username + ":" + (dir ? "(OI)(CI)" : "") + "F",
    ],
    { windowsHide: true },
  );
};
async function atomic(path: string, bytes: Buffer, windows: boolean) {
  const tmp = path + "." + NodeCrypto.randomUUID() + ".tmp";
  try {
    await NodeFSP.writeFile(tmp, bytes, { mode: 0o600, flag: "wx" });
    if (windows) await restrict(tmp, false);
    await NodeFSP.rename(tmp, path);
  } finally {
    await NodeFSP.rm(tmp, { force: true });
  }
}

function dpapi(bytes: Buffer, method: "Protect" | "Unprotect") {
  const script = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$data=[Convert]::FromBase64String([Console]::In.ReadToEnd());[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${method}($data,$null,'CurrentUser')))`;
  return new Promise<Buffer>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      NodePath.join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 15000 },
      (error, out) => (error ? reject(new Error("dpapi")) : resolve(Buffer.from(out, "base64"))),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(bytes.toString("base64"));
  });
}

export function fileSecretBackend(stateDir: string, windows: boolean) {
  const dir = NodePath.join(stateDir, "linx", "secrets");
  const prefix = windows ? "dpapi:" : "vault:";
  const valid = (ref: string) =>
    ref.startsWith(prefix) &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(ref.slice(prefix.length));
  const operate = (id: string, action: "put" | "resolve" | "remove", value?: string) =>
    serialized(dir, async () => {
      await NodeFSP.mkdir(dir, { mode: 0o700, recursive: true });
      const stat = await NodeFSP.lstat(dir);
      if (!stat.isDirectory() || (!windows && stat.uid !== NodeOS.userInfo().uid))
        throw new Error("unsafe-directory");
      if (windows) {
        await restrict(dir, true);
        const file = NodePath.join(dir, id + ".dpapi");
        if (action === "remove") await NodeFSP.rm(file, { force: true });
        else if (value !== undefined)
          await atomic(file, await dpapi(Buffer.from(value), "Protect"), true);
        else {
          const encrypted = await read(file);
          return encrypted ? (await dpapi(encrypted, "Unprotect")).toString("utf8") : null;
        }
        return null;
      }
      await NodeFSP.chmod(dir, 0o700);
      const file = NodePath.join(dir, "vault.v1.enc"),
        keyPath = NodePath.join(dir, ".vault-key");
      const ciphertext = await read(file);
      if (!ciphertext && action !== "put") return null;
      let seed = await read(keyPath);
      if (!seed) {
        if (ciphertext) throw new Error("missing-key");
        seed = NodeCrypto.randomBytes(32);
        await NodeFSP.writeFile(keyPath, seed, { mode: 0o600, flag: "wx" });
      }
      if (seed.length !== 32) throw new Error("invalid-key");
      const key = Buffer.from(
        NodeCrypto.hkdfSync("sha256", seed, String(stat.uid), "linx-vault-v1", 32),
      );
      let records: Record<string, string> = {};
      if (ciphertext) {
        const cipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, ciphertext.subarray(0, 12));
        cipher.setAuthTag(ciphertext.subarray(12, 28));
        records = JSON.parse(
          Buffer.concat([cipher.update(ciphertext.subarray(28)), cipher.final()]).toString("utf8"),
        );
      }
      if (action === "resolve") return records[id] ?? null;
      if (value !== undefined) records[id] = value;
      else delete records[id];
      const iv = NodeCrypto.randomBytes(12);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(records)), cipher.final()]);
      await atomic(file, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), false);
      return null;
    });
  return {
    valid,
    async put(value: string) {
      const id = NodeCrypto.randomUUID();
      await operate(id, "put", value);
      return prefix + id;
    },
    async resolve(ref: string) {
      return valid(ref) ? operate(ref.slice(prefix.length), "resolve") : null;
    },
    async remove(ref: string) {
      if (valid(ref)) await operate(ref.slice(prefix.length), "remove");
    },
  };
}
