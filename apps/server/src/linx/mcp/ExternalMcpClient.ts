// @effect-diagnostics abortControllerInEffect:off - revocation aborts calls from outside the calling fiber.
// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - MCP needs manual redirects, bounded body reads, and typed parsing.
// @effect-diagnostics nodeBuiltinImport:off - schema hashes use node:crypto.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeNet from "node:net";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LinxStdioTransport } from "./LinxStdioTransport.ts";
import { StdioMcpProcessPool } from "./StdioMcpProcessPool.ts";
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { LinxMcpTransportError } from "../persistence/Errors.ts";

const PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TOOLS = 200;
const MAX_TOOL_PAGES = 5;
const INITIALIZE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 60_000;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface ExternalMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly schemaHash: string;
}

export interface ExternalMcpCallResult {
  readonly text: string;
  readonly structuredContent: unknown;
  readonly isError: boolean;
}

type TransportError = LinxMcpTransportError;

const transport = (endpoint: string, category: string) =>
  new LinxMcpTransportError({ endpoint, category });

const canonicalJson = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, nested]) => [key, normalize(nested)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value));
};

const sha256 = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const responseJson = (contentType: string | null, text: string): string =>
  contentType?.includes("text/event-stream") === true
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("")
    : text;

const readLimited = async (response: Response): Promise<string> => {
  const body = response.body;
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("body-too-large");
    }
    chunks.push(next.value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
};

const privateNetworks = new NodeNet.BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  privateNetworks.addSubnet(ip, bits);
const guardedFetch = (endpoint: string) => async (input: string | URL, init?: RequestInit) => {
  const target = new URL(input);
  if (target.origin !== new URL(endpoint).origin || target.username || target.password)
    throw new Error("origin");
  const host = target.hostname.replace(/^\[|\]$/g, "");
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    if (target.protocol !== "https:") throw new Error("https-required");
    const addresses = await NodeDnsPromises.lookup(host, { all: true });
    if (
      !addresses.length ||
      addresses.some(({ address, family }) =>
        family === 6 ? !/^[23][a-f0-9]{3}:/i.test(address) : privateNetworks.check(address),
      )
    )
      throw new Error("private-address");
  } else if (!["http:", "https:"].includes(target.protocol)) throw new Error("protocol");
  // @effect-diagnostics-next-line globalFetch:off -- SDK fetch callback requires a native Response with manual redirect handling.
  const response = await fetch(target, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new Error("redirect");
  }
  if (!response.body) return response;
  const events = response.headers.get("content-type")?.includes("text/event-stream");
  let total = 0,
    empty = true,
    cr = false;
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        for (const byte of chunk) {
          if (++total > MAX_BODY_BYTES) throw new Error("response-too-large");
          if (!events) continue;
          if (byte === 13 || byte === 10) {
            if (!(cr && byte === 10)) {
              if (empty) total = 0;
              empty = true;
            }
          } else empty = false;
          cr = byte === 13;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

interface RpcEnvelope {
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export interface ExternalMcpTransportOptions {
  readonly transportKind: "stdio" | "sse" | "streamable_http";
  readonly headers?: Readonly<Record<string, string>>;
  readonly stdio?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
  };
  /** Environment/connection/revision identity. Omit for one-shot probes. */
  readonly poolKey?: string;
  readonly signal?: AbortSignal;
}

interface VerifiedMcpCall {
  readonly sessionId: string | null;
  readonly authorize: Effect.Effect<void, TransportError>;
}

export class ExternalMcpClient extends Context.Service<
  ExternalMcpClient,
  {
    readonly listTools: (
      endpoint: string,
      bearerToken?: string,
      options?: ExternalMcpTransportOptions,
    ) => Effect.Effect<ReadonlyArray<ExternalMcpTool>, TransportError>;
    readonly listVerifiedTools: (
      endpoint: string,
      bearerToken?: string,
      options?: ExternalMcpTransportOptions,
    ) => Effect.Effect<
      { readonly tools: ReadonlyArray<ExternalMcpTool>; readonly sessionId: string | null },
      TransportError
    >;
    readonly callTool: (input: {
      readonly endpoint: string;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly bearerToken?: string;
      readonly options?: ExternalMcpTransportOptions;
      readonly verified?: VerifiedMcpCall;
    }) => Effect.Effect<ExternalMcpCallResult, TransportError>;
    readonly forget: (endpoint: string) => Effect.Effect<void>;
  }
>()("t3/linx/mcp/ExternalMcpClient") {}

export const layer = Layer.effect(
  ExternalMcpClient,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const pool = new StdioMcpProcessPool();
    yield* Effect.addFinalizer(() => Effect.promise(() => pool.close()));
    const withClient = <T>(
      endpoint: string,
      token: string | undefined,
      options: ExternalMcpTransportOptions,
      expected: string | null | undefined,
      work: (
        client: import("@modelcontextprotocol/sdk/client/index.js").Client,
        session: string,
        signal: AbortSignal,
      ) => Promise<T>,
    ) =>
      Effect.tryPromise({
        try: (interrupt) => {
          const signal = AbortSignal.any([
            interrupt,
            AbortSignal.timeout(expected === undefined ? 15000 : 60000),
            ...(options.signal ? [options.signal] : []),
          ]);
          const key = options.poolKey
            ? sha256(
                canonicalJson([
                  endpoint,
                  token,
                  options.poolKey,
                  options.transportKind,
                  options.headers,
                  options.stdio,
                ]),
              )
            : undefined;
          return pool.run(
            key,
            endpoint,
            options.transportKind === "stdio",
            () => {
              if (options.transportKind === "stdio") {
                if (!options.stdio) throw new Error("missing-command");
                return new LinxStdioTransport(options.stdio, platform);
              }
              const requestInit = { headers: { ...options.headers, ...authHeaders(token) } };
              const opts = { fetch: guardedFetch(endpoint), requestInit };
              return options.transportKind === "sse"
                ? new SSEClientTransport(new URL(endpoint), opts)
                : new StreamableHTTPClientTransport(new URL(endpoint), opts);
            },
            signal,
            expected,
            (client, session) => work(client, session, signal),
          );
        },
        catch: () => transport(endpoint, "transport-failed"),
      });
    const sessions = yield* Ref.make<ReadonlyMap<string, string | null>>(new Map());
    const activeCalls = yield* Ref.make<ReadonlyMap<string, ReadonlySet<AbortController>>>(
      new Map(),
    );

    const sessionKey = (endpoint: string, bearerToken: string | undefined): string =>
      `${bearerToken === undefined ? "none" : sha256(bearerToken)}\0${endpoint}`;

    const authHeaders = (bearerToken: string | undefined): Record<string, string> =>
      bearerToken === undefined ? {} : { authorization: `Bearer ${bearerToken}` };

    const registerCall = (endpoint: string, controller: AbortController) =>
      Ref.update(activeCalls, (current) => {
        const next = new Map(current);
        const controllers = new Set(next.get(endpoint) ?? []);
        controllers.add(controller);
        next.set(endpoint, controllers);
        return next;
      });

    const unregisterCall = (endpoint: string, controller: AbortController) =>
      Ref.update(activeCalls, (current) => {
        const next = new Map(current);
        const controllers = new Set(next.get(endpoint) ?? []);
        controllers.delete(controller);
        if (controllers.size === 0) next.delete(endpoint);
        else next.set(endpoint, controllers);
        return next;
      });

    const post = Effect.fn("ExternalMcpClient.post")(function* (
      endpoint: string,
      body: unknown,
      headers: Readonly<Record<string, string>>,
      timeoutMs: number,
      authorize?: Effect.Effect<void, TransportError>,
    ) {
      return yield* Effect.gen(function* () {
        const controller = new AbortController();
        yield* registerCall(endpoint, controller);
        return yield* Effect.gen(function* () {
          if (authorize !== undefined) yield* authorize;
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              guardedFetch(endpoint)(endpoint, {
                method: "POST",
                headers: {
                  accept: "application/json, text/event-stream",
                  "content-type": "application/json",
                  ...headers,
                },
                body: JSON.stringify(body),
                redirect: "manual",
                signal: AbortSignal.any([signal, controller.signal]),
              }),
            catch: () => transport(endpoint, "network"),
          });
          if (response.status >= 300 && response.status < 400) {
            return yield* transport(endpoint, "redirect");
          }
          const text = yield* Effect.tryPromise({
            try: () => readLimited(response),
            catch: () => transport(endpoint, "response-too-large"),
          });
          return { status: response.status, headers: response.headers, text };
        }).pipe(Effect.ensuring(unregisterCall(endpoint, controller)));
      }).pipe(
        Effect.timeout(timeoutMs),
        Effect.mapError((error) =>
          error._tag === "TimeoutError" ? transport(endpoint, "timeout") : error,
        ),
      );
    });

    const decodeEnvelope = (endpoint: string, text: string) =>
      Effect.try({
        try: () => JSON.parse(text) as RpcEnvelope,
        catch: () => transport(endpoint, "invalid-json"),
      });

    const openSession = Effect.fn("ExternalMcpClient.openSession")(function* (
      endpoint: string,
      bearerToken: string | undefined,
    ) {
      const authenticated = authHeaders(bearerToken);
      const initialized = yield* post(
        endpoint,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "linx-workos", version: "1" },
          },
        },
        authenticated,
        INITIALIZE_TIMEOUT_MS,
      );
      if (initialized.status === 401 || initialized.status === 403) {
        return yield* transport(endpoint, "unauthorized");
      }
      if (initialized.status !== 200) {
        return yield* transport(endpoint, `initialize-http-${initialized.status}`);
      }
      const envelope = yield* decodeEnvelope(
        endpoint,
        responseJson(initialized.headers.get("content-type"), initialized.text),
      );
      if (envelope.error !== undefined) {
        return yield* transport(endpoint, "initialize-rejected");
      }
      const sessionId = initialized.headers.get("mcp-session-id");
      yield* post(
        endpoint,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          ...authenticated,
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
          "mcp-protocol-version": PROTOCOL_VERSION,
        },
        INITIALIZE_TIMEOUT_MS,
      );
      return sessionId satisfies string | null;
    });

    const sessionFor = Effect.fn("ExternalMcpClient.sessionFor")(function* (
      endpoint: string,
      bearerToken: string | undefined,
    ) {
      const key = sessionKey(endpoint, bearerToken);
      const existing = (yield* Ref.get(sessions)).get(key);
      if (existing !== undefined) return existing;
      const sessionId = yield* openSession(endpoint, bearerToken);
      yield* Ref.update(sessions, (current) => new Map(current).set(key, sessionId));
      return sessionId;
    });

    const request = Effect.fn("ExternalMcpClient.request")(function* (
      endpoint: string,
      bearerToken: string | undefined,
      sessionId: string | null,
      id: number,
      method: string,
      params: unknown,
      timeoutMs: number,
      authorize?: Effect.Effect<void, TransportError>,
    ) {
      return yield* post(
        endpoint,
        { jsonrpc: "2.0", id, method, params },
        {
          ...authHeaders(bearerToken),
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
          "mcp-protocol-version": PROTOCOL_VERSION,
        },
        timeoutMs,
        authorize,
      );
    });

    const readCatalog = Effect.fn("ExternalMcpClient.readCatalog")(function* (
      endpoint: string,
      bearerToken: string | undefined,
      strict: boolean,
      options?: ExternalMcpTransportOptions,
    ) {
      const tools: ExternalMcpTool[] = [];
      const seen = new Set<string>();
      if (options)
        return yield* withClient(
          endpoint,
          bearerToken,
          options,
          undefined,
          async (client, sessionId, signal) => {
            let cursor: string | undefined;
            for (let page = 0; page < MAX_TOOL_PAGES; page++) {
              const result = await client.listTools(cursor ? { cursor } : {}, {
                signal,
                timeout: 15000,
              });
              for (const item of result.tools) {
                if (!TOOL_NAME_PATTERN.test(item.name)) continue;
                if (seen.has(item.name)) {
                  if (strict) throw new Error("duplicate");
                  continue;
                }
                seen.add(item.name);
                const schema = canonicalJson(item.inputSchema);
                if (schema.length > 65536) continue;
                tools.push({
                  name: item.name,
                  description: item.description?.slice(0, 4096) ?? "",
                  inputSchema: item.inputSchema,
                  schemaHash: sha256(schema),
                });
                if (tools.length >= MAX_TOOLS) break;
              }
              if (!result.nextCursor || result.nextCursor === cursor || tools.length >= MAX_TOOLS)
                break;
              cursor = result.nextCursor;
            }
            return { tools, sessionId: options.poolKey ? sessionId : null };
          },
        );
      let sessionId = yield* sessionFor(endpoint, bearerToken);
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
        if (!strict && page > 0) sessionId = yield* sessionFor(endpoint, bearerToken);
        let response = yield* request(
          endpoint,
          bearerToken,
          sessionId,
          1,
          "tools/list",
          cursor === undefined ? {} : { cursor },
          REQUEST_TIMEOUT_MS,
        );
        if (response.status === 404 && (!strict || page === 0)) {
          sessionId = yield* openSession(endpoint, bearerToken);
          yield* Ref.update(sessions, (current) =>
            new Map(current).set(sessionKey(endpoint, bearerToken), sessionId),
          );
          response = yield* request(
            endpoint,
            bearerToken,
            sessionId,
            1,
            "tools/list",
            cursor === undefined ? {} : { cursor },
            REQUEST_TIMEOUT_MS,
          );
        }
        if (response.status === 401 || response.status === 403) {
          return yield* transport(endpoint, "unauthorized");
        }
        if (response.status !== 200) {
          return yield* transport(endpoint, `tools-list-http-${response.status}`);
        }
        const envelope = yield* decodeEnvelope(
          endpoint,
          responseJson(response.headers.get("content-type"), response.text),
        );
        if (envelope.error !== undefined) {
          return yield* transport(endpoint, "tools-list-rejected");
        }
        const result = asRecord(envelope.result);
        const entries = result?.tools;
        if (!Array.isArray(entries)) {
          return yield* transport(endpoint, "tools-list-shape");
        }
        for (const entry of entries) {
          const tool = asRecord(entry);
          if (tool === null) continue;
          const name = typeof tool.name === "string" ? tool.name : null;
          if (name === null || !TOOL_NAME_PATTERN.test(name)) continue;
          if (seen.has(name)) {
            if (strict) return yield* transport(endpoint, "tools-list-duplicate-name");
            continue;
          }
          seen.add(name);
          const description =
            typeof tool.description === "string" ? tool.description.slice(0, 4096) : "";
          const schema = asRecord(tool.inputSchema);
          if (strict && schema?.type !== "object") continue;
          const inputSchema = schema ?? { type: "object", properties: {} };
          const schemaJson = canonicalJson(inputSchema);
          if (schemaJson.length > 64 * 1024) continue;
          tools.push({ name, description, inputSchema, schemaHash: sha256(schemaJson) });
          if (tools.length >= MAX_TOOLS) break;
        }
        const next = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;
        if (next === undefined || next === cursor || tools.length >= MAX_TOOLS) break;
        cursor = next;
      }
      return { tools, sessionId };
    });

    const listTools = Effect.fn("ExternalMcpClient.listTools")(function* (
      endpoint: string,
      bearerToken?: string,
      options?: ExternalMcpTransportOptions,
    ) {
      return (yield* readCatalog(endpoint, bearerToken, false, options)).tools;
    });

    const listVerifiedTools = Effect.fn("ExternalMcpClient.listVerifiedTools")(function* (
      endpoint: string,
      bearerToken?: string,
      options?: ExternalMcpTransportOptions,
    ) {
      return yield* readCatalog(endpoint, bearerToken, true, options);
    });

    const callTool = Effect.fn("ExternalMcpClient.callTool")(function* (input: {
      readonly endpoint: string;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly bearerToken?: string;
      readonly options?: ExternalMcpTransportOptions;
      readonly verified?: VerifiedMcpCall;
    }) {
      if (input.options) {
        if (input.verified) yield* input.verified.authorize;
        return yield* withClient(
          input.endpoint,
          input.bearerToken,
          input.options,
          input.verified?.sessionId,
          async (client, _session, signal) => {
            const result = await client.callTool(
              { name: input.tool, arguments: input.arguments },
              undefined,
              { signal, timeout: CALL_TIMEOUT_MS },
            );
            const parts = Array.isArray(result.content) ? result.content : [];
            return {
              text: parts
                .map((part) => (typeof part.text === "string" ? part.text : ""))
                .join("")
                .slice(0, 256 * 1024),
              structuredContent: result.structuredContent ?? null,
              isError: result.isError === true,
            };
          },
        );
      }
      let sessionId =
        input.verified === undefined
          ? yield* sessionFor(input.endpoint, input.bearerToken)
          : input.verified.sessionId;
      const send = (session: string | null) =>
        request(
          input.endpoint,
          input.bearerToken,
          session,
          1,
          "tools/call",
          { name: input.tool, arguments: input.arguments },
          CALL_TIMEOUT_MS,
          input.verified?.authorize,
        );
      let response = yield* send(sessionId);
      if (response.status === 404 && input.verified === undefined) {
        sessionId = yield* openSession(input.endpoint, input.bearerToken);
        yield* Ref.update(sessions, (current) =>
          new Map(current).set(sessionKey(input.endpoint, input.bearerToken), sessionId),
        );
        response = yield* send(sessionId);
      }
      if (response.status === 401 || response.status === 403) {
        return yield* transport(input.endpoint, "unauthorized");
      }
      if (response.status !== 200) {
        return yield* transport(input.endpoint, `tools-call-http-${response.status}`);
      }
      const envelope = yield* decodeEnvelope(
        input.endpoint,
        responseJson(response.headers.get("content-type"), response.text),
      );
      if (envelope.error !== undefined) {
        return yield* transport(input.endpoint, "tools-call-rejected");
      }
      const result = asRecord(envelope.result);
      if (result === null) {
        return yield* transport(input.endpoint, "tools-call-shape");
      }
      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .map((part) => {
          const record = asRecord(part);
          return record !== null && typeof record.text === "string" ? record.text : "";
        })
        .join("");
      return {
        text: text.slice(0, 256 * 1024),
        structuredContent: result.structuredContent ?? null,
        isError: result.isError === true,
      } satisfies ExternalMcpCallResult;
    });

    const forget = Effect.fn("ExternalMcpClient.forget")(function* (endpoint: string) {
      yield* Effect.promise(() => pool.close(endpoint));
      const controllers = (yield* Ref.get(activeCalls)).get(endpoint);
      if (controllers !== undefined) {
        for (const controller of controllers) controller.abort();
      }
      yield* Ref.update(activeCalls, (current) => {
        const next = new Map(current);
        next.delete(endpoint);
        return next;
      });
      yield* Ref.update(sessions, (current) => {
        const next = new Map(current);
        for (const key of next.keys()) {
          if (key === endpoint || key.endsWith(`\0${endpoint}`)) next.delete(key);
        }
        return next;
      });
    });

    return ExternalMcpClient.of({ listTools, listVerifiedTools, callTool, forget });
  }),
);
