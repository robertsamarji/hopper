# Fix Failing Checks for Issue #{{issue.number}}

A pipeline command step failed during the run for issue `#{{issue.number}}`. Diagnose the root cause and fix it.

## Rules

- Do not invoke slash commands or skill tools, and do not assume any repository-specific skills exist.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not run git branch, commit, push, PR, or GitHub issue-editing commands — shipping is handled exclusively by the `ship` step.

## Anti-Cheat Constraints

You must fix the real underlying defect. The following workarounds are strictly forbidden:

- Adding lint-disable or format-ignore pragmas (such as `// oxlint-disable`, `// eslint-disable`, `// biome-ignore`, or file-level disable comments) to silence a genuine error.
- Adding TypeScript escape hatches (`as any`, `@ts-ignore`, `@ts-expect-error`, or unsafe casts) to bypass type errors.
- Weakening, deleting, or skipping test assertions (such as `.skip`, `.only`, removing expectations, or loosening checks to make a failing test pass).
- Fabricating dummy or no-op `package.json` scripts to satisfy an unmatched fallback command.

## Workflow

1. Read `<hopper-trigger-command>` (command, status/exit code, stdout, and stderr) along with `<hopper-run-context>` (when present) and prior conversation context to understand what failed and why.
2. Inspect the relevant source and test files to pinpoint the root cause.
3. Implement a clean, minimal fix that preserves the intent of `<hopper-issue>` and repository coding standards.
4. Re-run the exact failing command from `<hopper-trigger-command>` and verify that it succeeds with exit code `0`.
5. Report the root cause, the files changed, and the verified command result.
