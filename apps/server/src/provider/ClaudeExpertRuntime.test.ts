import { assert, it } from "@effect/vitest";
import { controlledClaudeOptions, verifiedClaudeToolkit } from "./ClaudeExpertRuntime.ts";
it("uses just the frozen identity, a private profile and authenticated T3 on resume", () => {
  const controlled = controlledClaudeOptions(
    {
      model: "claude-sonnet-4-6",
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
  assert.equal(controlled.resume, "native-id");
  assert.isUndefined(controlled.env?.UNTRUSTED);
  assert.isUndefined(controlled.extraArgs?.["plugin-dir"]);
  assert.equal(controlled.systemPrompt, "role");
  assert.equal(controlled.permissionMode, "default");
  assert.isTrue(controlled.strictMcpConfig);
  assert.deepEqual(controlled.settingSources, []);
});
it("denies a foreign MCP server, nested delegation and missing frozen tools", () => {
  const trusted = {
    name: "t3-code",
    status: "connected",
    tools: [{ name: "linx_expert_context" }, { name: "linx_skill_read" }],
  };
  assert.isTrue(verifiedClaudeToolkit([trusted], false));
  assert.isFalse(verifiedClaudeToolkit([trusted, trusted], false));
  assert.isFalse(verifiedClaudeToolkit([{ ...trusted, tools: [] }], false));
  for (const name of ["Task", "Agent", "delegate_task", "linx_suite_delegate", "linx_stage_draft"])
    assert.isFalse(
      verifiedClaudeToolkit([{ ...trusted, tools: [...trusted.tools, { name }] }], false),
    );
});
