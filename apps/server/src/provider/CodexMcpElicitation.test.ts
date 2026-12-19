import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  describeMcpElicitation,
  shouldAutoAcceptCodexMcpElicitation,
  toMcpElicitationResponse,
} from "./CodexMcpElicitation.ts";

describe("Codex MCP elicitation approvals", () => {
  const request = {
    mode: "form",
    message: "Allow ChatGPT to use Safari?",
    serverName: "computer-use",
    threadId: "provider-thread-1",
    turnId: "turn-1",
    _meta: {
      app_name: "Safari",
      persist: ["session", "always"],
    },
    requestedSchema: {
      type: "object",
      properties: {
        approval: {
          type: "string",
          oneOf: [
            { const: "once", title: "Allow once" },
            { const: "session", title: "Allow for this session" },
            { const: "always", title: "Always allow Safari" },
          ],
        },
      },
      required: ["approval"],
    },
  } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

  it("preserves the app name and advertised persistence choices", () => {
    NodeAssert.deepStrictEqual(describeMcpElicitation(request), {
      appName: "Safari",
      options: [
        { decision: "cancel", label: "Cancel" },
        { decision: "decline", label: "Decline" },
        { decision: "acceptForSession", label: "Allow for this session" },
        { decision: "acceptAlways", label: "Always allow Safari" },
        { decision: "accept", label: "Approve" },
      ],
    });
  });

  it("returns the accepted form option to Codex", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "accept"), {
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("returns session-scoped approval in the MCP response", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "acceptForSession"), {
      action: "accept",
      _meta: { persist: "session" },
      content: { approval: "session" },
    });
  });

  // regression: #8058 show Codex app access approval prompts
  it("returns persistent approval in the MCP response", () => {
    NodeAssert.deepStrictEqual(toMcpElicitationResponse(request, "acceptAlways"), {
      action: "accept",
      _meta: { persist: "always" },
      content: { approval: "always" },
    });
  });

  it("declines required form fields that an approval prompt cannot collect", () => {
    const inputRequest = {
      ...request,
      requestedSchema: {
        type: "object",
        properties: {
          email: { type: "string", format: "email" },
        },
        required: ["email"],
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(inputRequest, "accept"), {
      action: "cancel",
    });
  });

  it("does not approve URL elicitations without opening their requested URL", () => {
    const urlRequest = {
      mode: "url",
      message: "Finish signing in to continue.",
      serverName: "computer-use",
      threadId: "provider-thread-1",
      turnId: "turn-1",
      elicitationId: "sign-in-1",
      url: "https://example.com/authorize",
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(toMcpElicitationResponse(urlRequest, "accept"), {
      action: "cancel",
    });
  });

  it("omits persistence choices that cannot satisfy required form fields", () => {
    const onceOnlyRequest = {
      ...request,
      _meta: { app_name: "Safari", persist: ["session", "always"] },
      requestedSchema: {
        type: "object",
        properties: {
          approval: {
            type: "string",
            enum: ["once"],
          },
        },
        required: ["approval"],
      },
    } satisfies EffectCodexSchema.McpServerElicitationRequestParams;

    NodeAssert.deepStrictEqual(describeMcpElicitation(onceOnlyRequest).options, [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      { decision: "accept", label: "Approve" },
    ]);
  });

  it("auto-accepts Expert t3-code elicitations for approvalPolicy never or full-access and rejects replay", () => {
    NodeAssert.equal(
      shouldAutoAcceptCodexMcpElicitation({
        expert: true,
        serverName: "t3-code",
        runtimePolicy: { runtimeMode: "approval-required", approvalPolicy: "never" },
      }),
      true,
    );
    NodeAssert.equal(
      shouldAutoAcceptCodexMcpElicitation({
        expert: true,
        serverName: "t3-code",
        runtimePolicy: { runtimeMode: "full-access" },
      }),
      true,
    );
    for (const denied of [
      {
        expert: true,
        serverName: "t3-code",
        runtimePolicy: { runtimeMode: "approval-required" as const },
      },
      {
        expert: true,
        serverName: "other-mcp",
        runtimePolicy: {
          runtimeMode: "full-access" as const,
          approvalPolicy: "never" as const,
        },
      },
      {
        expert: true,
        serverName: "t3-code",
        runtimePolicy: {
          runtimeMode: "full-access" as const,
          approvalPolicy: "never" as const,
          isolatedReplayInputSha256: "a".repeat(64),
        },
      },
      {
        expert: false,
        serverName: "t3-code",
        runtimePolicy: {
          runtimeMode: "approval-required" as const,
          approvalPolicy: "never" as const,
        },
      },
      {
        expert: false,
        serverName: "browser",
        runtimePolicy: {
          runtimeMode: "full-access" as const,
          isolatedReplayInputSha256: "a".repeat(64),
        },
      },
    ]) {
      NodeAssert.equal(shouldAutoAcceptCodexMcpElicitation(denied), false);
    }
    NodeAssert.equal(
      shouldAutoAcceptCodexMcpElicitation({
        expert: false,
        serverName: "browser",
        runtimePolicy: { runtimeMode: "full-access" },
      }),
      true,
    );
  });
});
