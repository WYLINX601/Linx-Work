import * as HostProcess from "@t3tools/shared/HostProcess";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { ExternalMcpClient, layer, type ExternalMcpTransportOptions } from "./ExternalMcpClient.ts";
import { LinxStdioTransport } from "./LinxStdioTransport.ts";

const fixture = `
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)return;
 const reply=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
 if(method==="initialize")reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}});
 if(method==="tools/list")reply({tools:[{name:"echo",inputSchema:{type:"object"}}]});
 if(method==="tools/call")setTimeout(()=>reply({content:[{type:"text",text:process.pid+":"+process.env.TEST_VALUE}]}),params.arguments.wait);
});`;
const options: ExternalMcpTransportOptions = {
  transportKind: "stdio",
  poolKey: "fixture:1",
  stdio: { command: process.execPath, args: ["-e", fixture], env: { TEST_VALUE: "ok" } },
};

it.live("isolates probes and preserves concurrent verified calls on cancellation", () =>
  Effect.gen(function* () {
    const client = yield* ExternalMcpClient;
    const endpoint = "stdio:fixture";
    const probe = yield* client.listVerifiedTools(endpoint, undefined, {
      transportKind: "stdio",
      stdio: options.stdio!,
    });
    expect(probe.sessionId).toBeNull();
    const verified = yield* client.listVerifiedTools(endpoint, undefined, options);
    expect(verified.tools[0]?.name).toBe("echo");
    const call = (signal: AbortSignal, wait: number) =>
      client.callTool({
        endpoint,
        tool: "echo",
        arguments: { wait },
        options: { ...options, signal },
        verified: { sessionId: verified.sessionId, authorize: Effect.void },
      });
    const [first, second] = yield* Effect.all(
      [Effect.result(call(AbortSignal.timeout(50), 500)), call(AbortSignal.timeout(3000), 150)],
      { concurrency: 2 },
    );
    expect(first._tag).toBe("Failure");
    expect(second.text).toMatch(/^\d+:ok$/);
    yield* client.forget(endpoint);
    expect((yield* Effect.result(call(AbortSignal.timeout(1000), 1)))._tag).toBe("Failure");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(HostProcess.Platform, HostProcess.Platform.defaultValue()),
  ),
);

it("closes oversized unterminated frames", async () => {
  const transport = new LinxStdioTransport(
    {
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(1048577));setInterval(()=>{},1000)"],
    },
    HostProcess.Platform.defaultValue(),
  );
  const closed = Promise.withResolvers<void>();
  transport.onclose = () => closed.resolve();
  await transport.start();
  await closed.promise;
});
