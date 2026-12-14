import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native fixture for transport or filesystem integration tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native fixture for transport or filesystem integration tests.
import * as NodePath from "node:path";
import { McpConnectionService } from "./McpConnectionService.ts";
import { discoveryCommand } from "./McpConfigDiscoveryService.ts";

it.live("masks paste values and rereads only allowed sources on import", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "linx-discovery-")),
    );
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }),
    );
    const rawText = JSON.stringify({
      mcpServers: {
        one: { command: "never-run", env: { KEY: "hidden" } },
        two: { url: "https://example.invalid", headers: { Authorization: "Bearer ${TOKEN}" } },
      },
    });
    const command = vi.fn(() => Effect.succeed({ connectionId: "saved" }));
    const run = (action: string, input: unknown) =>
      discoveryCommand(action, input).pipe(
        Effect.provideService(McpConnectionService, {
          command,
          list: () => Effect.succeed([]),
        } as any),
      );
    const preview = yield* run("parsePaste", { rawText });
    expect(preview).toMatchObject({
      items: [
        { serverKey: "one", protectedKeys: ["KEY"] },
        { serverKey: "two", transportKind: "streamable_http" },
      ],
    });
    expect(JSON.stringify(preview)).not.toContain("hidden");
    expect(command).not.toHaveBeenCalled();
    const sourceLocator = NodePath.join(root, ".mcp.json");
    yield* Effect.promise(() => NodeFSP.writeFile(sourceLocator, rawText));
    const candidate = { sourceLocator, sourceAgent: "project", serverKey: "one" };
    const result = yield* run("importDiscovered", {
      includeProjectDirs: [root],
      clientRequestId: "test",
      candidates: [
        candidate,
        candidate,
        { ...candidate, sourceLocator: NodePath.join(root, "other") },
      ],
    });
    expect(result).toMatchObject({
      results: [{ ok: true }, { ok: true, reused: true }, { ok: false }],
    });
    expect(JSON.stringify(result)).not.toContain("hidden");
    expect(command).toHaveBeenCalledExactlyOnceWith(
      "save",
      expect.objectContaining({ envSlots: { KEY: { kind: "secret_set", value: "hidden" } } }),
    );
  }),
);

import * as adapters from "../sync/ExternalAgentAdapters.ts";
it.live("merges identical sources and separates conflicts without exposing values", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "linx-scan-")),
    );
    const paths = vi.spyOn(adapters, "pathsFor").mockImplementation((agent) => ({
      skillDirs: [NodePath.join(root, "skills")],
      mcpConfigPaths: [NodePath.join(root, agent)],
    }));
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        paths.mockRestore();
        await NodeFSP.rm(root, { recursive: true, force: true });
      }),
    );
    const config = { command: "do-not-execute", env: { TOKEN: "hidden" } };
    const json = JSON.stringify({ mcpServers: { demo: config } });
    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(root, "claude_code"), json));
    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(root, "pi"), json));
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(root, "codex"), '[mcp_servers.demo]\ncommand="other"'),
    );
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(root, "antigravity"), '{"invalid":"hidden"'),
    );
    const service = {
      list: () => Effect.succeed([{ logicalServerKey: "demo", connectionId: "existing" }]),
      nativeConfig: () => Effect.succeed(config),
    };
    const result = yield* discoveryCommand("discoverLocal", {}).pipe(
      Effect.provideService(McpConnectionService, service as any),
    );
    expect(result).toMatchObject({
      items: [
        { status: "managed", sources: [{ sourceAgent: "claude_code" }, { sourceAgent: "pi" }] },
        { status: "conflict" },
      ],
      warnings: ["antigravity: invalid configuration"],
    });
    expect(JSON.stringify(result)).not.toContain("hidden");
  }),
);
