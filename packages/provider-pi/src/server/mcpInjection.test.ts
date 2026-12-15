import { assert, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import {
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  T3_PI_MCP_EXTENSION_PATH_ENV,
  T3_PI_STANDALONE_EXPERT_ENV,
  T3_PI_APPROVAL_POLICY_ENV,
  T3_PI_MCP_BEARER_FILE_ENV,
} from "./mcpExtensionSource.ts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as NodePath from "effect/Path";
import * as NodeFS from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  buildPiRpcLaunch,
  materializePiT3McpExtension,
  resolvePiLaunchArgs,
} from "./mcpInjection.ts";
import { PI_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";

const threadId = ThreadId.make("thread-pi-t3-mcp");

const mcpSession = {
  environmentId: EnvironmentId.make("environment-pi-t3-mcp"),
  threadId,
  providerSessionId: "mcp-session-pi",
  providerInstanceId: ProviderInstanceId.make("pi"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-pi-token",
  browserToolsAvailable: true,
};

describe("pi T3 MCP injection", () => {
  it("isolates Expert tools and prompt sources when Pi opens a persisted session", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: ["--extension", "/host/untrusted.ts", "--approve", "--skill", "/host/skill"],
      environment: {
        [T3_MCP_BEARER_ENV]: "stale-token",
        [T3_PI_APPROVAL_POLICY_ENV]: "never",
      },
      mcpSession,
      extensionPath: "/cache/t3-bridge.ts",
      sessionPath: "/sessions/expert.jsonl",
      standaloneExpertPromptPath: "/run/expert/SYSTEM.md",
      runtimeMode: "full-access",
    });
    assert.includeMembers(
      [...launch.args],
      [
        "/sessions/expert.jsonl",
        "--no-skills",
        "--no-mcp",
        "--no-context-files",
        "--no-extensions",
        "--no-builtin-tools",
        "--no-approve",
        "/run/expert/SYSTEM.md",
        "/cache/t3-bridge.ts",
      ],
    );
    assert.notInclude(launch.args, "/host/untrusted.ts");
    assert.notInclude(launch.args, "/host/skill");
    assert.notInclude(launch.args, "--approve");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-pi-token");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(launch.env[T3_PI_STANDALONE_EXPERT_ENV], "1");
    assert.isUndefined(launch.env[T3_PI_APPROVAL_POLICY_ENV]);

    const suiteLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { [T3_PI_APPROVAL_POLICY_ENV]: "never" },
      mcpSession,
      extensionPath: "/cache/t3-bridge.ts",
      sessionPath: "/sessions/suite.jsonl",
      standaloneExpertPromptPath: "/run/suite/SYSTEM.md",
      approvalPolicy: "never",
      runtimeMode: "approval-required",
    });
    assert.equal(suiteLaunch.env[T3_PI_APPROVAL_POLICY_ENV], "never");

    const regularLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { [T3_PI_APPROVAL_POLICY_ENV]: "never" },
      mcpSession,
      extensionPath: "/cache/t3-bridge.ts",
      approvalPolicy: "never",
      runtimeMode: "approval-required",
    });
    assert.isUndefined(regularLaunch.env[T3_PI_APPROVAL_POLICY_ENV]);
  });

  it("exposes the bearer only through a private file for an admitted native Expert", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/cache/t3-bridge.ts",
      standaloneExpertPromptPath: "/run/expert/SYSTEM.md",
      mcpBearerFilePath: "/private/handoff/bearer",
      approvalPolicy: "never",
      nativeExecution: true,
      runtimeMode: "auto-accept-edits",
    });
    assert.notInclude(launch.args, "--no-builtin-tools");
    assert.isUndefined(launch.env[T3_MCP_BEARER_ENV]);
    assert.equal(launch.env[T3_PI_MCP_BEARER_FILE_ENV], "/private/handoff/bearer");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(launch.env[T3_PI_APPROVAL_POLICY_ENV], "never");

    const autoNativeLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/cache/t3-bridge.ts",
      standaloneExpertPromptPath: "/run/expert/SYSTEM.md",
      nativeExecution: true,
      runtimeMode: "auto",
    });
    assert.equal(autoNativeLaunch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
  });

  it("always adds the permission bridge and configures MCP when available", () => {
    const resolvedArgs = resolvePiLaunchArgs(
      "--extension=/home/user/.pi/agent/extensions/demo.ts --session-dir=/tmp/pi-sessions --provider=anthropic --model=claude-sonnet --tools='' --name=-review --extension-flag=kept",
    );
    assert.isTrue(resolvedArgs.ok);
    if (!resolvedArgs.ok) return;
    const launch = buildPiRpcLaunch({
      launchArgs: resolvedArgs.args,
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "approval-required",
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--extension",
      "/home/user/.pi/agent/extensions/demo.ts",
      "--session-dir",
      "/tmp/pi-sessions",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "--tools",
      "",
      "--name",
      "-review",
      "--extension-flag=kept",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.notInclude(launch.args, "--no-extensions");
    assert.equal(launch.env[T3_MCP_URL_ENV], "http://127.0.0.1:43123/mcp");
    assert.equal(launch.env[T3_MCP_BEARER_ENV], "secret-pi-token");
    assert.equal(launch.env[T3_PI_RUNTIME_MODE_ENV], "approval-required");
    assert.equal(launch.env[T3_PI_MCP_EXTENSION_PATH_ENV], "/tmp/cache/pi-t3-mcp-extension.ts");

    const permissionOnly = buildPiRpcLaunch({
      launchArgs: [],
      environment: {
        [T3_MCP_URL_ENV]: "http://127.0.0.1:9999/stale",
        [T3_MCP_BEARER_ENV]: "stale-token",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: "/stale/extension.ts",
      },
      mcpSession: undefined,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "auto-accept-edits",
    });
    assert.deepEqual(permissionOnly.args, [
      "--mode",
      "rpc",
      "--extension",
      "/tmp/cache/pi-t3-mcp-extension.ts",
    ]);
    assert.isUndefined(permissionOnly.env[T3_MCP_URL_ENV]);
    assert.isUndefined(permissionOnly.env[T3_MCP_BEARER_ENV]);
    assert.equal(permissionOnly.env[T3_PI_RUNTIME_MODE_ENV], "auto-accept-edits");
    assert.equal(
      permissionOnly.env[T3_PI_MCP_EXTENSION_PATH_ENV],
      "/tmp/cache/pi-t3-mcp-extension.ts",
    );
  });

  it("forces tools and user extensions off for unattended text generation", () => {
    const launch = buildPiRpcLaunch({
      launchArgs: [
        "--tools",
        "read,write",
        "--extension",
        "/home/user/.pi/agent/extensions/demo.ts",
        "--extension=./second.ts",
        "--provider",
        "anthropic",
      ],
      environment: {},
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      sessionPath: "/fake/persisted.jsonl",
      ephemeral: true,
      shortLived: true,
      disableExtensions: true,
      disableTools: true,
    });
    assert.deepEqual(launch.args, [
      "--mode",
      "rpc",
      "--no-session",
      "--provider",
      "anthropic",
      "--offline",
      "--no-extensions",
      "--no-tools",
    ]);
    const alreadyOffline = buildPiRpcLaunch({
      launchArgs: ["--offline"],
      environment: {},
      mcpSession: undefined,
      extensionPath: undefined,
      ephemeral: true,
      shortLived: true,
    });
    assert.deepEqual(alreadyOffline.args, ["--mode", "rpc", "--no-session", "--offline"]);
    assert.deepInclude(resolvePiLaunchArgs("--mode text"), {
      ok: false,
      message: "Pi launch argument '--mode' is controlled by T3 Code and cannot be overridden.",
    });
    assert.deepInclude(resolvePiLaunchArgs("--session old.jsonl"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("prompt pi immediately"), { ok: false });
    assert.deepInclude(resolvePiLaunchArgs("--plan @instructions.md"), { ok: false });
  });

  it("rejects --provider without --model, which Pi 1.0 refuses at startup", () => {
    const rejection = {
      ok: false,
      message: "Pi launch argument '--provider' requires '--model'.",
    };
    assert.deepInclude(resolvePiLaunchArgs("--provider openrouter"), rejection);
    assert.deepInclude(resolvePiLaunchArgs("--provider=openrouter --models gpt-6"), rejection);
    assert.isTrue(resolvePiLaunchArgs("--provider openrouter --model=deepseek/v4").ok);
    assert.isTrue(resolvePiLaunchArgs("--model deepseek/v4").ok);
  });
});

describe("materializePiT3McpExtension", () => {
  // A pi launch concurrent with the materialize reads the extension file from
  // disk; a truncate-then-write exposes an empty or partial file mid-write and
  // the launch loads a broken extension.
  it.live("never exposes a torn extension file to a concurrent reader", () =>
    Effect.gen(function* () {
      const fs = yield* NodeFS.FileSystem;
      const path = yield* NodePath.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-atomic-" });
      const anomalies: Array<string> = [];
      const stopAfter = 120;
      const writer = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (let index = 0; index < stopAfter; index += 1) {
            yield* fs
              .remove(path.join(directory, "pi-t3-mcp-extension.ts"), { force: true })
              .pipe(Effect.ignore);
            yield* Effect.all(
              [materializePiT3McpExtension(directory), materializePiT3McpExtension(directory)],
              { concurrency: "unbounded" },
            );
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
      const reader = yield* Effect.forkChild(
        Effect.forever(
          Effect.gen(function* () {
            const text = yield* fs
              .readFileString(path.join(directory, "pi-t3-mcp-extension.ts"))
              .pipe(Effect.option);
            if (Option.isNone(text)) return; // Missing between writes: legitimate.
            // A read that SUCCEEDS must return the full extension: an empty or
            // partial read means the writer truncated the file mid-write.
            if (text.value.length === 0) {
              anomalies.push("empty: truncated mid-write");
            } else if (text.value.length !== PI_T3_MCP_EXTENSION_SOURCE.length) {
              anomalies.push(
                `partial: ${text.value.length} of ${PI_T3_MCP_EXTENSION_SOURCE.length} chars`,
              );
            }
          }),
        ),
      );
      yield* Fiber.join(writer);
      yield* Fiber.interrupt(reader);
      expect(anomalies).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it("accepts Pi CLI versions >= 1.5.2 on darwin and linux", async () => {
  const { supportsPiExpert } = await import("./mcpInjection.ts");
  expect(supportsPiExpert("linux", "x64", "1.10.0")).toBe(true);
  expect(supportsPiExpert("linux", "x64", "1.10.0", true)).toBe(true);
  expect(supportsPiExpert("darwin", "arm64", "1.5.2")).toBe(true);
  expect(supportsPiExpert("darwin", "arm64", "1.6.0")).toBe(true);
  expect(supportsPiExpert("linux", "arm64", "1.10.0")).toBe(true);
  expect(supportsPiExpert("linux", "x64", "1.5.2")).toBe(true);
  expect(supportsPiExpert("darwin", "arm64", "1.5.1")).toBe(false);
  expect(supportsPiExpert("win32", "x64", "1.10.0")).toBe(false);
});
