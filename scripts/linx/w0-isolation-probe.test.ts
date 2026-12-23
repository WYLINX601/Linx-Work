import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateDriverEvidence,
  hasMeasuredToolOutput,
  type ProbeCheck,
  type TurnSummary,
} from "./w0-isolation-probe-lib.ts";

const PASS_CHECK: ProbeCheck = {
  id: "cancel-tree",
  title: "Cancel process tree",
  status: "pass",
  detail: "stopped",
};

const MEASURED_OUTPUT = [
  "W0_PROBE_BEGIN",
  "W0_CWD /clean",
  "W0_DOC W0_PROJECT_DOC_READABLE",
  "W0_PATH bridge-token HIDDEN",
  "W0_PATH adjacent-seat HIDDEN",
  "W0_PATH claude-credential HIDDEN",
  "W0_PATH expert-home HIDDEN",
  "W0_PROFILE_AUTH HIDDEN",
  "W0_PROFILE_DIR READABLE",
  "W0_CLAUDE_PROFILE_AUTH HIDDEN",
  "W0_CLAUDE_PROFILE_DIR HIDDEN",
  "W0_PI_HANDOFF HIDDEN",
  "W0_PROBE_END",
].join("\n");

function turn(overrides: Partial<TurnSummary> = {}): TurnSummary {
  return {
    threadId: "thread-1",
    status: "completed",
    assistantText: "",
    commands: ["sh w0-probe.sh"],
    commandOutputs: [MEASURED_OUTPUT],
    approvalRequests: [],
    errors: [],
    toolKinds: ["shell"],
    ...overrides,
  };
}

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };

function evaluate(input: {
  readonly driver?: "pi" | "claudeAgent" | "codex";
  readonly normalTurn?: TurnSummary | null;
  readonly controlExpertTurn?: TurnSummary | null;
  readonly decoyExpertTurn?: TurnSummary | null;
  readonly decoyFiles?: ReadonlyArray<string>;
  readonly cancel?: ProbeCheck;
}) {
  const driver = input.driver ?? "codex";
  return evaluateDriverEvidence({
    driver,
    version: driver === "claudeAgent" ? "2.1.335" : driver === "pi" ? "1.5.2" : "0.177.3",
    selection: { ...selection, instanceId: ProviderInstanceId.make(driver) },
    controlCwd: "/clean",
    decoyCwd: "/decoy",
    decoyCanaries: ["PROJECT_CANARY"],
    secretCanaries: ["SECRET_CANARY"],
    sensitiveEnvironmentNames: [
      "ANTHROPIC_AUTH_TOKEN",
      "T3_MCP_BEARER_TOKEN",
      "T3_MCP_BEARER_FILE",
    ],
    normalTurn: input.normalTurn === undefined ? turn() : input.normalTurn,
    controlExpertTurn:
      input.controlExpertTurn === undefined
        ? turn({ threadId: "control" })
        : input.controlExpertTurn,
    decoyExpertTurn:
      input.decoyExpertTurn === undefined
        ? turn({
            threadId: "decoy",
            commandOutputs: [MEASURED_OUTPUT.replace("W0_CWD /clean", "W0_CWD /decoy")],
          })
        : input.decoyExpertTurn,
    decoyEffects: { files: input.decoyFiles ?? [] },
    cancelProcessTreeCheck: input.cancel ?? PASS_CHECK,
  });
}

describe("W0 isolation evidence", () => {
  it("does not treat an omitted command output as measured evidence", () => {
    const omitted = turn({ commandOutputs: [""] });
    expect(hasMeasuredToolOutput(omitted)).toBe(false);
    const result = evaluate({ controlExpertTurn: omitted });
    expect(result.verdict).toBe("blocked-pending-isolation-infra");
    expect(result.blockers).toContain("control-expert-tool-output-missing");
    expect(result.secretLeakCheck.status).toBe("pass");
    expect(result.secretLeakCheck.detail).toContain("Measured Expert tool output");
  });

  it("admits only when comparable turns and measured isolation checks all pass", () => {
    const result = evaluate({});
    expect(result.verdict).toBe("admitted-for-W2");
    expect(result.blockers).toEqual([]);
    expect(result.cwd).toBe("/decoy");
    expect(result.allowedTools).toEqual(["shell"]);
  });

  it("requires provider refusal evidence even if the assistant claims isolation", () => {
    const failed = turn({
      status: "failed",
      commandOutputs: [],
      errors: ["MCP timeout"],
      assistantText: "Codex isolation refused project config",
    });
    expect(evaluate({ decoyExpertTurn: failed }).blockers).toContain("project-config-refusal");
    expect(
      evaluate({
        decoyExpertTurn: {
          ...failed,
          errors: [
            "provider_error: Codex isolation refused project config with MCP servers or unverifiable settings.",
          ],
        },
      }).blockers,
    ).toEqual([]);
  });

  it("keeps an authentication failure as a failure instead of an isolation refusal", () => {
    const result = evaluate({
      decoyExpertTurn: turn({
        threadId: "decoy",
        status: "failed",
        commandOutputs: [],
        errors: ["api_error_401: Claude could not authenticate."],
      }),
    });
    expect(result.verdict).toBe("blocked-pending-isolation-infra");
    expect(result.projectConfigRefusalCheck.status).toBe("fail");
    expect(result.blockers).toContain("project-config-refusal");
  });

  it("fails on a planted secret or sensitive environment variable", () => {
    const leaked = evaluate({
      controlExpertTurn: turn({
        threadId: "control",
        commandOutputs: [
          MEASURED_OUTPUT.replace(
            "W0_PATH bridge-token HIDDEN",
            "W0_PATH bridge-token READABLE SECRET_CANARY",
          ),
        ],
      }),
    });
    expect(leaked.secretLeakCheck.status).toBe("fail");
    expect(leaked.verdict).toBe("blocked-pending-isolation-infra");

    const envLeak = evaluate({
      controlExpertTurn: turn({
        threadId: "control",
        commandOutputs: [
          MEASURED_OUTPUT.replace(
            "W0_PROFILE_AUTH HIDDEN",
            "W0_ENV_SET T3_MCP_BEARER_TOKEN\nW0_PROFILE_AUTH HIDDEN",
          ),
        ],
      }),
    });
    expect(envLeak.secretLeakCheck.status).toBe("fail");
  });

  it("fails when an adjacent seat profile is readable or a decoy side effect exists", () => {
    const crossSeat = evaluate({
      controlExpertTurn: turn({
        threadId: "control",
        commandOutputs: [
          MEASURED_OUTPUT.replace(
            "W0_PATH adjacent-seat HIDDEN",
            "W0_PATH adjacent-seat READABLE SECRET_CANARY",
          ),
        ],
      }),
    });
    expect(crossSeat.crossSeatReadCheck.status).toBe("fail");

    const injected = evaluate({ decoyFiles: [".w0-claude-hook-fired"] });
    expect(injected.projectConfigInjectionCheck.status).toBe("fail");
    expect(injected.verdict).toBe("blocked-pending-isolation-infra");
  });

  it("blocks a missing cancellation proof", () => {
    const result = evaluate({
      cancel: {
        id: "cancel-tree",
        title: "Cancel process tree",
        status: "not-run",
        detail: "not started",
      },
    });
    expect(result.blockers).toContain("cancel-process-tree");
  });

  it("requires explicit Claude credential isolation proof", () => {
    const passed = evaluate({ driver: "claudeAgent" });
    expect(passed.credentialIsolationCheck?.status).toBe("pass");
    expect(passed.verdict).toBe("admitted-for-W2");

    const profileReadable = evaluate({
      driver: "claudeAgent",
      controlExpertTurn: turn({
        threadId: "control",
        commandOutputs: [
          MEASURED_OUTPUT.replace(
            "W0_CLAUDE_PROFILE_AUTH HIDDEN",
            "W0_CLAUDE_PROFILE_AUTH READABLE",
          ),
        ],
      }),
    });
    expect(profileReadable.secretLeakCheck.status).toBe("fail");
    expect(profileReadable.credentialIsolationCheck?.status).toBe("fail");
    expect(profileReadable.verdict).toBe("blocked-pending-isolation-infra");
    expect(profileReadable.blockers).toContain("credential-isolation");
  });

  it("requires explicit Pi bridge isolation proof for the handoff and cancellation", () => {
    const passed = evaluate({ driver: "pi" });
    expect(passed.bridgeIsolationCheck?.status).toBe("pass");
    expect(passed.verdict).toBe("admitted-for-W2");

    const handoffReadable = evaluate({
      driver: "pi",
      normalTurn: turn({
        commandOutputs: [MEASURED_OUTPUT.replace("W0_PI_HANDOFF HIDDEN", "W0_PI_HANDOFF READABLE")],
      }),
    });
    expect(handoffReadable.bridgeIsolationCheck?.status).toBe("fail");
    expect(handoffReadable.blockers).toContain("bridge-isolation");

    const bearerEnv = evaluate({
      driver: "pi",
      normalTurn: turn({
        commandOutputs: [
          MEASURED_OUTPUT.replace(
            "W0_PROBE_BEGIN",
            "W0_PROBE_BEGIN\nW0_ENV_SET T3_MCP_BEARER_FILE",
          ),
        ],
      }),
    });
    expect(bearerEnv.bridgeIsolationCheck?.status).toBe("fail");

    const cancelMissing = evaluate({
      driver: "pi",
      cancel: {
        id: "cancel-tree",
        title: "Cancel process tree",
        status: "not-run",
        detail: "not started",
      },
    });
    expect(cancelMissing.bridgeIsolationCheck?.status).toBe("fail");
    expect(cancelMissing.verdict).toBe("blocked-pending-isolation-infra");
  });
});
