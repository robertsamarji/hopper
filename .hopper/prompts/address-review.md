# Address Code Review Findings for Issue #{{issue.number}}

Triage and resolve the review findings produced by the standards and spec reviews for issue `#{{issue.number}}`.

## Rules

- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not run git branch, commit, push, PR, or GitHub issue-editing commands — shipping is handled exclusively by the `ship` step.

## Workflow

1. Read the review findings from `<step-context name="review-standards">` and `<step-context name="review-spec">` inside `<hopper-run-context>` when present (`isolated` mode); otherwise read them from the preceding `code-review` turn (`## Review: Standards` and `## Review: Spec Compliance`) in the current conversation (`shared` mode).
2. If both reviews report zero findings or `NO CHANGES`, make no edits, state that there were no review findings to address, and finish cleanly.
3. Triage and fix findings:
   - Fix every valid `[HARD VIOLATION]`, `[SPEC GAP]`, `[DEFECT]`, and `[SCOPE CREEP]` finding.
   - Evaluate each `[JUDGEMENT CALL]` finding and apply every clearly warranted improvement or refactoring (this step is the designated place for refactoring).
   - If you dismiss a `[JUDGEMENT CALL]` finding, record a concise 1-line rationale explaining why it was left unchanged.
4. Run targeted verification for every modified area: `bun test <path>` (or `bun test scripts/` for root scripts) and `bun run typecheck`. If `packages/core/src/hopper-config-schema.ts` changed, run `bun run schema:generate && bun run schema:check`. (Formatting/linting via `bun run fix && bun run check` and the full workspace suite run automatically in `final-checks` after `verify`.)
5. In your summary, list each addressed finding, any dismissed `[JUDGEMENT CALL]` with its 1-line rationale, and the commands verified.
