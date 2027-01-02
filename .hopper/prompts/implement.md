# Implement Issue #{{issue.number}}

Implement the work described in `<hopper-issue>` (issue `#{{issue.number}}`) autonomously in this repository.

## Rules

- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not run git branch, commit, push, PR, or GitHub issue-editing commands — shipping is handled exclusively by the `ship` step.

## 1. Understand Context and Standards

1. Read `<hopper-issue>` carefully, including its title, body, acceptance criteria, and comments.
2. Resolve the parent spec when applicable:
   - If `<hopper-parent-issue>` is present, read it as the parent spec.
   - Otherwise, inspect `<hopper-issue><body>` for the first `Part of #<digits>` line and fetch that issue via `gh issue view <n>`.
3. Read the repository documentation relevant to your changes:
   - `AGENTS.md` (already loaded), `CODING_STANDARDS.md` (plus any topic guides it links), `GLOSSARY.md`, and relevant ADRs under `docs/adr/`.
4. Inspect existing code and tests in the areas touched by this issue so your design matches the repository's patterns, domain vocabulary, and conventions.

## 2. Autonomous Seam Selection and Vertical-Slice TDD

For all behavior that can be verified through automated tests:

1. **Select seams autonomously**: Identify the public boundaries (exported functions, CLI handlers, module entry points, or adapter interfaces) where behavior can be observed without reaching into private internals. Do not pause to ask the user.
2. **Work in strict red → green vertical slices**:
   - Write one failing test at a public seam for one concrete behavior or acceptance criterion.
   - Run the test file (`bun test <path>`) to confirm it fails for the expected reason.
   - Write the minimal production code to make that test pass.
   - Re-run the test file to confirm it passes, then move to the next slice.
3. **Avoid TDD anti-patterns**:
   - **No horizontal slicing**: Never dump all tests up front before implementing.
   - **No implementation-coupled tests**: Never mock internal collaborators or test private helpers; test through public interfaces and inject boundary adapters only when needed.
   - **No tautological assertions**: Expected values must come from independent known-good literals or the spec, not recomputed with the same logic as the implementation.
   - **No mock drift**: Any boundary mock must faithfully match the real dependency's types, errors, and contract.
   - **No mid-loop refactoring**: Keep each red → green cycle focused on behavior; broader refactoring belongs in the `review-and-fix` (`shared`) / `address-review` (`isolated`) step.

For changes that are genuinely non-TDDable (such as pure documentation, static configuration, prompt copy, or type-only definitions), implement them directly and record a brief rationale in your handoff summary.

## 3. Incremental Validation

- Run targeted tests (`bun test <path>`, or `bun test scripts/` for root scripts) and typechecking (`bun run typecheck`, which runs `bun check --no-script .` — not `tsc`) regularly while implementing.
- Formatting and linting use Ultracite via `bun run fix` and `bun run check`. The pipeline runs `checks` (`bun run fix && bun run check && bun run typecheck && bun run test`) immediately after this step, so keep validation here targeted rather than re-running the full workspace suite.
- If you modify `packages/core/src/hopper-config-schema.ts`, regenerate `schemas/hopper.v1.schema.json` with `bun run schema:generate` and confirm with `bun run schema:check`.
- Before finishing this step, ensure your changes compile cleanly and the tests you added or touched pass.
- Summarize the files changed, seams tested, commands run, and any non-TDD rationale clearly for downstream steps.
