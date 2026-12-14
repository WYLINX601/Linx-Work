// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - SDK subprocess transport boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeTimersPromises from "node:timers/promises";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { ExternalMcpTransportOptions } from "./ExternalMcpClient.ts";

const inherited = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "COMSPEC",
  "NODE_EXTRA_CA_CERTS",
];
type Config = NonNullable<ExternalMcpTransportOptions["stdio"]>;

async function terminate(
  child: NodeChildProcess.ChildProcessWithoutNullStreams,
  platform: NodeJS.Platform,
) {
  const pid = child.pid;
  child.stdin.end();
  if (!pid) return;
  if (platform === "win32") {
    await new Promise<void>((resolve) => {
      const task = NodeChildProcess.spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      task.once("error", () => {
        child.kill();
        resolve();
      });
      task.once("close", () => resolve());
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      await NodeTimersPromises.setTimeout(Math.min(30, deadline - performance.now()));
      process.kill(-pid, 0);
    }
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export class LinxStdioTransport implements Transport {
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  onmessage?: Transport["onmessage"];
  private child?: NodeChildProcess.ChildProcessWithoutNullStreams;
  private closing?: Promise<void>;
  private stderr = Buffer.alloc(0);
  private readonly config: Config;
  private readonly platform: NodeJS.Platform;
  constructor(config: Config, platform: NodeJS.Platform) {
    this.config = config;
    this.platform = platform;
  }
  async start() {
    if (this.child || this.closing) throw new Error("transport-used");
    const { command, args, cwd, env } = this.config;
    const child = (this.child = NodeChildProcess.spawn(command, args, {
      shell: false,
      detached: this.platform !== "win32",
      cwd,
      env: { ...Object.fromEntries(inherited.map((key) => [key, process.env[key]])), ...env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }));
    const fail = () => {
      this.onerror?.(new Error("stdio-failure"));
      void this.close().catch(() => {});
    };
    child.once("error", fail);
    child.once("exit", () => {
      void this.close().catch(() => {});
    });
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", fail);
    child.stderr.on("data", (chunk: Buffer) => {
      // Retain only line boundaries and volume. Even split credentials cannot leak.
      const masked = Buffer.alloc(Math.min(chunk.length, 65536), 42);
      for (let i = 0; i < masked.length; i++) if (chunk[i] === 10) masked[i] = 10;
      this.stderr = Buffer.concat([this.stderr, masked]).subarray(-65536);
    });
    let chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      for (let start = 0; start < chunk.length && !this.closing;) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        size += part.length;
        if (size > 1048576) return fail();
        chunks.push(part);
        if (end < 0) return;
        try {
          const line = Buffer.concat(chunks, size).toString("utf8");
          chunks = [];
          size = 0;
          this.onmessage?.(JSONRPCMessageSchema.parse(JSON.parse(line)));
        } catch {
          return fail();
        }
        start = end + 1;
      }
    });
  }
  async send(message: JSONRPCMessage) {
    const child = this.child;
    if (!child || this.closing) throw new Error("stdio-closed");
    await new Promise<void>((resolve, reject) =>
      child.stdin.write(JSON.stringify(message) + "\n", (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  close() {
    return (this.closing ??= (
      this.child ? terminate(this.child, this.platform) : Promise.resolve()
    ).finally(() => this.onclose?.()));
  }
}
