import { it, expect } from "vite-plus/test";
import { agentIds, patchServer, parseServers, configDigest } from "./ExternalAgentAdapters.ts";

it.each(agentIds)("round trips %s without changing adjacent data", (agent) => {
  const text =
    agent === "codex"
      ? '# note\n[[skills.config]]\npath="a"\n[mcp_servers.x]\nenabled=false\ncommand="local"\n[mcp_servers.x.env]\na="b"\n'
      : '{"projects":{"other":1},"mcpServers":{"x":{"command":"local","toolExposure":"all","timeout":42}}}';
  const config = {
    url: "https://test.invalid",
    headers: { Authorization: "Bearer ${TOKEN}", Other: "${VAR}", Literal: "abc" },
  };
  const output = patchServer(agent, text, "x", config);
  expect(configDigest(parseServers(agent, output).x)).toBe(configDigest(config));
  if (agent === "codex") {
    expect(output).toContain('# note\n[[skills.config]]\npath="a"');
    expect(output).toContain("enabled=false");
    expect(output).not.toContain("x.env]");
    expect(output).toContain("bearer_token_env_var");
  } else {
    const root = JSON.parse(output);
    expect(root.projects.other).toBe(1);
    expect(root.mcpServers.x.timeout).toBe(42);
    if (agent === "oh_my_pi") expect(root.mcpServers.x.toolExposure).toBeUndefined();
    if (agent === "pi") expect(root.mcpServers.x.toolExposure).toBe("all");
  }
  const removed = patchServer(agent, output, "x", null);
  expect(parseServers(agent, removed)).toEqual({});
  expect(removed).not.toContain("[mcp_servers");
});
it("rejects invalid syntax and incompatible writes", () => {
  for (const agent of agentIds)
    expect(() => patchServer(agent, "{", "x", { command: "abc" })).toThrow();
  for (const agent of ["pi", "codex", "antigravity"])
    expect(() =>
      patchServer(agent, "", "x", { type: "sse", url: "https://test.invalid" }),
    ).toThrow();
  expect(() => patchServer("pi", "{}", "a.b", { command: "abc" })).toThrow();
  expect(parseServers("pi", '{//x\n"mcpServers":{},}')).toEqual({});
  expect(() => patchServer("pi", '{//x\n"mcpServers":{},}', "x", { command: "abc" })).toThrow();
});
