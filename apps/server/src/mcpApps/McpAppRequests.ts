import {
  McpAppRequestError,
  type McpAppCallToolInput,
  type McpAppCallToolResult,
  type McpAppReadResourceInput,
  type McpAppReadResourceResult,
  type McpAppToolInfo,
  type McpAppToolInfoInput,
  type McpAppUpdateModelContextInput,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { mcpAppToolCallableByApp, type McpAppReference } from "@t3tools/shared/mcpApp";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { suiteThreadRole } from "../linx/suite/SuiteExecutionPolicy.ts";
import {
  isMalformedStoredTaskPermission,
  taskPermissionAllowsMcpTool,
} from "../linx/suite/SuiteTaskPermission.ts";
import { suiteV2ThreadRole } from "../linx/suite/SuiteThreadRole.ts";
import * as SuiteV2ExecutionPolicy from "../linx/suite/SuiteV2ExecutionPolicy.ts";
import { isStandaloneExpertThread } from "../linx/thread/StandaloneExpertPolicy.ts";
import * as ThreadBindingRepository from "../linx/thread/ThreadBindingRepository.ts";
import * as McpConnectionService from "../linx/mcp/McpConnectionService.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

/** Reports stopped sessions without starting them; app views must not spend provider turns. */
export class McpAppRequests extends Context.Service<
  McpAppRequests,
  {
    readonly callTool: (
      input: McpAppCallToolInput,
    ) => Effect.Effect<McpAppCallToolResult, McpAppRequestError>;
    readonly toolInfo: (
      input: McpAppToolInfoInput,
    ) => Effect.Effect<McpAppToolInfo, McpAppRequestError>;
    readonly readResource: (
      input: McpAppReadResourceInput,
    ) => Effect.Effect<McpAppReadResourceResult, McpAppRequestError>;
    readonly updateModelContext: (
      input: McpAppUpdateModelContextInput,
    ) => Effect.Effect<void, McpAppRequestError>;
  }
>()("t3/mcpApps/McpAppRequests") {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8 = new TextEncoder();

const readOnlyHint = (tool: ProviderAdapter.ProviderAdapterMcpTool) =>
  Predicate.isObject(tool.annotations) && tool.annotations.readOnlyHint === true;

const toolTitle = (tool: ProviderAdapter.ProviderAdapterMcpTool) =>
  Predicate.isObject(tool.annotations) && typeof tool.annotations.title === "string"
    ? tool.annotations.title
    : undefined;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const modelContext = yield* McpAppModelContext.McpAppModelContext;

  const fail = (threadId: ThreadId, reason: McpAppRequestError["reason"], cause?: unknown) =>
    new McpAppRequestError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });
  const adapterFailure = (threadId: ThreadId) => (cause: ProviderAdapter.ProviderAdapterError) =>
    fail(
      threadId,
      cause._tag === "ProviderAdapterSessionStoppedError" ? "session-stopped" : "request-failed",
      cause,
    );

  const resolveApp = Effect.fn("McpAppRequests.resolveApp")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) {
    const item = yield* orchestrator
      .getTurnItem({ threadId: input.threadId, itemId: input.itemId })
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
    const app: McpAppReference | undefined =
      item?.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
    if (item === null || app === undefined || item.providerThreadId === null) {
      return yield* fail(input.threadId, "not-an-app");
    }
    return { app, providerThreadId: item.providerThreadId };
  });

  const resolveProviderThread = Effect.fn("McpAppRequests.resolveProviderThread")(
    function* (input: { readonly threadId: ThreadId; readonly itemId: TurnItemId }) {
      const { app, providerThreadId } = yield* resolveApp(input);
      const projection = yield* threadManagement
        .getThreadRecords(input.threadId, ["providerThreads"])
        .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === providerThreadId,
      );
      return { app, providerThread };
    },
  );

  const resolve = Effect.fn("McpAppRequests.resolve")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) {
    const { app, providerThread } = yield* resolveProviderThread(input);
    if (providerThread?.providerSessionId == null) {
      return yield* fail(input.threadId, "session-stopped");
    }
    const runtime = Option.getOrUndefined(
      yield* providerSessions
        .get(providerThread.providerSessionId)
        .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause))),
    );
    if (runtime === undefined) return yield* fail(input.threadId, "session-stopped");
    const mcpApps: ProviderAdapter.ProviderAdapterMcpApps | undefined = runtime.mcpApps;
    if (mcpApps === undefined) return yield* fail(input.threadId, "provider-unsupported");
    return { app, providerThread, mcpApps };
  });

  const resolveTaskPermission = Effect.fn("McpAppRequests.resolveTaskPermission")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly providerInstanceId?: ProviderInstanceId;
    }) {
      const v2Role = suiteV2ThreadRole(input.threadId);
      const standaloneExpert = isStandaloneExpertThread(input.threadId);
      const protectedThread =
        v2Role !== undefined || suiteThreadRole(input.threadId) !== undefined || standaloneExpert;
      const threadBindings = yield* Effect.serviceOption(
        ThreadBindingRepository.ThreadBindingRepository,
      );
      if (Option.isNone(threadBindings)) {
        if (protectedThread) return yield* fail(input.threadId, "permission-denied");
        return { taskPermission: null, externalMcpAllowed: true } as const;
      }
      const binding = yield* threadBindings.value
        .getBinding(input.threadId)
        .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
      if (binding === null) {
        if (protectedThread) return yield* fail(input.threadId, "permission-denied");
        return { taskPermission: null, externalMcpAllowed: true } as const;
      }
      if (isMalformedStoredTaskPermission(binding.taskPermissionJson)) {
        return yield* fail(input.threadId, "permission-denied");
      }
      if (v2Role !== undefined) {
        const suitePolicies = yield* Effect.serviceOption(
          SuiteV2ExecutionPolicy.SuiteV2ExecutionPolicy,
        );
        if (Option.isNone(suitePolicies) || input.providerInstanceId === undefined) {
          return yield* fail(input.threadId, "permission-denied");
        }
        const effective = yield* suitePolicies.value
          .effectiveTaskPermission(input.threadId, input.providerInstanceId)
          .pipe(Effect.result);
        if (effective._tag === "Failure") {
          return yield* fail(input.threadId, "permission-denied");
        }
        const externalMcp = yield* suitePolicies.value
          .allowsExternalMcp(input.threadId, input.providerInstanceId)
          .pipe(Effect.result);
        if (externalMcp._tag === "Failure") {
          return yield* fail(input.threadId, "permission-denied");
        }
        return {
          taskPermission: effective.success.taskPermission,
          externalMcpAllowed: externalMcp.success,
        } as const;
      }
      if (standaloneExpert) {
        const suitePolicies = yield* Effect.serviceOption(
          SuiteV2ExecutionPolicy.SuiteV2ExecutionPolicy,
        );
        if (Option.isNone(suitePolicies) || input.providerInstanceId === undefined) {
          return yield* fail(input.threadId, "permission-denied");
        }
        const identity = yield* suitePolicies.value
          .validateCaller(input.threadId, input.providerInstanceId)
          .pipe(Effect.result);
        if (identity._tag === "Failure") {
          return yield* fail(input.threadId, "permission-denied");
        }
      }
      return {
        taskPermission: binding.taskPermission,
        externalMcpAllowed: true,
      } as const;
    },
  );

  const assertAppAllowed = Effect.fn("McpAppRequests.assertAppAllowed")(function* (
    threadId: ThreadId,
    access: Effect.Success<ReturnType<typeof resolveTaskPermission>>,
    app: McpAppReference,
    tool = app.tool,
  ) {
    const connections = yield* Effect.serviceOption(McpConnectionService.McpConnectionService);
    const connectionIds = Option.isNone(connections)
      ? [app.server]
      : yield* connections.value.list().pipe(
          Effect.mapError((cause) => fail(threadId, "request-failed", cause)),
          Effect.map((entries) => {
            const matches = entries.filter(
              (entry) =>
                entry.connectionId === app.server ||
                entry.name === app.server ||
                entry.logicalServerKey === app.server,
            );
            return matches.length === 0 ? [app.server] : matches.map((entry) => entry.connectionId);
          }),
        );
    if (
      !access.externalMcpAllowed ||
      !connectionIds.some((connectionId) =>
        taskPermissionAllowsMcpTool(access.taskPermission, connectionId, tool),
      )
    ) {
      return yield* fail(threadId, "permission-denied");
    }
  });

  const findTool = Effect.fn("McpAppRequests.findTool")(function* (
    threadId: ThreadId,
    resolved: Effect.Success<ReturnType<typeof resolve>>,
    name: string,
  ) {
    const tools = yield* resolved.mcpApps
      .listTools({ providerThread: resolved.providerThread, server: resolved.app.server })
      .pipe(Effect.mapError(adapterFailure(threadId)));
    return tools.find((tool) => tool.name === name);
  });

  const toolInfo = Effect.fn("McpAppRequests.toolInfo")(function* (input: McpAppToolInfoInput) {
    const resolved = yield* resolve(input);
    const access = yield* resolveTaskPermission({
      threadId: input.threadId,
      providerInstanceId: resolved.providerThread.providerInstanceId,
    });
    yield* assertAppAllowed(input.threadId, access, resolved.app, input.name);
    const tool = yield* findTool(input.threadId, resolved, input.name);
    const title = tool === undefined ? undefined : toolTitle(tool);
    return {
      callable: tool !== undefined && mcpAppToolCallableByApp(tool._meta),
      readOnly: tool !== undefined && readOnlyHint(tool),
      ...(title === undefined ? {} : { title }),
      ...(tool === undefined ? {} : { tool }),
    } satisfies McpAppToolInfo;
  });

  const callTool = Effect.fn("McpAppRequests.callTool")(function* (input: McpAppCallToolInput) {
    const resolved = yield* resolve(input);
    const access = yield* resolveTaskPermission({
      threadId: input.threadId,
      providerInstanceId: resolved.providerThread.providerInstanceId,
    });
    yield* assertAppAllowed(input.threadId, access, resolved.app, input.name);
    // Enforce hidden-tool restrictions server-side; client checks cannot enforce the spec.
    const tool = yield* findTool(input.threadId, resolved, input.name);
    if (tool === undefined || !mcpAppToolCallableByApp(tool._meta)) {
      return yield* fail(input.threadId, "tool-not-callable");
    }
    return yield* resolved.mcpApps
      .callTool({
        providerThread: resolved.providerThread,
        server: resolved.app.server,
        tool: input.name,
        arguments: input.arguments,
      })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const readResource = Effect.fn("McpAppRequests.readResource")(function* (
    input: McpAppReadResourceInput,
  ) {
    const resolved = yield* resolve(input);
    const access = yield* resolveTaskPermission({
      threadId: input.threadId,
      providerInstanceId: resolved.providerThread.providerInstanceId,
    });
    yield* assertAppAllowed(input.threadId, access, resolved.app);
    return yield* resolved.mcpApps
      .readResource({
        providerThread: resolved.providerThread,
        server: resolved.app.server,
        uri: input.uri,
      })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  });

  const descendsFrom = Effect.fn("McpAppRequests.descendsFrom")(function* (
    threadId: ThreadId,
    ancestorId: ThreadId,
  ) {
    const seen = new Set<ThreadId>();
    let current: ThreadId | null = threadId;
    while (current !== null && !seen.has(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
      const records: { readonly thread: OrchestrationV2AppThread } = yield* threadManagement
        .getThreadRecords(current, [])
        .pipe(Effect.mapError((cause) => fail(threadId, "request-failed", cause)));
      const { lineage } = records.thread;
      current = lineage.relationshipToParent === "fork" ? lineage.parentThreadId : null;
    }
    return false;
  });

  const updateModelContext = Effect.fn("McpAppRequests.updateModelContext")(function* (
    input: McpAppUpdateModelContextInput,
  ) {
    const { app, providerThread } = yield* resolveProviderThread(input);
    const access = yield* resolveTaskPermission({
      threadId: input.threadId,
      ...(providerThread === undefined
        ? {}
        : { providerInstanceId: providerThread.providerInstanceId }),
    });
    yield* assertAppAllowed(input.threadId, access, app);
    // Context belongs only to the app's thread or its descendants.
    if (!(yield* descendsFrom(input.conversationThreadId, input.threadId))) {
      return yield* fail(input.threadId, "not-an-app");
    }
    const texts: Array<string> = [];
    for (const block of input.content ?? []) {
      if (!Predicate.isObject(block) || block.type !== "text" || typeof block.text !== "string") {
        return yield* fail(input.threadId, "unsupported-content");
      }
      texts.push(block.text);
    }
    if (input.structuredContent !== undefined) {
      texts.push(encodeJson(input.structuredContent));
    }
    const text = texts.join("\n");
    if (utf8.encode(text).byteLength > McpAppModelContext.MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
      return yield* fail(
        input.threadId,
        "request-failed",
        new Error("Model context is too large."),
      );
    }
    yield* modelContext
      .set({
        threadId: input.conversationThreadId,
        itemId: input.itemId,
        server: app.server,
        tool: app.tool,
        text,
      })
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
  });

  return McpAppRequests.of({ callTool, toolInfo, readResource, updateModelContext });
});

export const layer = Layer.effect(McpAppRequests, make);
