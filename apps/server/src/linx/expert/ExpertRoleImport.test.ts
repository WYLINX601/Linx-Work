// @effect-diagnostics nodeBuiltinImport:off - compute the digest of raw test fixture bytes.
import * as NodeCrypto from "node:crypto";

import {
  LINX_EXPERT_ROLE_IMPORT_MAX_BYTES,
  LinxExpertRoleImportPreview,
  LinxPinExpertReferenceInput,
  LinxPreviewExpertRoleImportInput,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { previewExpertRoleImport } from "./ExpertRoleImport.ts";

const encodePreview = Schema.encodeSync(LinxExpertRoleImportPreview);

const request = (source: string, label = "Role source") => ({
  label,
  base64: Buffer.from(source, "utf8").toString("base64"),
});

it("imports BMAD Overview identity and working rules without copying activation", () => {
  const source = [
    "---",
    "name: bmad-agent-dev",
    "description: Senior software engineer",
    "---",
    "",
    "# Amelia — Senior Software Engineer",
    "",
    "## Overview",
    "",
    "You are Amelia, the Senior Software Engineer. You execute approved stories with test-first discipline.",
    "",
    "## Conventions",
    "",
    "Reference host paths and run commands.",
    "",
    "## On Activation",
    "",
    "### Step 3: Adopt Persona",
    "",
    "Resolve configuration before use.",
    "",
    "### Instructions",
    "",
    "Read local files and invoke a plugin.",
  ].join("\r\n");
  const result = previewExpertRoleImport(request(source, "BMAD Amelia"));
  assert.deepEqual(encodePreview(result), {
    persona: "You are Amelia, the Senior Software Engineer.",
    instructions: "You execute approved stories with test-first discipline.",
    roleSource: {
      label: "BMAD Amelia",
      sha256: NodeCrypto.createHash("sha256").update(Buffer.from(source)).digest("hex"),
    },
    changes: ["persona", "instructions", "roleSource"],
  });
});

it("reports only changed draft fields, including source changes when selected text is unchanged", () => {
  const source =
    "# Reviewer\n\n## Persona\n\nReview carefully.\n\n## Instructions\n\nVerify claims.";
  const first = previewExpertRoleImport(request(source));
  assert.deepEqual(previewExpertRoleImport(request(source), first).changes, []);
  assert.deepEqual(
    previewExpertRoleImport(request(source + "\n\n## Appendix\n\nNo changes."), first).changes,
    ["roleSource"],
  );
  assert.deepEqual(
    previewExpertRoleImport(request(source.replace("Verify claims.", "Cite evidence.")), first)
      .changes,
    ["instructions", "roleSource"],
  );
});

it("ignores headings in fences and comments, while retaining code inside an explicit section", () => {
  const source = [
    "\x60\x60\x60md",
    "## Persona",
    "Fenced sample",
    "\x60\x60\x60",
    "<!--",
    "## Persona",
    "Commented example",
    "-->",
    "## Persona",
    "Review carefully.",
    "",
    "## Instructions",
    "Explain this example.",
    "\x60\x60\x60xml",
    "<example />",
    "\x60\x60\x60",
  ].join("\n");
  const preview = previewExpertRoleImport(request(source));
  assert.equal(preview.persona, "Review carefully.");
  assert.equal(
    preview.instructions,
    "Explain this example.\n\x60\x60\x60xml\n<example />\n\x60\x60\x60",
  );
});

it("rejects unsupported, ambiguous, malformed or oversized role sources", () => {
  for (const source of [
    "## Overview\n\nAn arbitrary overview.",
    "## Persona\n\n ",
    "## Persona\n\nFirst.\n\n## Persona\n\nSecond.",
    "---\nname: bmad-agent-dev\n## Persona\n\nUnclosed frontmatter.",
    "## Persona\n\nReviewer\0second",
    "## Persona\n\n" + "x".repeat(LINX_EXPERT_ROLE_IMPORT_MAX_BYTES),
  ]) {
    assert.throws(() => previewExpertRoleImport(request(source)), /Expert role import/u);
  }
  for (const base64 of ["%%%=", "aGk", "aGk=\n", "/w=="]) {
    assert.throws(() => previewExpertRoleImport({ label: "Role", base64 }), /Expert role import/u);
  }
});

it("validates the public role and pin payloads without accepting a file path", () => {
  const roleInput = Schema.decodeUnknownSync(LinxPreviewExpertRoleImportInput, {
    onExcessProperty: "error",
  });
  const pinInput = Schema.decodeUnknownSync(LinxPinExpertReferenceInput, {
    onExcessProperty: "error",
  });
  const input = request("## Persona\n\nReview");
  assert.deepEqual(roleInput({ ...input, expertId: "expert-1" }), {
    ...input,
    expertId: "expert-1",
  });
  assert.throws(() => roleInput({ ...input, path: "/tmp/ROLE.md" }));
  assert.deepEqual(pinInput({ name: "Manual", base64: "YQ==", sourceLabel: "Version 1" }), {
    name: "Manual",
    base64: "YQ==",
    sourceLabel: "Version 1",
  });
  assert.throws(() => pinInput({ name: "Manual", base64: "data:text/plain;base64,YQ==" }));
});
