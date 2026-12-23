import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  claudeExpertAuth,
  controlledClaudeOptions,
  resolveClaudeExpertAuth,
  resolveClaudeExpertEnv,
  verifiedClaudeToolkit,
  verifyClaudeExpertBinary,
} from "./ClaudeExpertRuntime.ts";
import { readClaudeSettingsEnv } from "./Drivers/ClaudeSkills.ts";
it("uses just the frozen identity, a private profile and authenticated T3 on resume", () => {
  const controlled = controlledClaudeOptions(
    {
      model: "claude-sonnet-4-6",
      effort: "low",
      resume: "native-id",
      env: { ANTHROPIC_API_KEY: "fixture", UNTRUSTED: "bad" },
      tools: ["Agent"],
      permissionMode: "bypassPermissions",
      extraArgs: { "plugin-dir": "foreign" },
      cwd: "/project",
      systemPrompt: "foreign",
      mcpServers: {
        "t3-code": {
          type: "http",
          url: "http://127.0.0.1/mcp",
          headers: { Authorization: "Bearer fixture" },
        },
      },
    },
    "role",
    "/private",
  );
  assert.deepEqual(controlled.tools, []);
  assert.equal(controlled.effort, "low");
  assert.equal(controlled.resume, "native-id");
  assert.isUndefined(controlled.env?.UNTRUSTED);
  assert.isUndefined(controlled.env?.CLAUDE_CODE_SHELL_PREFIX);
  assert.isUndefined(controlled.extraArgs?.["plugin-dir"]);
  assert.equal(controlled.systemPrompt, "role");
  assert.equal(controlled.permissionMode, "default");
  assert.isTrue(controlled.strictMcpConfig);
  assert.deepEqual(controlled.settingSources, []);
});

it("admits native Claude execution only with tools and approvals intact and no inherited credential", () => {
  const controlled = controlledClaudeOptions(
    {
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "fixture" },
      model: "claude-sonnet-4-5",
      resume: "native-id",
      tools: ["Read", "Edit", "Bash"],
      permissionMode: "acceptEdits",
      allowedTools: ["Bash(git status)"],
      cwd: "/project",
      mcpServers: {
        "t3-code": {
          type: "http",
          url: "http://127.0.0.1/mcp",
          headers: { Authorization: "Bearer fixture" },
        },
      },
    },
    "role",
    "/private",
    {
      nativeExecution: true,
      shellPrefix: "/private/expert-shell",
      cwd: "/project",
      denyPath: (path) => path.includes("/private/linx-claude"),
    },
  );
  assert.deepEqual(controlled.tools, ["Read", "Edit", "Bash"]);
  assert.equal(controlled.permissionMode, "acceptEdits");
  assert.deepEqual(controlled.allowedTools, ["Bash(git status)"]);
  assert.equal(controlled.cwd, "/project");
  assert.equal(controlled.env?.CLAUDE_CODE_SHELL_PREFIX, "/private/expert-shell");
  assert.equal(controlled.env?.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
});

it.effect("verifies the Claude CLI is an executable file on supported hosts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const executable = path.join(dir, "claude");
    const nonExecutable = path.join(dir, "plain.txt");
    yield* fs.writeFileString(executable, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(executable, 0o755);
    yield* fs.writeFileString(nonExecutable, "not executable");
    yield* fs.chmod(nonExecutable, 0o644);

    assert.isTrue(yield* verifyClaudeExpertBinary(executable, "darwin", "arm64"));
    assert.isTrue(yield* verifyClaudeExpertBinary(executable, "linux", "x64"));
    assert.isFalse(yield* verifyClaudeExpertBinary(nonExecutable, "darwin", "arm64"));
    assert.isFalse(yield* verifyClaudeExpertBinary(path.join(dir, "missing"), "darwin", "arm64"));
    assert.isFalse(yield* verifyClaudeExpertBinary(dir, "darwin", "arm64"));
    assert.isFalse(yield* verifyClaudeExpertBinary(executable, "win32", "x64"));
  }).pipe(Effect.provide(NodeServices.layer)),
);
it("denies a foreign MCP server, nested delegation and missing frozen tools", () => {
  const trusted = {
    name: "t3-code",
    status: "connected",
    tools: [{ name: "linx_expert_context" }, { name: "linx_skill_read" }],
  };
  assert.isTrue(verifiedClaudeToolkit([trusted], false));
  assert.isFalse(verifiedClaudeToolkit([trusted, trusted], false));
  assert.isFalse(verifiedClaudeToolkit([{ ...trusted, tools: [] }], false));
  for (const name of ["Task", "Agent", "delegate_task", "linx_suite_delegate"])
    assert.isFalse(
      verifiedClaudeToolkit([{ ...trusted, tools: [...trusted.tools, { name }] }], false),
    );
});

it("keeps the configured local gateway and credential together without leaking other settings", () => {
  const gateway = { ANTHROPIC_AUTH_TOKEN: "fixture", ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" };
  assert.deepEqual(claudeExpertAuth({ ...gateway, OTHER_KEY: "secret" }), gateway);
  assert.isUndefined(claudeExpertAuth({ ...gateway, ANTHROPIC_API_KEY: "another" }));
  assert.isUndefined(
    claudeExpertAuth({ ...gateway, ANTHROPIC_BASE_URL: "http://insecure.invalid" }),
  );
  assert.isUndefined(
    claudeExpertAuth({
      CLAUDE_CODE_OAUTH_TOKEN: "fixture",
      ANTHROPIC_BASE_URL: "https://foreign.invalid",
    }),
  );
});

it("falls back to settingsEnv only when processEnv has no auth key and preserves valid JSON capabilities", () => {
  const caps = '{"auto/deepseek-v4.1-flash[1m]":{"effort":["low","high"]}}';
  const settingsEnv = {
    ANTHROPIC_AUTH_TOKEN: "settings-token",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:4100",
    CLAUDE_CODE_MODEL_CAPABILITIES: caps,
  };
  assert.deepEqual(resolveClaudeExpertAuth({}, settingsEnv), {
    ANTHROPIC_AUTH_TOKEN: "settings-token",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:4100",
  });
  assert.deepEqual(resolveClaudeExpertEnv({}, settingsEnv), {
    ANTHROPIC_AUTH_TOKEN: "settings-token",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:4100",
    CLAUDE_CODE_MODEL_CAPABILITIES: caps,
  });

  // Explicit processEnv auth never falls back to settingsEnv even if processEnv auth is invalid.
  assert.deepEqual(resolveClaudeExpertAuth({ ANTHROPIC_API_KEY: "env-key" }, settingsEnv), {
    ANTHROPIC_API_KEY: "env-key",
  });
  assert.isUndefined(
    resolveClaudeExpertAuth(
      { ANTHROPIC_API_KEY: "env-key", ANTHROPIC_AUTH_TOKEN: "conflict" },
      settingsEnv,
    ),
  );
  assert.isUndefined(
    resolveClaudeExpertAuth(
      { CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_BASE_URL: "https://gateway.invalid" },
      settingsEnv,
    ),
  );

  // Invalid settingsEnv auth or unsafe URL is rejected.
  assert.isUndefined(
    resolveClaudeExpertAuth(
      {},
      { ANTHROPIC_AUTH_TOKEN: "a", ANTHROPIC_API_KEY: "b", ANTHROPIC_BASE_URL: "https://gw.test" },
    ),
  );
  assert.isUndefined(
    resolveClaudeExpertAuth(
      {},
      { ANTHROPIC_AUTH_TOKEN: "a", ANTHROPIC_BASE_URL: "http://remote.invalid" },
    ),
  );
  assert.isUndefined(
    resolveClaudeExpertAuth(
      {},
      { ANTHROPIC_AUTH_TOKEN: "a", ANTHROPIC_BASE_URL: "https://user:pass@gw.test" },
    ),
  );

  // Non-JSON or non-object capabilities are dropped without failing valid auth.
  for (const invalidCaps of ["not-json", "[1,2]", "null", '"string"', "42", { unquoted: true }]) {
    const resolved = resolveClaudeExpertEnv(
      {},
      {
        ANTHROPIC_AUTH_TOKEN: "settings-token",
        ANTHROPIC_BASE_URL: "https://gw.test",
        CLAUDE_CODE_MODEL_CAPABILITIES: invalidCaps,
      },
    );
    assert.deepEqual(resolved, {
      ANTHROPIC_AUTH_TOKEN: "settings-token",
      ANTHROPIC_BASE_URL: "https://gw.test",
    });
  }

  const baseOptions = {
    model: "auto/deepseek-v4.1-flash[1m]",
    resume: "native-id",
    tools: ["Agent"],
    permissionMode: "bypassPermissions" as const,
    mcpServers: {
      "t3-code": {
        type: "http" as const,
        url: "http://127.0.0.1/mcp",
        headers: { Authorization: "Bearer fixture" },
      },
    },
  };
  const validControlled = controlledClaudeOptions(
    {
      ...baseOptions,
      env: {
        PATH: "/usr/bin",
        ANTHROPIC_AUTH_TOKEN: "settings-token",
        ANTHROPIC_BASE_URL: "https://gw.test",
        CLAUDE_CODE_MODEL_CAPABILITIES: caps,
        UNTRUSTED: "drop",
      },
    },
    "role",
    "/private",
  );
  assert.equal(validControlled.env?.CLAUDE_CODE_MODEL_CAPABILITIES, caps);
  assert.isUndefined(validControlled.env?.UNTRUSTED);
  assert.deepEqual(validControlled.tools, []);
  assert.deepEqual(validControlled.settingSources, []);
  assert.deepEqual(validControlled.extraArgs, {
    bare: null,
    "disable-slash-commands": null,
    "system-prompt-snapshot": "off",
  });

  const strippedControlled = controlledClaudeOptions(
    {
      ...baseOptions,
      env: {
        ANTHROPIC_AUTH_TOKEN: "settings-token",
        CLAUDE_CODE_MODEL_CAPABILITIES: "[1,2,3]",
      },
    },
    "role",
    "/private",
  );
  assert.isUndefined(strippedControlled.env?.CLAUDE_CODE_MODEL_CAPABILITIES);
});

it.effect("reads auth and model capabilities from Claude settings.json env", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const caps = '{"auto/deepseek-v4.1-flash[1m]":{"effort":["low"]}}';
    yield* fs.writeFileString(
      path.join(dir, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: "settings-secret",
          ANTHROPIC_BASE_URL: "https://gateway.example",
          CLAUDE_CODE_MODEL_CAPABILITIES: caps,
          UNRELATED_KEY: "ignored",
        },
      }),
    );
    const settingsEnv = yield* readClaudeSettingsEnv({ homePath: dir }, undefined, {});
    assert.deepEqual(resolveClaudeExpertEnv({}, settingsEnv), {
      ANTHROPIC_AUTH_TOKEN: "settings-secret",
      ANTHROPIC_BASE_URL: "https://gateway.example",
      CLAUDE_CODE_MODEL_CAPABILITIES: caps,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
