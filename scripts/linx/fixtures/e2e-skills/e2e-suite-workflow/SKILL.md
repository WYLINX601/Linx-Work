---
name: e2e-suite-workflow
description: E2E suite coordinator workflow runbook
license: MIT
---

# E2E Suite Dispatch Workflow

Workflow canary token: `CANARY_WORKFLOW_5F8B`

Runbook steps for Coordinator:

1. Call `linx_suite_members` to inspect frozen team seats.
2. Delegate tasks to the requested Specialists via `linx_suite_delegate` with unique `clientRequestId` values.
3. Wait for native task completion results and summarize all returned tokens cleanly.
