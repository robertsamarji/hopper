---
name: pr-title
description: "Draft PR titles using Conventional Commits. Use when creating, renaming, or drafting a pull request title."
---

# PR Title

Draft a single Conventional Commits title for a pull request.

## Process

1. **Inspect branch changes**: Determine the base branch (default `main`, or the PR's target base). Run `git log <base>..HEAD --oneline` and `git diff <base>...HEAD --stat` (inspect the full diff where the stat is ambiguous). If there are no commits ahead of `<base>`, inspect the working tree (`git status`, `git diff`) instead. Stop if there are no changes to summarize.
2. **Synthesize the change**:
   - Single-commit branch: align with that commit's subject, normalized to the PR title rules below.
   - Multi-commit branch: pick one type and description for the primary user-facing change (prefer `feat` or `fix` over supporting `refactor`, `test`, or `chore`).
3. **Draft the title**: Compose one title matching the format below and return the plain title string (or pass it directly to the caller's PR creation flow).

## Guardrails

- Draft only: return or supply the title string and leave `gh pr create` / `gh pr edit` to the caller or an explicit user request.
- Keep issue references (`Closes #123`) in the PR body rather than the title so squash-merges stay clean and within the length limit.

## PR Title Format

```text
<type>(<optional-scope>): <short description>
```

### Types

Pick one lowercase type matching the primary change:

- `feat`: New feature or capability.
- `fix`: Bug fix.
- `refactor`: Code restructure that neither fixes a bug nor adds a feature.
- `docs`: Documentation-only change.
- `style`: Formatting, whitespace, or lint-only change with no behaviour change.
- `test`: Adding or updating tests.
- `chore`: Build tasks, tooling, dependencies, or config with no production code change.

### Header

- **Scope**: Optional short package or area name when changes are localized (e.g. `docs`, `cli`, `core`, `agents`); omit when changes span multiple unrelated areas or are repo-wide.
- **Short description**: Imperative present tense (e.g. `add login validation`), lowercase start, no trailing period.
- **Length**: Keep the full title line under 72 characters.
- **Breaking change**: Append `!` before `:` (e.g. `feat(api)!: drop legacy endpoints`).
