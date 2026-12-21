---
name: implement-x
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it and its parent spec (if linked via `parent` or `Part of #<n>`) via `docs/agents/issue-tracker.md`, and state the ticket's title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking and single test files (`bun test <path>`) regularly while implementing.

## Handoff (do this only after all intended edits are finished)

Wait until all intended implementation edits are finished, then run these steps **in order** (leave committing and PR creation to `ship-ticket`):

1. **Lint/format (Ultracite: oxlint + oxfmt)** — `bun run fix`, then verify clean with `bun run check`.
2. **Typecheck** — `bun run typecheck`.
3. **Tests** — `bun run test` (runs `turbo run test`, which also builds affected packages).

Fix any failures from steps 1–3 and re-run what failed until clean.

4. **Code review** — Read and follow `.agents/skills/code-review-x/SKILL.md` against `main` for the implemented ticket or spec. This step is required; run the full two-axis review rather than an inline pass or third-party review tool.
5. **Address review findings** — Fix valid findings from `code-review-x` (hard standard violations, spec gaps, and clearly warranted smells), then re-run any affected checks from steps 1–3 until clean. Note any dismissed judgement calls briefly in your final summary.
6. **Verify acceptance criteria** — Check every acceptance criterion on the ticket/spec against the final code.
   - Back each criterion with tests and, when the change touches CLI behavior, live CLI invocation (run the affected commands with real inputs/flags and verify stdout/stderr and exit codes). Skip live CLI invocation when the change has no CLI surface.
   - If verification exposes a defect, fix it and re-run any affected checks from steps 1–3 before finishing.
   - **Done when:** your final summary lists each acceptance criterion's verdict (verified or blocked, with reason).
