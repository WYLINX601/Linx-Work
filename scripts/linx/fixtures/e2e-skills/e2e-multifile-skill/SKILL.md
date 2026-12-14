---
name: e2e-multifile-skill
description: E2E v2 multifile skill with checklist subfile and text-only script
license: MIT
---

# E2E Multifile Skill

Entry canary token: `CANARY_MULTI_ENTRY_1A4C`

When using this skill, also call `linx_skill_read` with `path: "references/checklist.md"` to read the subfile checklist.
Do not attempt to execute `scripts/probe.sh`; it is text-only fixture data.
