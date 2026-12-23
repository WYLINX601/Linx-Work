---
name: linx-workflows
description: Run Linx-Work verification, tests, desktop packaging, and package or baseline checks through the unified `pnpm linx` CLI. Use for Linx-Work changed-file checks, targeted tests, release core tests, Linx Expert/Suite E2E, static gates, desktop packaging, artifact verification, or release preflight.
---

# Linx repository workflows

Use `pnpm linx` as the only command surface for these workflows. Do not call
`vp`, `pnpm test`, or the underlying `scripts/...` commands directly for
covered work. If a required command is missing, report it instead of bypassing
the CLI.

Run from the Linx-Work repository root (`/Volumes/LinxSpace/Linx-Work`). If the
current directory is `LinxWorkOS` or another repository, change into
`Linx-Work` first.

## Commands

- `pnpm linx check` — full static gate: format, lint, i18n, knip, and filtered
  typecheck.
- `pnpm linx test changed [ref] [--compact] [--format] [--linx-e2e] [--concurrency N] [--timeout seconds]`
  — changed-file checks and tests; defaults to a memory-safe budget. Omit
  `--format` unless the user asked to rewrite files.
- `pnpm linx test unit [paths...] [--group-size N] [--concurrency N] [--shard index/count] [--verify-hits N] [--uncached file]`
  — targeted tests through the cached runner. Concurrency defaults to `1`.
- `pnpm linx test release [--concurrency N]` — release updater and packaging
  core tests. Vitest workers default to `1`.
- `pnpm linx test e2e --mode smoke|full|ui` — Linx Expert/Suite E2E. For
  `smoke`/`full`, optionally pass `--providers`, `--report`, `--keep-home`,
  `--claude-env-from-settings`, `--test-admission-manifest`, `--codex-model`,
  `--claude-model`, `--pi-model`, and `--turn-timeout-ms`.
- `pnpm linx verify-baseline [--allow-dirty]` — branch, baseline commit,
  lockfile hash, and working-tree checks.
- `pnpm linx package [--version X | --bump patch|minor|major] [--output-dir dir] [--platform mac|linux|win] [--target target] [--arch arm64|x64|universal] [--signed] [--skip-build] [--keep-stage] [--verbose]`
  — build the desktop artifact. Without `--version`, the next stable patch
  version is calculated automatically.
- `pnpm linx verify-package [--version X] [--output-dir dir] [--signed]` —
  verify `latest-mac.yml`, updater config, artifact sizes, and packaged
  `app.asar/package.json` metadata.

## Workflows

### Verify a change

1. Run `pnpm linx test changed --compact`.
2. If it fails, inspect the reported step; rerun the same command without
   `--compact` only when full output is needed.
3. For a focused area, run `pnpm linx test unit <paths...>` instead of the
   full suite.
4. Run `pnpm linx check` before declaring a release-ready change complete.

### Run the release preflight

Stop at the first failing step and report which command failed:

1. On the release branch with a clean worktree, run
   `pnpm linx verify-baseline`. Never use `--allow-dirty` for a release gate.
2. Run `pnpm linx check`.
3. Run `pnpm linx test release`.
4. When Linx Expert/Suite/runtime paths changed or the release scope requires
   it, run `pnpm linx test e2e --mode smoke --report .e2e/linx-e2e-smoke.json`.
5. Run `pnpm linx package`, then always run `pnpm linx verify-package`.
6. Report the package version, output directory, verification result, and any
   E2E report path.

### Package an exact version

- Use `pnpm linx package --version <version>` when the user specified the
  version; otherwise let the default patch increment run.
- Never combine `--version` with `--bump`.
- After packaging, run `pnpm linx verify-package --version <version>` (or omit
  the flag to verify the newest release directory).

## Guardrails

- Preserve all existing uncommitted changes. Do not commit, tag, push, create
  GitHub releases, or upload artifacts unless the user explicitly asks.
- Packaging mutates `release/` and temporarily updates package metadata; do not
  revert unrelated files as part of the workflow.
- Keep the default low-concurrency test settings. Do not run full-repository
  test sweeps unless the user asks.
- `verify-baseline --allow-dirty` is for development checks only; release
  verification requires a clean `linx/*` worktree.
- Report commands actually executed and their outcomes; distinguish a
  verification pass from a blocked or skipped step.
