// @effect-diagnostics nodeBuiltinImport:off - Permission rules require platform path syntax.
import * as NodePath from "node:path";
import type { Schema } from "effect";

import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

export interface CodexExpertPermissionProfile {
  readonly id: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
  readonly cwd: string;
  readonly writable: boolean;
  readonly runtimeMode: ProviderAdapterV2RuntimePolicy["runtimeMode"];
  readonly interactionMode: ProviderAdapterV2RuntimePolicy["interactionMode"];
}

const absolute = (path: string) => NodePath.resolve(path);

function sandboxType(policy: ProviderAdapterV2RuntimePolicy): string | undefined {
  const sandbox = policy.sandboxPolicy;
  return typeof sandbox === "object" &&
    sandbox !== null &&
    "type" in sandbox &&
    typeof sandbox.type === "string"
    ? sandbox.type
    : undefined;
}

function sandboxNetworkAccess(policy: ProviderAdapterV2RuntimePolicy): boolean | undefined {
  const sandbox = policy.sandboxPolicy;
  return typeof sandbox === "object" &&
    sandbox !== null &&
    "networkAccess" in sandbox &&
    typeof sandbox.networkAccess === "boolean"
    ? sandbox.networkAccess
    : undefined;
}

/**
 * Codex command sandbox for one Expert thread. Permission profiles default-deny paths they do not
 * name, so the project is the only writable workspace and T3's state directory stays unreadable
 * even in Full access. The frozen projection is the one state-adjacent path explicitly reopened
 * read-only for its verified scripts.
 */
export function buildCodexExpertPermissionProfile(input: {
  readonly id: string;
  readonly cwd: string;
  readonly policy: ProviderAdapterV2RuntimePolicy;
  readonly stateDir: string;
  readonly projection?: string | undefined;
}): CodexExpertPermissionProfile {
  const cwd = absolute(input.cwd);
  const stateDir = absolute(input.stateDir);
  const readOnly =
    input.policy.interactionMode === "plan" ||
    input.policy.runtimeMode === "approval-required" ||
    sandboxType(input.policy) === "readOnly";
  const writable = !readOnly;
  const fullAccess =
    writable &&
    input.policy.runtimeMode === "full-access" &&
    sandboxType(input.policy) !== "workspaceWrite";
  const workspaceAccess = writable ? "write" : "read";
  const extraRoots = (input.policy.workspace?.extraRoots ?? []).map(absolute);
  const filesystem: Record<string, "read" | "write" | "deny"> = {
    ":minimal": "read",
    [cwd]: workspaceAccess,
  };
  if (fullAccess) {
    // Full access keeps ordinary host-wide writes, while the narrower deny entries below carve
    // out T3's private service state. Profiles give more-specific deny rules precedence.
    filesystem[":root"] = "write";
  }
  for (const root of extraRoots) filesystem[root] = workspaceAccess;
  if (input.projection !== undefined) filesystem[absolute(input.projection)] = "read";
  filesystem[stateDir] = "deny";
  for (const protectedPath of [
    NodePath.join(stateDir, "secrets"),
    NodePath.join(stateDir, "linx-codex"),
    NodePath.join(stateDir, "linx-claude"),
    NodePath.join(stateDir, "experts"),
  ]) {
    filesystem[protectedPath] = "deny";
  }
  const networkEnabled =
    sandboxNetworkAccess(input.policy) ?? input.policy.runtimeMode === "full-access";
  const profile = {
    description: "T3 Code Expert project sandbox",
    filesystem,
    network: { enabled: networkEnabled },
  } satisfies Schema.Json;
  return {
    id: input.id,
    config: {
      default_permissions: input.id,
      [`permissions.${input.id}`]: profile,
    },
    cwd,
    writable,
    runtimeMode: input.policy.runtimeMode,
    interactionMode: input.policy.interactionMode,
  };
}
