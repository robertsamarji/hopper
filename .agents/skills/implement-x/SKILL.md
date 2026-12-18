---
name: implement-x
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking regularly and single test files regularly.

## Handoff (do this only after all intended edits are finished)

Do not run the handoff steps below until you have completed the implementation (no further file changes planned). Then run these steps **in order** on the paths and workspaces you changed:

1. **Lint/format** — run what matches the files you touched:
   - **TypeScript / JSON / CSS (Biome)** — `bun run fix -- <paths you touched>`. Verify only: `bun run check` (or scoped `bun run check -- <paths>` when supported). Biome does not cover Python.
   - **Python** — `bun run python:fix -- <paths you touched or metrology-worker>`. Verify only: `bun run python:check -- …`. If the command reports a missing venv, run `apps/metrology-worker/scripts/setup-venv.sh` from repo root.
2. **Typecheck** — `bun run typecheck -- <workspace(s)>` (Python: `metrology-worker` → `pyright` in that app’s `.venv`).
3. **Tests** — scoped unit tests for what you changed: TypeScript — `bun run test -- …` in the relevant package, or `bun run --filter @cloudkey/<name> test -- …`; Python — `apps/metrology-worker/.venv/bin/pytest <test file or path>` from repo root (cwd is `apps/metrology-worker` per editor settings). Run the full suite for each workspace you touched once at the end.

Fix any failures from steps 1–3 and re-run what failed until clean.

4. **Code review** — Read and follow `.agents/skills/code-review-x/SKILL.md` against `main` for the implemented ticket or spec. This step is required; run the full two-axis review rather than an inline pass or third-party review tool.
5. **Address review findings** — Fix valid findings from `code-review-x` (hard standard violations, spec gaps, and clearly warranted smells), then re-run any affected checks from steps 1–3 until clean. Note any dismissed judgement calls briefly in your final summary.
6. **Verify acceptance criteria** — Check every acceptance criterion on the ticket/spec against the final code.
   - **UI changes only**: verify the affected flows live and capture screenshot or video proof — use **Argent** (`argent-test-ui-flow` / `argent-screen-recording`) for native apps, or the **browser** skill for web apps. Skip UI tooling when the change has no UI.
   - If verification exposes a defect, fix it and re-run any affected checks from steps 1–3 before finishing.
   - **Done when:** your final summary lists each acceptance criterion's verdict (verified or blocked, with reason) and the temporary file paths of any captured screenshots or videos.
