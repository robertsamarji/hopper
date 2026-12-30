# Verify Acceptance Criteria (Shared) for Issue #{{issue.number}}

> **Delegation note**: This shared-mode orchestrator delegates to a fresh `self` sub-agent that reads the canonical single-source-of-truth rubric in `.hopper/prompts/verify.md`.

Independently verify every acceptance criterion for issue `#{{issue.number}}` using a fresh sub-agent with no shared conversation bias.

## Rules

- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not edit GitHub issues, and do not run git branch, commit, push, or PR commands — shipping is handled exclusively by the `ship` step.

## 1. Prepare Issue, Parent Spec, and Run Context

1. Collect the verbatim `<hopper-issue>` block from earlier in this conversation. If Turn 1 was auto-compacted and `<hopper-issue>` is no longer available verbatim, re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}} --json number,title,state,parent,body,labels,comments`.
2. Collect the verbatim `<hopper-parent-issue>` block if present in this conversation. If absent or compacted and the issue has a native `parent` or a `Part of #<digits>` reference in its body, fetch that parent issue via `gh issue view <n> --json number,title,state,body,labels,comments`.
3. Collect the `web-build` command step outcome from `<hopper-run-context>` (when present) so the verification sub-agent has direct host-shell evidence for `@hopper/web` builds without running `next build` in `agy`'s OS sandbox.
4. Collect `verify-web`'s verbatim `## Browser Verification Report` from earlier in this shared conversation (when `verify-web` ran) so the verification sub-agent has direct `/browser` runtime evidence for rendered/interactive `@hopper/web` criteria.

## 2. Spawn Fresh Verification Sub-Agent

Launch a fresh **`self` sub-agent** (`Model: "inherit"`) with no filler text while waiting, instructing it to:

1. Read `.hopper/prompts/verify.md` and follow all rules, verification steps, and output requirements for issue `#{{issue.number}}`.
2. Use the verbatim `<hopper-issue>`, `<hopper-parent-issue>` (if applicable), `web-build` command step outcome from `<hopper-run-context>` (if present), and `verify-web`'s verbatim `## Browser Verification Report` (if `verify-web` ran) inlined in its prompt.
3. Independently verify every acceptance criterion against the final code, automated tests (`bun test ...`), and live CLI/runtime invocation (when applicable) — never trusting prior claims from the parent conversation.
4. Fix any reproducible defects it discovers, add or update tests covering the fix, and re-verify before producing its verdicts.
5. Return a concise defect-fix summary (if any defects were fixed) followed by the verbatim `## Acceptance Criteria Verdicts` block.

## 3. Output Format

Reproduce the sub-agent's defect-fix summary (if any) and the verbatim `## Acceptance Criteria Verdicts` block in your final response so the downstream `ship` step can read it directly from this shared conversation.
