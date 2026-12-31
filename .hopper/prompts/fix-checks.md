# Fix Failing Checks for Issue #{{issue.number}}

A pipeline command step failed during the run for issue `#{{issue.number}}`. Diagnose the root cause and fix it.

## Rules

- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not run git branch, commit, push, PR, or GitHub issue-editing commands — shipping is handled exclusively by the `ship` step.

## Anti-Cheat Constraints

You must fix the real underlying defect. The following workarounds are strictly forbidden:

- Adding lint-disable or format-ignore pragmas (such as `// oxlint-disable`, `// eslint-disable`, `// biome-ignore`, or file-level disable comments) to silence a genuine error.
- Adding TypeScript escape hatches (`as any`, `@ts-ignore`, `@ts-expect-error`, or unsafe casts) to bypass type errors.
- Weakening, deleting, or skipping test assertions (such as `.skip`, `.only`, removing expectations, or loosening checks to make a failing test pass).

## Workflow

1. Read `<hopper-trigger-command>` (command, status/exit code, stdout, and stderr) along with `<hopper-run-context>` (when present) and prior conversation context to understand what failed and why.
2. Inspect the relevant source and test files to pinpoint the root cause.
3. Implement a clean, minimal fix that preserves the intent of `<hopper-issue>` and repository coding standards. If `bun run schema:check` failed because `schemas/hopper.v1.schema.json` is out of date, regenerate it with `bun run schema:generate` instead of editing it by hand.
4. Re-run the exact failing command from `<hopper-trigger-command>` and verify that it succeeds with exit code `0`.
   - **Sandbox exception for Next.js builds** (`next build`, `bun --filter @hopper/web build`, `bun run build:web:changed`): do **not** re-run `next build` inside `agy`'s OS sandbox. Instead, diagnose from `<hopper-trigger-command>`, validate the fix with `bun run typecheck` and targeted `bun test` runs, clear `apps/web/.next` (`rm -rf apps/web/.next`) if a sandboxed build was ever attempted, and let Hopper's automatic unsandboxed `retry` re-run the command step.
   - **Sandbox exception for full test runs and CLI `install.sh` tests** (`bun run test`, `turbo run test`, `@hopper/cli` `install.sh` tests): do **not** run full `bun run test` inside `agy`'s OS sandbox (Turborepo attempts to access `.turbo/cache` outside the worktree sandbox) and do **not** run `@hopper/cli` `install.sh` tests inside the sandbox (their local HTTP servers are blocked by sandbox networking). Instead, validate with targeted `bun test <failing-file>`, `bun run check`, and `bun run typecheck`, and let Hopper's automatic unsandboxed `retry` re-run `bun run test`.
   - **Out-of-scope transient failures**: when a failing test is outside the active issue's touched scope, re-run that test file in isolation (`bun test <failing-file>`). If it passes immediately and the issue did not introduce a defect there, do **not** edit unrelated packages — report the verified targeted pass and finish promptly so Hopper's automatic `retry` confirms `bun run test`.
5. Report the root cause, the files changed, and the verified command result (or the validated check/typecheck/targeted test results when deferring a Next.js build or full `bun run test` re-run to Hopper's automatic `retry`).
