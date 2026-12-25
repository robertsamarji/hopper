# Review Spec Compliance for Issue #{{issue.number}}

Perform a read-only specification compliance review of the changes for issue `#{{issue.number}}`.

## Rules

- **Read-only**: Do not modify any files, and do not run git write, commit, PR, or GitHub issue-editing commands.
- Do not invoke slash commands or skill tools, and do not assume any repository-specific skills exist.

## 1. Resolve Base Branch and Capture Diff

1. Resolve the repository's default branch `<base>`:
   - Try `git symbolic-ref refs/remotes/origin/HEAD` and strip the `refs/remotes/origin/` prefix.
   - If that fails, try `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
   - If both fail, fall back to `main`.
2. Capture all changes relative to `<base>`:
   - Run `git status --porcelain`.
   - If the working tree has staged or unstaged tracked changes, run `git diff <base>`; otherwise run `git diff <base>...HEAD`.
   - List untracked files with `git ls-files --others --exclude-standard` and inspect their full contents.
   - If both the diff and untracked file list are empty, output `NO CHANGES` and stop immediately.

## 2. Resolve Issue and Parent Spec

1. Read `<hopper-issue>` thoroughly (title, body, acceptance criteria, and comments).
2. Resolve the parent spec when applicable:
   - If `<hopper-parent-issue>` is present, read it as the parent spec.
   - Otherwise, inspect `<hopper-issue><body>` for the first `Part of #<digits>` line and fetch that issue via `gh issue view <n>`.

## 3. Review Criteria and Output Format

Compare the captured diff and untracked files strictly against `<hopper-issue>` and its parent spec:

- Keep the entire review concise (`<= ~400` words).
- Tag every finding with one of:
  - `[SPEC GAP]` — a required behavior, edge case, or acceptance criterion is missing or incomplete.
  - `[SCOPE CREEP]` — unrequested changes outside the ticket/spec scope (including unintended edits to `hopper.json` or `.hopper/`).
  - `[DEFECT]` — a functional bug, logic error, or broken contract in the implementation or tests.
- For each finding, quote the relevant line from `<hopper-issue>` or the parent spec and include the file path and line reference.
- If there are no findings, state that the implementation matches the spec.
- End with a single summary count line: `Findings: <A> spec gaps, <B> scope creep, <C> defects`.
