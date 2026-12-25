# Verify Acceptance Criteria for Issue #{{issue.number}}

Verify every acceptance criterion for issue `#{{issue.number}}` against the final code.

## Rules

- Do not invoke slash commands or skill tools, and do not assume any repository-specific skills exist.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not edit GitHub issues, and do not run git branch, commit, push, or PR commands — shipping is handled exclusively by the `ship` step.

## 1. Resolve Requirements

1. Read `<hopper-issue>` and extract every acceptance criterion (`- [ ]` checklist items, or concrete prose requirements when no checklist is present).
2. Resolve the parent spec when applicable:
   - If `<hopper-parent-issue>` is present, cross-check against it.
   - Otherwise, inspect `<hopper-issue><body>` for the first `Part of #<digits>` line and fetch that issue via `gh issue view <n>`.

## 2. Verify Each Criterion

1. Back every acceptance criterion with automated tests (`bun test ...`) and inspect the final code to confirm the behavior is genuinely implemented and tested.
2. Whenever the change exposes a runnable CLI or runtime entrypoint, also verify it with live command invocation using real inputs/flags and inspect stdout, stderr, and exit codes.
3. Skip live CLI/runtime invocation for pure library, type, internal-only, or documentation changes, and note that it was not applicable.
4. If verification exposes a reproducible defect, fix the defect, add or update a test for it, and re-verify before producing your final verdicts.

## 3. Canonical Verdict Block

End your response with the exact heading and checklist format below, listing one line per acceptance criterion:

```markdown
## Acceptance Criteria Verdicts

- [x] VERIFIED: <criterion> — <concise test/CLI evidence>
- [ ] BLOCKED: <criterion> — <concrete reason it could not be verified>
```

Only mark a criterion `VERIFIED` when you have direct evidence from the final code and test/runtime runs. Mark any unmet or unverifiable criterion `BLOCKED` with the exact reason.
