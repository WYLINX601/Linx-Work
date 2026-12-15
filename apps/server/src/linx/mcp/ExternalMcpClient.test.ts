// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native fixture for transport or filesystem integration tests.
import * as NodeHttp from "node:http";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { ExternalMcpClient, layer } from "./ExternalMcpClient.ts";

it.live(
  "initializes HTTP and SSE, rejects redirects and cross-origin SSE endpoints before POST",
  () =>
    Effect.gen(function* () {
      let events: NodeHttp.ServerResponse | undefined;
      let escaped = 0;
      const foreign = NodeHttp.createServer((_req, res) => {
        escaped++;
        res.end();
      });
      const listen = (server: NodeHttp.Server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => {
                server.off("error", reject);
                resolve();
              });
            }),
        );
      yield* listen(foreign);
      const url = (server: typeof foreign) => {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("address");
        return "http://127.0.0.1:" + address.port;
      };
      const server = NodeHttp.createServer(async (req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(307, { location: url(foreign) }).end();
          return;
        }
        if (req.method === "GET") {
          events = res;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            "event: endpoint\ndata: " +
              (req.url === "/bad" ? url(foreign) : "/events?session=sample") +
              "\n\n",
          );
          return;
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        const { method, id, params } = JSON.parse(body);
        if (id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result =
          method === "initialize"
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1" },
              }
            : { tools: [{ name: "sample", inputSchema: { type: "object" } }] };
        const data = JSON.stringify({ jsonrpc: "2.0", id, result });
        if (req.url?.startsWith("/events")) {
          events?.write("event: message\ndata: " + data + "\n\n");
          res.writeHead(202).end();
        } else res.writeHead(200, { "content-type": "application/json" }).end(data);
      });
      yield* listen(server);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const item of [foreign, server]) {
            item.closeAllConnections();
            item.close();
          }
        }),
      );
      yield* Effect.gen(function* () {
        const client = yield* ExternalMcpClient;
        for (const transportKind of ["streamable_http", "sse"] as const) {
          const tools = yield* client.listTools(url(server) + "/ok", undefined, {
            transportKind,
            signal: AbortSignal.timeout(2000),
          });
          expect(tools[0]?.name).toBe("sample");
          const result = yield* Effect.result(
            client.listTools(
              url(server) + (transportKind === "sse" ? "/bad" : "/redirect"),
              undefined,
              { transportKind, signal: AbortSignal.timeout(2000) },
            ),
          );
          expect(result._tag).toBe("Failure");
        }
      }).pipe(Effect.provide(layer));
      expect(escaped).toBe(0);
    }),
);
