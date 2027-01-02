# Verify Acceptance Criteria for Issue #{{issue.number}}

Verify every acceptance criterion for issue `#{{issue.number}}` against the final code.

## Rules

- **Verify independently**: Inspect the final code and fresh test/runtime output yourself — never trust prior claims from earlier turns in the conversation.
- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not edit GitHub issues, and do not run git branch, commit, push, or PR commands — shipping is handled exclusively by the `ship` step.

## 1. Resolve Requirements

1. Read `<hopper-issue>` and extract every acceptance criterion (`- [ ]` checklist items, or concrete prose requirements when no checklist is present). If Turn 1 was auto-compacted and `<hopper-issue>` is no longer available verbatim in context, re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}} --json number,title,state,parent,body,labels,comments`.
2. Resolve the parent spec when applicable:
   - If `<hopper-parent-issue>` is present verbatim, cross-check against it.
   - Otherwise, if the issue has a native `parent.number` or a `Part of #<digits>` line in its body, fetch that parent issue via `gh issue view <n> --json number,title,state,body,labels,comments`.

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
