# Review Standards for Issue #{{issue.number}}

Perform a read-only code standards review of the changes for issue `#{{issue.number}}`.

## Rules

- **Read-only**: Do not modify any files, do not run formatters or fixers, and do not run git write, commit, PR, or GitHub issue-editing commands.
- Do not invoke slash commands.

## 1. Resolve Base Branch and Capture Diff

If the caller already provided `<base-ref>`, changed/untracked file lists, or a captured diff in its prompt, use that directly (and inspect any listed untracked or omitted large-diff files via `read_file`) instead of re-running `git diff`. Otherwise:

1. Resolve the base branch `<base>` and diff ref `<base-ref>`:
   - If `HOPPER_BASE_BRANCH` is set and non-empty, use it as `<base>`.
   - Otherwise, try `git symbolic-ref refs/remotes/origin/HEAD` and strip the `refs/remotes/origin/` prefix.
   - If that fails, try `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
   - If all fail, fall back to `main`.
   - Resolve `<base-ref>`: if `git rev-parse --verify --quiet "refs/remotes/origin/<base>"` succeeds, use `origin/<base>`; otherwise fall back to `<base>` (preferring `origin/<base>` avoids false diffs against a stale local `<base>` branch).
2. Capture all changes relative to `<base-ref>`:
   - Run `git status --porcelain`.
   - If the working tree has staged or unstaged tracked changes, run `git diff <base-ref>`; otherwise run `git diff <base-ref>...HEAD`.
   - List untracked files with `git ls-files --others --exclude-standard` and inspect their full contents.
   - If both the diff and untracked file list are empty, output `NO CHANGES` and stop immediately.

## 2. Review Criteria

1. Check optional repository standards docs if they exist: `AGENTS.md`, `CLAUDE.md`, `CODING_STANDARDS.md` (and linked topic guides), `GLOSSARY.md`, and relevant ADRs under `docs/adr/`.
2. Evaluate the changes against:
   - **Repository standards** (explicit rules in repo docs). Where repository standards conflict with the baseline below, repository standards win.
   - **Fowler code smell baseline** (all 12 smells):
     1. `Mysterious Name`
     2. `Duplicated Code`
     3. `Feature Envy`
     4. `Data Clumps`
     5. `Primitive Obsession`
     6. `Repeated Switches`
     7. `Shotgun Surgery`
     8. `Divergent Change`
     9. `Speculative Generality`
     10. `Message Chains`
     11. `Middle Man`
     12. `Refused Bequest`
3. Skip rules already enforced by automated linting, formatting, or typechecking tooling.

## 3. Output Format

- Keep the entire review concise (`<= ~400` words).
- Tag every finding with either:
  - `[HARD VIOLATION]` — clear breach of an explicit repository standard or ADR.
  - `[JUDGEMENT CALL]` — design/maintainability smell or discretionary suggestion (all baseline Fowler smells are always `[JUDGEMENT CALL]`).
- Include the file path, line reference, and a brief actionable explanation for each finding.
- If there are no findings, state that the diff is clean.
- End with a single summary count line: `Findings: <N> hard violations, <M> judgement calls`.
