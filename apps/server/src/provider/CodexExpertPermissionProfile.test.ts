import { assert, it } from "@effect/vitest";

import { buildCodexExpertPermissionProfile } from "./CodexExpertPermissionProfile.ts";

const stateDir = "/home/user/.linxworkos";
const cwd = "/home/user/project";

const profile = (
  runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
  interactionMode: "default" | "plan" = "default",
) =>
  buildCodexExpertPermissionProfile({
    id: "linx-expert-test",
    cwd,
    policy: { runtimeMode, interactionMode, cwd },
    stateDir,
    projection: "/home/user/.linxworkos/skill-projection",
  });

const filesystem = (
  runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
  interactionMode: "default" | "plan" = "default",
) =>
  (
    profile(runtimeMode, interactionMode).config["permissions.linx-expert-test"] as {
      readonly filesystem: Readonly<Record<string, string>>;
    }
  ).filesystem;

it("keeps every Expert mode outside T3 service state", () => {
  for (const mode of ["approval-required", "auto-accept-edits", "auto", "full-access"] as const) {
    const paths = filesystem(mode);
    assert.equal(paths[stateDir], "deny");
    assert.equal(paths[`${stateDir}/secrets`], "deny");
    assert.equal(paths[`${stateDir}/linx-codex`], "deny");
    assert.equal(paths[`${stateDir}/linx-claude`], "deny");
    assert.equal(paths[`${stateDir}/experts`], "deny");
    assert.equal(paths[`${stateDir}/skill-projection`], "read");
  }
});

it("maps project writes to the selected mode and keeps Plan read-only", () => {
  assert.equal(filesystem("approval-required")[cwd], "read");
  assert.equal(filesystem("auto-accept-edits")[cwd], "write");
  assert.equal(filesystem("auto")[cwd], "write");
  assert.equal(filesystem("full-access")[cwd], "write");
  assert.equal(filesystem("full-access", "plan")[cwd], "read");
});

it("keeps Full access broad while denying service state", () => {
  assert.equal(filesystem("full-access")[":root"], "write");
  assert.equal(filesystem("auto")[":root"], undefined);
  assert.deepEqual(
    (
      profile("full-access").config["permissions.linx-expert-test"] as {
        readonly network: { readonly enabled: boolean };
      }
    ).network,
    { enabled: true },
  );
  assert.deepEqual(
    (
      profile("auto").config["permissions.linx-expert-test"] as {
        readonly network: { readonly enabled: boolean };
      }
    ).network,
    { enabled: false },
  );
});
