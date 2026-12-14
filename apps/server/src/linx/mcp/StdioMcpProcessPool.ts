// @effect-diagnostics nodeBuiltinImport:off - SDK connections are scoped to the owning server layer.
import * as NodeCrypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

interface Entry {
  endpoint: string;
  stdio: boolean;
  client: Client;
  ready: Promise<void>;
  session: string;
  active: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export class StdioMcpProcessPool {
  private readonly entries = new Map<string, Entry>();
  private readonly closing = new Set<Promise<void>>();
  private stopped = false;
  private drop(key: string, entry: Entry) {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    clearTimeout(entry.timer);
    const done = entry.client
      .close()
      .catch(() => {})
      .finally(() => this.closing.delete(done));
    this.closing.add(done);
  }
  async run<T>(
    key: string | undefined,
    endpoint: string,
    stdio: boolean,
    create: () => Transport,
    signal: AbortSignal,
    expected: string | null | undefined,
    work: (client: Client, session: string) => Promise<T>,
  ) {
    signal.throwIfAborted();
    if (this.stopped) throw new Error("pool-closed");
    const id = key ?? NodeCrypto.randomUUID();
    let entry = this.entries.get(id);
    if (expected !== undefined && (!entry || entry.session !== expected))
      throw new Error("session-changed");
    if (!entry) {
      if (stdio && key) {
        const processes = [...this.entries].filter(([, e]) => e.stdio);
        if (processes.length >= 16) {
          const idle = processes.find(([, e]) => !e.active);
          if (!idle) throw new Error("pool-full");
          this.drop(...idle);
        }
      }
      const client = new Client({ name: "linx-workos", version: "1" });
      const transport = create();
      const current: Entry = {
        client,
        endpoint,
        stdio: stdio && !!key,
        active: 0,
        timer: undefined,
        session: NodeCrypto.randomUUID(),
        ready: client.connect(transport, { timeout: 15000 }),
      };
      this.entries.set(id, current);
      client.onclose = () => this.drop(id, current);
      entry = current;
    }
    const current = entry;
    clearTimeout(current.timer);
    current.active++;
    const abort = () => {
      if (current.active === 1) this.drop(id, current);
    };
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => {
      cancelled.reject(new Error("cancelled"));
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([current.ready, cancelled.promise]);
      signal.throwIfAborted();
      return await Promise.race([work(current.client, current.session), cancelled.promise]);
    } catch (error) {
      abort();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (--current.active === 0 && this.entries.get(id) === current) {
        if (!key) this.drop(id, current);
        else {
          // @effect-diagnostics-next-line globalTimers:off -- The SDK pool owns this cancellable idle timer across request fibers.
          current.timer = setTimeout(() => this.drop(id, current), 180000);
        }
      }
    }
  }
  async close(endpoint?: string) {
    if (endpoint === undefined) this.stopped = true;
    for (const [key, entry] of this.entries)
      if (endpoint === undefined || entry.endpoint === endpoint) this.drop(key, entry);
    await Promise.all(this.closing);
  }
}
