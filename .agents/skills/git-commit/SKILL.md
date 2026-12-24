---
name: git-commit
description: "Create git commits using Conventional Commits. Use when committing changes or writing a commit message."
---

# Git Commit

Create focused, local git commits formatted with Conventional Commits.

## Process

1. **Inspect the working tree**: Run `git status` and review staged changes (`git diff --cached`). If nothing is staged, also review unstaged changes (`git diff`) and untracked files. Stop if there is nothing to commit.
2. **Select commit scope**:
   - If changes are already staged, use only the staged diff.
   - If nothing is staged, evaluate all changes and split unrelated concerns into separate logical commits. Exclude sensitive or unintended files (such as `.env`, credentials, or stray build artifacts).
3. **Gate when needed**:
   - Single, straightforward commit: stage (if needed) and commit directly.
   - Multiple logical commits, or suspicious untracked files: show the proposed plan (files and message per commit) and wait for confirmation before staging or committing.
4. **Commit**: Compose each message using the format below and run `git commit` (if only asked to draft a message, return the message without committing). Report the resulting commit SHA(s) and subject line(s).

## Guardrails

- Stay focused on git: leave lint, typecheck, and test runs to git hooks or explicit requests.
- Let git hooks run (never pass `--no-verify`).
- Keep commits local: create new commits without amending or pushing unless explicitly asked.

## Commit Message Format

```text
<type>(<optional-scope>): <subject>

[optional body]

[optional footer(s)]
```

### Types

Pick one lowercase type matching the change:

- `feat`: New feature or capability.
- `fix`: Bug fix.
- `refactor`: Code restructure that neither fixes a bug nor adds a feature.
- `docs`: Documentation-only change.
- `style`: Formatting, whitespace, or lint-only change with no behaviour change.
- `test`: Adding or updating tests.
- `chore`: Build tasks, tooling, dependencies, or config with no production code change.

### Header

- **Scope**: Optional short package or area name when changes are localized (e.g. `cli`, `core`, `utils`); omit when repo-wide.
- **Subject**: Imperative present tense (e.g. `add login validation`), lowercase start, under 60 characters, no trailing period.
- **Breaking change**: Append `!` before `:` (e.g. `feat(cli)!: drop legacy flags`).

### Body and Footers

- **Body**: Optional and brief — include only to explain _why_ when the subject is not self-evident.
- **Footers**:
  - `BREAKING CHANGE: <impact or migration note>` whenever `!` is used.
  - GitHub issue references (`Closes #123`, `Refs #123`) when the commit corresponds to a known issue.
