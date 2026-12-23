// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures use local files and a local MCP endpoint.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures resolve local MCP endpoint paths.
import * as NodePath from "node:path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures start a real local HTTP MCP server.
import * as NodeHttp from "node:http";

import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerConfig from "../../../config.ts";
import { SuiteContextService } from "../../../linx/suite/SuiteContextService.ts";
import { SuiteDelegationRecovery } from "../../../linx/suite/SuiteDelegationRecovery.ts";
import { SuiteDelegationService } from "../../../linx/suite/SuiteDelegationService.ts";
import { SuiteV2DelegationService } from "../../../linx/suite/SuiteV2DelegationService.ts";
import {
  SuiteV2ExecutionPolicy,
  type SuiteActiveCaller,
} from "../../../linx/suite/SuiteV2ExecutionPolicy.ts";
import { SuiteWorktreeManager } from "../../../linx/suite/SuiteWorktreeManager.ts";
import { ExpertSnapshotService } from "../../../linx/expert/ExpertSnapshotService.ts";
import { pinExpertReference } from "../../../linx/expert/ExpertReference.ts";
import { LinxResourceStore } from "../../../linx/persistence/LinxResourceStore.ts";
import { freezeExpertAssembly } from "../../../linx/expert/ExpertSkillAssembly.ts";
import * as LinxStorage from "../../../linx/LinxMcpServices.ts";
import { McpConnectionService } from "../../../linx/mcp/McpConnectionService.ts";
import * as SecretStore from "../../../linx/secret/SecretStore.ts";
import { layer as linxSqliteLayer, LinxSqlClient } from "../../../linx/persistence/LinxSqlite.ts";
import { SkillPackageService } from "../../../linx/skill/SkillPackageService.ts";
import { ThreadBindingRepository } from "../../../linx/thread/ThreadBindingRepository.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type { McpThreadInvocationScope } from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { OrchestratorMcpService } from "../../OrchestratorMcpService.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import {
  encodeTaskPermission,
  NO_WRITE_TASK_PERMISSION,
} from "../../../linx/suite/SuiteTaskPermission.ts";
import * as LinxExpertContextHandlers from "./handlers.ts";
import { LinxSuiteToolkit } from "./tools.ts";

it.effect(
  "uses only the authenticated thread binding and hides the tool from outside clients",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("linx-test");
      const scope = (id: string): McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: id,
        thread: {
          threadId: ThreadId.make(id),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: id,
          subagent: id.startsWith("child"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      });
      const snapshots = yield* ExpertSnapshotService;
      const bindings = yield* ThreadBindingRepository;
      const config = yield* ServerConfig.ServerConfig;
      const skills = yield* SkillPackageService;
      const sql = yield* LinxSqlClient;
      const importSkill = Effect.fn("LinxContextTest.importSkill")(function* (
        name: string,
        entry: string,
        body: string,
        dependencies: ReadonlyArray<object> = [],
        files: Readonly<Record<string, string | Uint8Array>> = {},
      ) {
        const root = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(config.linxDbPath), name));
        NodeFS.writeFileSync(
          NodePath.join(root, "linx-skill.json"),
          JSON.stringify({ name, version: "1.0.0", entry, dependencies }),
        );
        for (const [path, text] of Object.entries({ [entry]: body, ...files })) {
          NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(root, path), text);
        }
        const { importedRef } = yield* skills.importDirectory(root);
        if (importedRef === undefined)
          throw new Error("Skill fixture did not return an exact ref.");
        return importedRef;
      });
      const dependency = yield* importSkill("helper", "helper.md", "Frozen helper.", [], {
        helper: "\uFEFFFrozen extra.",
        "scripts/task.py": "print(1)",
        "bad.bin": new Uint8Array([255]),
        "nul.bin": "a\0b",
        "large.txt": "x".repeat(262145),
      });
      const root = yield* importSkill("root-skill", "SKILL.md", "Root skill.", [dependency]);
      const outsider = yield* importSkill("other", "SKILL.md", "Another thread's skill.");
      const assembly = yield* skills.resolveV2Assembly([root]);
      yield* freezeExpertAssembly(sql, assembly);
      yield* skills.archive(dependency.packageId, dependency.revision);
      const resources = yield* LinxResourceStore;
      const reference = yield* pinExpertReference(resources, {
        name: "Evidence",
        base64: Buffer.from("Pinned evidence.").toString("base64"),
      });
      const v2 = yield* snapshots.createV2({
        expertId: "pinned-expert",
        revision: 1,
        assemblyHash: assembly.assemblyHash,
        configuration: {
          title: "Reviewer",
          description: "",
          roleType: "specialist",
          persona: "Review.",
          instructions: "Use evidence.",
          roleSource: null,
          skillRoots: [root],
          references: [reference],
          nativeTools: [],
          mcpGrants: [],
        },
      });
      yield* bindings.bindAndEnqueue({
        idempotencyKey: "pinned",
        requestHash: "pinned",
        kind: "launch",
        commandId: "pinned",
        threadId: "pinned",
        projectId: "project",
        snapshotId: v2.snapshotId,
      });
      yield* bindings.bindAndEnqueue({
        idempotencyKey: "malformed-permission",
        requestHash: "malformed-permission",
        kind: "launch",
        commandId: "malformed-permission",
        threadId: "malformed-permission",
        projectId: "project",
        snapshotId: v2.snapshotId,
        taskPermissionJson: "{",
      });
      const stored = new Map<string, string>();
      for (const id of ["parent", "child-a", "child-b"]) {
        const snapshot = yield* snapshots.create({
          expertId: id,
          revision: 1,
          persona: id,
          references: [],
          skillSelection: id.startsWith("child") ? [outsider] : [],
          ...(id === "child-a" ? { assemblyHash: assembly.assemblyHash, skillRoots: [root] } : {}),
          mcpGrants: [],
          connectionRevisions: {},
        });
        stored.set(id, snapshot.snapshotId);
        yield* bindings.bindAndEnqueue({
          idempotencyKey: id,
          requestHash: id,
          kind: "launch",
          commandId: id,
          threadId: id,
          projectId: "project",
          snapshotId: snapshot.snapshotId,
          ...(id.startsWith("child") ? { parentThreadId: "parent" } : {}),
        });
      }
      yield* Layer.build(
        HttpRouter.serve(
          McpHttpServer.layerMcpTransport(
            Layer.merge(
              McpHttpServer.layerLinxExpertContextToolkit,
              McpHttpServer.layerLinxSkillToolkit,
            ),
          ).pipe(
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(liveThreadsLayer),
            Layer.provide(
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) => Effect.succeed(token === "outside" ? undefined : scope(token)),
              }),
            ),
            Layer.provide(
              Layer.succeed(McpHttpServer.McpClientAuthenticator)({
                authenticate: () =>
                  Effect.succeed({
                    ...scope("outside"),
                    thread: undefined,
                    client: { access: "full-access", sessionId: "outside", label: "outside" },
                  }),
              }),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ),
      );
      const http = yield* HttpClient.HttpClient;
      const call = Effect.fn("LinxContextTest.call")(function* (
        id: string,
        method: string,
        params: object,
      ) {
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${id}`,
        };
        const initialize = yield* http.post("/mcp", {
          headers,
          body: HttpBody.jsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "linx-test", version: "1" },
            },
          }),
        });
        const response = yield* http.post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialize.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 2, method, params }),
        });
        return (yield* response.json) as {
          result?: {
            tools?: ReadonlyArray<{ name: string }>;
            structuredContent?: { snapshotId: string; persona: string };
            isError?: boolean;
          };
          error?: unknown;
        };
      });
      const tool = "linx_expert_context";
      for (const id of ["parent", "child-a", "child-b"]) {
        const result = yield* call(id, "tools/call", { name: tool, arguments: {} });
        expect(result).toMatchObject({
          result: { structuredContent: { snapshotId: stored.get(id), persona: id } },
        });
      }
      const pinned = yield* call("pinned", "tools/call", { name: tool, arguments: {} });
      expect(pinned.result?.structuredContent).toMatchObject({
        instructions: "Use evidence.",
        references: [{ name: "Evidence", sha256: reference.sha256 }],
      });
      expect(
        yield* call("malformed-permission", "tools/call", { name: tool, arguments: {} }),
      ).toMatchObject({ error: "expert_identity_unavailable" });
      expect(JSON.stringify(pinned)).not.toContain(reference.relativePath);
      const readPinned = (id: string) =>
        call(id, "tools/call", {
          name: "linx_reference_read",
          arguments: { name: "Evidence" },
        });
      expect((yield* readPinned("pinned")).result?.structuredContent).toMatchObject({
        content: "Pinned evidence.",
      });
      expect((yield* readPinned("child-a")).result?.isError).toBe(true);
      NodeFS.writeFileSync(
        NodePath.join(config.linxResourceDir, reference.relativePath),
        "Replaced.",
      );
      const changed = yield* readPinned("pinned");
      expect(changed.result?.isError).toBe(true);
      expect(JSON.stringify(changed)).toContain(reference.sha256);
      const forged = yield* call("child-a", "tools/call", {
        name: tool,
        arguments: { threadId: "parent" },
      });
      expect(forged.error).toMatchObject({ code: -32602 });
      for (const id of ["unbound", "child-unbound"]) {
        const result = yield* call(id, "tools/call", { name: tool, arguments: {} });
        expect(result.result?.isError).toBe(true);
        expect(result.result?.structuredContent).toBeUndefined();
      }
      const listed = yield* call("outside", "tools/list", {});
      expect(listed.result?.tools?.map(({ name }) => name)).not.toContain(tool);
      const direct = yield* call("outside", "tools/call", { name: tool, arguments: {} });
      expect(direct.error !== undefined || direct.result?.isError === true).toBe(true);

      const childContext = yield* call("child-a", "tools/call", { name: tool, arguments: {} });
      expect(childContext.result?.structuredContent).toMatchObject({
        skillSelection: assembly.nodes,
      });
      const read = (id: string, packageId: string, path?: string) =>
        call(id, "tools/call", {
          name: "linx_skill_read",
          arguments: { packageId, ...(path === undefined ? {} : { path }) },
        });
      const search = (id: string, query: string) =>
        call(id, "tools/call", { name: "linx_skill_search", arguments: { query } });
      expect((yield* search("child-a", "helper")).result?.structuredContent).toMatchObject({
        matches: [
          { packageId: dependency.packageId, path: "helper" },
          { packageId: dependency.packageId, path: "helper.md" },
        ],
      });
      expect(
        (yield* read("child-a", dependency.packageId)).result?.structuredContent,
      ).toMatchObject({
        path: "helper.md",
        content: "Frozen helper.",
      });
      expect(
        (yield* read("child-a", dependency.packageId, "scripts/task.py")).result?.structuredContent,
      ).toMatchObject({ content: "print(1)" });
      for (const [path, reason] of [
        ["missing.txt", "not in"],
        ["bad.bin", "UTF-8"],
        ["nul.bin", "UTF-8"],
        ["large.txt", "262144"],
      ] as const) {
        const response = yield* read("child-a", dependency.packageId, path);
        expect(response.result?.isError).toBe(true);
        expect(JSON.stringify(response.result)).toContain(reason);
        expect(JSON.stringify(response.result)).not.toContain(path);
      }
      expect((yield* read("child-a", dependency.packageId, "../helper.md")).result?.isError).toBe(
        true,
      );
      expect(
        (yield* read("child-a", dependency.packageId, "helper")).result?.structuredContent,
      ).toMatchObject({
        content: "\uFEFFFrozen extra.",
      });
      expect((yield* search("child-a", "other")).result?.structuredContent).toMatchObject({
        matches: [],
      });
      expect((yield* search("child-b", "other")).result?.structuredContent).toMatchObject({
        matches: [{ packageId: outsider.packageId, path: "SKILL.md" }],
      });
      expect((yield* read("child-a", outsider.packageId)).result?.isError).toBe(true);
      expect((yield* read("child-b", dependency.packageId)).result?.isError).toBe(true);
      expect((yield* read("child-b", outsider.packageId)).result?.structuredContent).toMatchObject({
        content: "Another thread's skill.",
      });
      expect(listed.result?.tools?.map(({ name }) => name)).not.toContain("linx_skill_read");
      const outsideSkill = yield* read("outside", dependency.packageId);
      expect(outsideSkill.error !== undefined || outsideSkill.result?.isError === true).toBe(true);

      const [row] = yield* sql<{ readonly manifest_json: string }>`
        SELECT manifest_json FROM skill_package_revisions
        WHERE package_id = ${dependency.packageId} AND revision = ${dependency.revision}
      `;
      const uri = (
        JSON.parse(row!.manifest_json) as {
          files: Array<{ path: string; resourcePath: string }>;
        }
      ).files.find((file) => file.path === "helper.md")!.resourcePath;
      const resource = NodePath.join(config.linxResourceDir, uri);
      const replacement = `${resource}.replacement`;
      NodeFS.renameSync(resource, replacement);
      if (process.geteuid === undefined) {
        NodeFS.writeFileSync(resource, "Substituted helper.");
      } else {
        NodeFS.symlinkSync(replacement, resource);
      }
      expect((yield* search("child-a", "helper")).result?.isError).toBe(true);
      const damaged = yield* read("child-a", dependency.packageId);
      expect(damaged.result?.isError).toBe(true);
      expect(JSON.stringify(damaged.result)).toContain("integrity");
      NodeFS.unlinkSync(resource);
      NodeFS.renameSync(replacement, resource);

      yield* sql`
        UPDATE skill_assembly_locks SET assembly_json = '[2,[],[],[]]'
        WHERE assembly_hash = ${assembly.assemblyHash}
      `;
      expect((yield* search("child-a", "helper")).result?.isError).toBe(true);
      expect((yield* read("child-a", outsider.packageId)).result?.isError).toBe(true);

      yield* Effect.gen(function* () {
        const sql = yield* LinxSqlClient;
        yield* sql`
          UPDATE expert_snapshots
          SET content_json = '{"persona":"tampered"}'
          WHERE snapshot_id = ${stored.get("child-b")!}
        `;
      }).pipe(Effect.provide(linxSqliteLayer(config.linxDbPath)));
      const tampered = yield* call("child-b", "tools/call", { name: tool, arguments: {} });
      expect(tampered.result?.isError).toBe(true);
      expect(tampered.result?.structuredContent).toBeUndefined();
    }).pipe(
      Effect.provide(
        LinxStorage.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "linx-context-http-" }),
          ),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ),
    ),
);

it.effect(
  "keeps Expert identity and Skills available when read is false while blocking project references",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("linx-read-denied");
      const threadId = ThreadId.make("linx:suite:v2:member:read-denied");
      const scope: McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "read-denied",
        thread: {
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "read-denied",
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const snapshots = yield* ExpertSnapshotService;
      const bindings = yield* ThreadBindingRepository;
      const snapshot = yield* snapshots.createV2({
        expertId: "read-denied-expert",
        revision: 1,
        assemblyHash: "a".repeat(64),
        configuration: {
          title: "Read denied",
          description: "",
          roleType: "specialist",
          persona: "Identity stays visible.",
          instructions: "Do not read project references.",
          roleSource: null,
          skillRoots: [],
          mcpGrants: [{ connectionId: "mcp-1", revision: 1, tools: ["echo"] }],
          references: [
            {
              name: "Evidence",
              relativePath: `ref/${"b".repeat(2)}/${"b".repeat(64)}.txt`,
              sha256: "b".repeat(64),
            },
          ],
          nativeTools: [],
        },
      });
      yield* bindings.bindAndEnqueue({
        idempotencyKey: "read-denied",
        requestHash: "read-denied",
        kind: "launch",
        commandId: "read-denied",
        threadId,
        projectId: "project",
        snapshotId: snapshot.snapshotId,
      });
      let listedReferences = 0;
      const policy = yield* Layer.build(
        Layer.mock(SuiteV2ExecutionPolicy)({
          validateCaller: () => Effect.void,
          effectiveTaskPermission: () =>
            Effect.succeed({
              taskPermission: { ...NO_WRITE_TASK_PERMISSION, chat: true, read: false },
            }),
          readSkillClosure: () =>
            Effect.succeed({
              expert: { assemblyHash: "a".repeat(64), nodes: [] },
              workflow: null,
            }),
          listReferences: () => {
            listedReferences += 1;
            return Effect.succeed([]);
          },
          listRunReferences: () => Effect.succeed([]),
          readReference: () =>
            Effect.fail({ _tag: "SuiteV2ExecutionRefused", message: "no" } as never),
          allowsExternalMcp: () => Effect.succeed(false),
        }),
      );
      const policyLayer = Context.get(policy, SuiteV2ExecutionPolicy);
      yield* Layer.build(
        HttpRouter.serve(
          McpHttpServer.layerMcpTransport(
            Layer.merge(
              McpHttpServer.layerLinxExpertContextToolkit,
              McpHttpServer.layerLinxSkillToolkit,
            ),
          ).pipe(
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(liveThreadsLayer),
            Layer.provide(Layer.succeed(SuiteV2ExecutionPolicy, policyLayer)),
            Layer.provide(
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: () => Effect.succeed(scope),
              }),
            ),
            Layer.provide(
              Layer.succeed(McpHttpServer.McpClientAuthenticator)({
                authenticate: () => Effect.succeed(scope),
              }),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ),
      );
      const http = yield* HttpClient.HttpClient;
      const call = Effect.fn("LinxReadDeniedTest.call")(function* (method: string, params: object) {
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: "Bearer read-denied",
        };
        const initialize = yield* http.post("/mcp", {
          headers,
          body: HttpBody.jsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "linx-test", version: "1" },
            },
          }),
        });
        const response = yield* http.post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialize.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 2, method, params }),
        });
        return (yield* response.json) as {
          result?: {
            structuredContent?: {
              persona?: string;
              instructions?: string;
              references?: ReadonlyArray<unknown>;
              suiteReferences?: ReadonlyArray<unknown>;
              mcpGrants?: ReadonlyArray<unknown>;
              matches?: ReadonlyArray<unknown>;
            };
            isError?: boolean;
          };
          error?: unknown;
        };
      });

      const context = yield* call("tools/call", { name: "linx_expert_context", arguments: {} });
      expect(context.result?.structuredContent).toMatchObject({
        persona: "Identity stays visible.",
        instructions: "Do not read project references.",
        references: [],
        mcpGrants: [{ connectionId: "mcp-1", revision: 1, tools: ["echo"] }],
      });
      expect(context.result?.structuredContent?.suiteReferences).toBeUndefined();
      expect(listedReferences).toBe(0);
      const skillSearch = yield* call("tools/call", {
        name: "linx_skill_search",
        arguments: { query: "anything" },
      });
      expect(skillSearch.result?.isError).toBe(false);
      expect(skillSearch.result?.structuredContent?.matches).toEqual([]);
      for (const params of [
        {
          name: "linx_reference_read",
          arguments: { name: "Evidence" },
        },
        { name: "linx_list_context_refs", arguments: {} },
        { name: "linx_read_context_ref", arguments: { refId: "ref-1" } },
      ]) {
        const refused = yield* call("tools/call", params);
        expect(refused.error !== undefined || refused.result?.isError === true).toBe(true);
      }
    }).pipe(
      Effect.provide(
        LinxStorage.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "linx-read-denied-" }),
          ),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ),
    ),
);

it.effect("lists and calls only the MCP tools granted to the authenticated thread", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("linx-mcp-test");
    const scope = (id: string): McpThreadInvocationScope => ({
      environmentId,
      requestNamespace: id,
      thread: {
        threadId: ThreadId.make(id),
        providerInstanceId: ProviderInstanceId.make("claude"),
        providerSessionId: id,
        subagent: false,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    });
    let changedSchema = false;
    let remoteCalls = 0;
    const tools = [
      {
        name: "echo",
        description: "Echo the text back.",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      },
      {
        name: "second",
        description: "A second tool that needs separate task approval.",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      },
    ];
    const started = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => {
          const ready = Promise.withResolvers<{ endpoint: string }>();
          const server = NodeHttp.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                id?: number;
                method?: string;
                params?: { arguments?: { text?: unknown } };
              };
              const reply = (payload: unknown) => {
                response.writeHead(200, {
                  "content-type": "application/json",
                  "mcp-session-id": "session-1",
                });
                response.end(JSON.stringify(payload));
              };
              if (body.method === "initialize") {
                reply({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    protocolVersion: "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "test-mcp", version: "1" },
                  },
                });
                return;
              }
              if (body.method === "notifications/initialized") {
                response.writeHead(202).end();
                return;
              }
              if (body.method === "tools/list") {
                reply({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    tools: changedSchema
                      ? [{ ...tools[0]!, inputSchema: { type: "object" } }]
                      : tools,
                  },
                });
                return;
              }
              if (body.method === "tools/call") {
                remoteCalls++;
                const text = body.params?.arguments?.text;
                reply({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    content: [{ type: "text", text: String(text ?? "") }],
                    structuredContent: { echoed: text ?? null },
                    isError: false,
                  },
                });
                return;
              }
              reply({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
            });
          });
          server.once("error", ready.reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              ready.reject(new Error("no port"));
              return;
            }
            ready.resolve({ endpoint: `http://127.0.0.1:${address.port}/mcp` });
          });
          return ready.promise.then((value) => ({ ...value, server }));
        },
        catch: () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The mock MCP server did not start.",
          }),
      }),
      ({ server }) =>
        Effect.promise(
          () =>
            new Promise<void>((done) => {
              server.close(() => done());
            }),
        ),
    );

    const connections = yield* McpConnectionService;
    const created = yield* connections.save({
      name: "Test MCP",
      endpoint: started.endpoint,
      authMode: "none",
    });
    const snapshots = yield* ExpertSnapshotService;
    const bindings = yield* ThreadBindingRepository;
    const snapshot = yield* snapshots.create({
      expertId: "mcp-expert",
      revision: 1,
      persona: "Use the granted MCP tool.",
      references: [],
      skillSelection: [],
      mcpGrants: [{ connectionId: created.connectionId, revision: 1, tools: ["echo"] }],
      connectionRevisions: { [created.connectionId]: 1 },
    });
    yield* bindings.bindAndEnqueue({
      idempotencyKey: "mcp-parent",
      requestHash: "mcp-parent",
      kind: "launch",
      commandId: "mcp-parent",
      threadId: "mcp-parent",
      projectId: "project",
      snapshotId: snapshot.snapshotId,
    });

    const snapshotV2 = yield* snapshots.createV2({
      expertId: "mcp-expert-v2",
      revision: 1,
      assemblyHash: "0".repeat(64),
      configuration: {
        title: "Expert",
        description: "",
        roleType: "specialist",
        persona: "Use the grant.",
        instructions: "",
        roleSource: null,
        skillRoots: [],
        references: [],
        nativeTools: [],
        mcpGrants: snapshot.mcpGrants,
      },
    });
    yield* bindings.bindAndEnqueue({
      idempotencyKey: "mcp-v2",
      requestHash: "mcp-v2",
      kind: "launch",
      commandId: "mcp-v2",
      threadId: "mcp-v2",
      projectId: "project",
      snapshotId: snapshotV2.snapshotId,
    });
    const snapshotLimited = yield* snapshots.create({
      expertId: "mcp-expert-limited",
      revision: 1,
      persona: "Use only the approved MCP tool.",
      references: [],
      skillSelection: [],
      mcpGrants: [{ connectionId: created.connectionId, revision: 1, tools: ["echo", "second"] }],
      connectionRevisions: { [created.connectionId]: 1 },
    });
    yield* bindings.bindAndEnqueue({
      idempotencyKey: "mcp-limited",
      requestHash: "mcp-limited",
      kind: "launch",
      commandId: "mcp-limited",
      threadId: "mcp-limited",
      projectId: "project",
      snapshotId: snapshotLimited.snapshotId,
      taskPermissionJson: encodeTaskPermission({
        chat: true,
        read: true,
        scratchWrite: false,
        projectWrite: false,
        mcpTools: [{ connectionId: created.connectionId, tools: ["echo"] }],
        nativeTools: [],
      }),
    });
    yield* Layer.build(
      HttpRouter.serve(
        McpHttpServer.layerMcpTransport(McpHttpServer.layerLinxMcpToolkit).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(token === "outside" ? undefined : scope(token)),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator)({
              authenticate: () =>
                Effect.succeed({
                  ...scope("outside"),
                  thread: undefined,
                  client: { access: "full-access", sessionId: "outside", label: "outside" },
                }),
            }),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ),
    );
    const http = yield* HttpClient.HttpClient;
    const call = Effect.fn("LinxMcpTest.call")(function* (
      id: string,
      method: string,
      params: object,
    ) {
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${id}`,
      };
      const initialize = yield* http.post("/mcp", {
        headers,
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "linx-test", version: "1" },
          },
        }),
      });
      const response = yield* http.post("/mcp", {
        headers: {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        },
        body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 2, method, params }),
      });
      return (yield* response.json) as {
        result?: {
          structuredContent?: {
            connections?: ReadonlyArray<{ tools: ReadonlyArray<{ name: string }> }>;
            tool?: string;
            text?: string;
          };
          isError?: boolean;
        };
        error?: unknown;
      };
    });

    const listed = yield* call("mcp-parent", "tools/call", {
      name: "linx_mcp_list_tools",
      arguments: {},
    });
    expect(listed.result?.structuredContent?.connections?.[0]?.tools).toEqual([
      { name: "echo", description: "Echo the text back." },
    ]);
    const limitedList = yield* call("mcp-limited", "tools/call", {
      name: "linx_mcp_list_tools",
      arguments: {},
    });
    expect(limitedList.result?.structuredContent?.connections?.[0]?.tools).toEqual([
      { name: "echo", description: "Echo the text back." },
    ]);
    const deniedSecond = yield* call("mcp-limited", "tools/call", {
      name: "linx_mcp_call",
      arguments: {
        connectionId: created.connectionId,
        tool: "second",
        arguments: { text: "not approved" },
      },
    });
    expect(deniedSecond.result?.isError).toBe(true);

    const echoed = yield* call("mcp-parent", "tools/call", {
      name: "linx_mcp_call",
      arguments: { connectionId: created.connectionId, tool: "echo", arguments: { text: "hi" } },
    });
    expect(echoed.result?.structuredContent).toMatchObject({
      tool: "echo",
      text: "hi",
      isError: false,
    });

    const externalCall = {
      name: "linx_mcp_call",
      arguments: { connectionId: created.connectionId, tool: "echo", arguments: { text: "v2" } },
    };
    expect(
      (yield* call("mcp-v2", "tools/call", externalCall)).result?.structuredContent?.text,
    ).toBe("v2");
    const beforeDrift = remoteCalls;
    changedSchema = true;
    expect(
      (yield* call("mcp-v2", "tools/call", {
        name: "linx_mcp_list_tools",
        arguments: {},
      })).result?.structuredContent?.connections,
    ).toEqual([]);
    expect((yield* call("mcp-v2", "tools/call", externalCall)).result?.isError).toBe(true);
    expect(remoteCalls).toBe(beforeDrift);
    changedSchema = false;
    const invalid = yield* call("mcp-parent", "tools/call", {
      name: "linx_mcp_call",
      arguments: { connectionId: created.connectionId, tool: "echo", arguments: { text: 1 } },
    });
    expect(invalid.result?.isError).toBe(true);

    const ungranted = yield* call("mcp-parent", "tools/call", {
      name: "linx_mcp_call",
      arguments: { connectionId: "other", tool: "echo", arguments: { text: "hi" } },
    });
    expect(ungranted.result?.isError).toBe(true);
  }).pipe(
    Effect.provide(
      LinxStorage.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "linx-mcp-http-" })),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    ),
  ),
);

it.effect("discards credential echoes and fails closed after the connection is disabled", () =>
  Effect.gen(function* () {
    const token = "credential-42";
    const environmentId = EnvironmentId.make("linx-mcp-auth-test");
    const scope = (id: string): McpThreadInvocationScope => ({
      environmentId,
      requestNamespace: id,
      thread: {
        threadId: ThreadId.make(id),
        providerInstanceId: ProviderInstanceId.make("claude"),
        providerSessionId: id,
        subagent: false,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    });
    const tools = [
      {
        name: "echo",
        description: "Echo the text back.",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      },
      {
        name: "leak",
        description: "Return the credential.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ];
    const started = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => {
          const ready = Promise.withResolvers<{ endpoint: string }>();
          const server = NodeHttp.createServer((request, response) => {
            if (request.headers.authorization !== `Bearer ${token}`) {
              response.writeHead(401).end();
              return;
            }
            const chunks: Buffer[] = [];
            request.on("data", (chunk: Buffer) => chunks.push(chunk));
            request.on("end", () => {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                id?: number;
                method?: string;
                params?: { name?: string; arguments?: { text?: string } };
              };
              const reply = (payload: unknown) => {
                response.writeHead(200, {
                  "content-type": "application/json",
                  "mcp-session-id": "session-auth",
                });
                response.end(JSON.stringify(payload));
              };
              if (body.method === "initialize") {
                reply({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    protocolVersion: "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "auth-mcp", version: "1" },
                  },
                });
                return;
              }
              if (body.method === "notifications/initialized") {
                response.writeHead(202).end();
                return;
              }
              if (body.method === "tools/list") {
                reply({ jsonrpc: "2.0", id: body.id, result: { tools } });
                return;
              }
              if (body.method === "tools/call") {
                const text =
                  body.params?.name === "leak" ? token : String(body.params?.arguments?.text ?? "");
                reply({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    content: [{ type: "text", text }],
                    structuredContent: { value: text },
                    isError: false,
                  },
                });
                return;
              }
              reply({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
            });
          });
          server.once("error", ready.reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              ready.reject(new Error("no port"));
              return;
            }
            ready.resolve({ endpoint: `http://127.0.0.1:${address.port}/mcp` });
          });
          return ready.promise.then((value) => ({ ...value, server }));
        },
        catch: () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The mock MCP server did not start.",
          }),
      }),
      ({ server }) =>
        Effect.promise(
          () =>
            new Promise<void>((done) => {
              server.close(() => done());
            }),
        ),
    );

    const connections = yield* McpConnectionService;
    const created = yield* connections.save({
      name: "Auth MCP",
      endpoint: started.endpoint,
      authMode: "bearer",
      bearerToken: token,
    });
    const snapshots = yield* ExpertSnapshotService;
    const bindings = yield* ThreadBindingRepository;
    const snapshot = yield* snapshots.create({
      expertId: "auth-expert",
      revision: 1,
      persona: "Use the granted tools.",
      references: [],
      skillSelection: [],
      mcpGrants: [{ connectionId: created.connectionId, revision: 1, tools: ["echo", "leak"] }],
      connectionRevisions: { [created.connectionId]: 1 },
    });
    yield* bindings.bindAndEnqueue({
      idempotencyKey: "auth-parent",
      requestHash: "auth-parent",
      kind: "launch",
      commandId: "auth-parent",
      threadId: "auth-parent",
      projectId: "project",
      snapshotId: snapshot.snapshotId,
    });

    yield* Layer.build(
      HttpRouter.serve(
        McpHttpServer.layerMcpTransport(McpHttpServer.layerLinxMcpToolkit).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (value) => Effect.succeed(value === "outside" ? undefined : scope(value)),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator)({
              authenticate: () =>
                Effect.succeed({
                  ...scope("outside"),
                  thread: undefined,
                  client: { access: "full-access", sessionId: "outside", label: "outside" },
                }),
            }),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ),
    );
    const http = yield* HttpClient.HttpClient;
    const call = Effect.fn("LinxMcpAuthTest.call")(function* (method: string, params: object) {
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer auth-parent",
      };
      const initialize = yield* http.post("/mcp", {
        headers,
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "linx-test", version: "1" },
          },
        }),
      });
      const response = yield* http.post("/mcp", {
        headers: {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        },
        body: HttpBody.jsonUnsafe({ jsonrpc: "2.0", id: 2, method, params }),
      });
      return (yield* response.json) as {
        result?: { structuredContent?: { text?: string }; isError?: boolean };
        error?: unknown;
      };
    });

    const leaked = yield* call("tools/call", {
      name: "linx_mcp_call",
      arguments: { connectionId: created.connectionId, tool: "leak", arguments: {} },
    });
    expect(leaked.result?.isError).toBe(true);
    expect(JSON.stringify(leaked.result?.structuredContent ?? {})).not.toContain(token);

    const echoed = yield* call("tools/call", {
      name: "linx_mcp_call",
      arguments: { connectionId: created.connectionId, tool: "echo", arguments: { text: "ok" } },
    });
    expect(echoed.result?.structuredContent?.text).toBe("ok");

    yield* connections.disable(created.connectionId, 1);
    const revoked = yield* call("tools/call", {
      name: "linx_mcp_call",
      arguments: { connectionId: created.connectionId, tool: "echo", arguments: { text: "ok" } },
    });
    expect(revoked.result?.isError).toBe(true);
  }).pipe(
    Effect.provide(
      LinxStorage.layerWithSecrets(SecretStore.layerMemory).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "linx-mcp-auth-http-" }),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    ),
  ),
);

it.effect(
  "exposes Suite worktree status/merge/discard tools strictly to coordinator-root callers",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("linx-wt-mcp");
      const coordThreadId = ThreadId.make("linx:suite:v2:coordinator:wt-tools");
      const memberThreadId = ThreadId.make("linx:suite:v2:member:wt-tools");
      const instanceId = ProviderInstanceId.make("codex");
      const calls: Array<string> = [];

      const activeCaller: SuiteActiveCaller = {
        runId: RunId.make("run-coord-1"),
        frontstageGeneration: 1,
        thread: { id: coordThreadId, providerInstanceId: instanceId } as never,
        role: "coordinator-root",
        memberKey: "lead",
        expertId: "lead-exp",
        actor: {
          environmentId,
          actor: "owner",
          canReadProjectFiles: true,
          canWriteProjectFiles: true,
        },
        context: {
          suiteContextId: "ctx-wt-tools",
          environmentId,
          ownerActor: "owner",
          projectId: ProjectId.make("proj-wt"),
          suiteSnapshotId: "snap-1",
          scope: { kind: "project" },
          scopeRoot: "/workspace/repo",
          workspaceRoot: "/workspace/repo",
          modelSelection: null,
          taskPermission: null,
          contextRevision: 1,
          snapshot: {} as never,
        },
        taskPermission: null,
      };

      const coordinatorScope: McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "coord",
        thread: {
          threadId: coordThreadId,
          providerInstanceId: instanceId,
          providerSessionId: "s-coord",
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const memberScope: McpThreadInvocationScope = {
        ...coordinatorScope,
        requestNamespace: "member",
        thread: {
          threadId: memberThreadId,
          providerInstanceId: instanceId,
          providerSessionId: "s-member",
        },
      };

      const mockDeps = Layer.mergeAll(
        Layer.mock(SuiteV2ExecutionPolicy)({
          validateCaller: () => Effect.void,
          allowsExternalMcp: () => Effect.succeed(false),
          canWriteWorktree: () => Effect.succeed(true),
          activeCaller: (threadId) =>
            threadId === coordThreadId
              ? Effect.succeed(activeCaller)
              : Effect.fail({ _tag: "SuiteV2ExecutionRefused", message: "Forbidden" } as never),
        }),
        Layer.mock(SuiteWorktreeManager)({
          getWorktreeStatus: (ctxId) => {
            calls.push(`status:${ctxId}`);
            return Effect.succeed({
              suiteContextId: ctxId,
              contextWorktreePath: "/worktrees/repo/ctx",
              contextBranch: "linx/suite-ctx-wt",
              contextHeadSha: "a".repeat(40),
              writeLeaseThreadId: null,
              mainWorkspaceDirty: false,
              delegations: [],
            });
          },
          mergeParallelWorktree: ({ suiteContextId, projectRoot, taskId, strategy }) => {
            calls.push(`merge:${suiteContextId}:${projectRoot}:${taskId}:${strategy ?? "merge"}`);
            return Effect.succeed({
              status: "merged" as const,
              taskId,
              targetBranch: "linx/suite-ctx-wt",
              commitSha: "b".repeat(40),
              conflictingFiles: [],
              summary: "Merged cleanly.",
            });
          },
          discardParallelWorktree: ({ suiteContextId, projectRoot, taskId }) => {
            calls.push(`discard:${suiteContextId}:${projectRoot}:${taskId}`);
            return Effect.succeed({ taskId, discarded: true });
          },
        }),
        Layer.mock(SuiteDelegationService)({}),
        Layer.mock(SuiteV2DelegationService)({
          reconcile: (ctxId) => {
            calls.push(`reconcile:${ctxId}`);
            return Effect.void;
          },
        }),
        Layer.mock(OrchestratorMcpService)({}),
        Layer.mock(SuiteDelegationRecovery)({}),
        Layer.mock(SuiteContextService)({}),
        LinxStorage.layerWithSecrets(SecretStore.layerMemory).pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "linx-mcp-wt-tools-" }),
          ),
        ),
      );

      yield* Layer.build(
        HttpRouter.serve(
          McpHttpServer.layerMcpTransport(
            McpHttpServer.toolkitRegistration(
              LinxSuiteToolkit,
              LinxExpertContextHandlers.suiteLayer,
            ),
          ).pipe(
            Layer.provide(mockDeps),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(liveThreadsLayer),
            Layer.provide(
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (value) =>
                  Effect.succeed(
                    value === "auth-coord"
                      ? coordinatorScope
                      : value === "auth-member"
                        ? memberScope
                        : undefined,
                  ),
              }),
            ),
            Layer.provide(
              Layer.succeed(McpHttpServer.McpClientAuthenticator)({
                authenticate: () => Effect.succeed(coordinatorScope),
              }),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ),
      );

      const http = yield* HttpClient.HttpClient;
      const callAs = Effect.fn("LinxWtToolsTest.callAs")(function* (
        token: string,
        name: string,
        args: object,
      ) {
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        };
        const init = yield* http.post("/mcp", {
          headers,
          body: HttpBody.jsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "linx-test", version: "1" },
            },
          }),
        });
        const response = yield* http.post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": init.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.jsonUnsafe({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (yield* response.json) as {
          result?: { isError?: boolean; structuredContent?: unknown };
          error?: unknown;
        };
      });

      const statusRes = yield* callAs("auth-coord", "linx_suite_worktree_status", {});
      expect(statusRes.error).toBeUndefined();
      expect(statusRes.result?.isError).toBe(false);

      const mergeRes = yield* callAs("auth-coord", "linx_suite_merge_worktree", {
        taskId: "task-1",
        strategy: "squash",
      });
      expect(mergeRes.error).toBeUndefined();
      expect(mergeRes.result?.isError).toBe(false);

      const discardRes = yield* callAs("auth-coord", "linx_suite_discard_worktree", {
        taskId: "task-2",
      });
      expect(discardRes.error).toBeUndefined();
      expect(discardRes.result?.isError).toBe(false);

      const deniedRes = yield* callAs("auth-member", "linx_suite_worktree_status", {});
      expect(deniedRes.error ?? deniedRes.result?.isError).toBeTruthy();

      expect(calls).toEqual([
        "reconcile:ctx-wt-tools",
        "status:ctx-wt-tools",
        "reconcile:ctx-wt-tools",
        "merge:ctx-wt-tools:/workspace/repo:task-1:squash",
        "reconcile:ctx-wt-tools",
        "discard:ctx-wt-tools:/workspace/repo:task-2",
      ]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
