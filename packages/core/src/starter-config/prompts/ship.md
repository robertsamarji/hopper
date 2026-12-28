# Ship Issue #{{issue.number}}

Commit, push, open or update a pull request, update issue checklists, and merge when eligible for issue `#{{issue.number}}`.

## Rules

- Do not invoke slash commands or skill tools, and do not assume any repository-specific skills exist.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Never use `--no-verify`, never force-push (`--force` or `--force-with-lease`), never reset `<base>`, and never use `gh pr merge --admin`.

## 1. Resolve Base Branch and Parent Spec

1. Resolve the repository's default branch `<base>`:
   - Try `git symbolic-ref refs/remotes/origin/HEAD` and strip the `refs/remotes/origin/` prefix.
   - If that fails, try `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
   - If both fail, fall back to `main`.
2. Resolve the issue and parent spec `#<spec>` when applicable:
   - Use `<hopper-issue>` and `<hopper-parent-issue>` from the current turn's input when present; otherwise use them from earlier in the current conversation (or re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}}` if Turn 1 was auto-compacted).
   - If `<hopper-parent-issue>` is present, use its issue number as `<spec>`.
   - Otherwise, inspect the issue body for the first `Part of #<digits>` line and fetch that issue via `gh issue view <n>`.
3. Evaluate the native sub-issue parent-closing guard (`closeSpec`):
   - Default `closeSpec = false`.
   - Only when a parent spec `#<spec>` exists, query `gh api --paginate repos/{owner}/{repo}/issues/<spec>/sub_issues`.
   - Set `closeSpec = true` **only** if `#{{issue.number}}` appears in `<spec>`'s sub-issues **and** zero other sub-issues have `state == "open"`.

## 2. Branch and Working-Tree Hygiene

1. Inspect `git branch --show-current`, `git status --porcelain`, and commits ahead of `<base>` (`git rev-list --count <base>..HEAD`).
2. If there are no uncommitted changes and zero commits ahead of `<base>`, abort cleanly and report that there are no changes to ship.
3. Choose the Conventional Commit `<type>` (`feat`, `fix`, `refactor`, `chore`, `docs`, `test`) and target branch `<type>/ticket-{{issue.number}}`:
   - If currently on `<base>`, create and check out `<type>/ticket-{{issue.number}}`.
   - If already on an issue branch ending in `/ticket-{{issue.number}}`, stay on that branch.
   - If on any other unrelated non-`<base>` branch, abort cleanly without modifying git state.

## 3. Secret Refusal and Commit

1. Inspect all modified and untracked files before staging. Refuse to stage or commit secrets or credential artifacts (`.env`, `.env.*`, `*.pem`, `*.key`, credentials files, private keys, or raw tokens/API keys). If any are present, abort cleanly and report the offending path(s).
2. Stage the intended changes and create a non-interactive Conventional Commit (`<type>(<optional-scope>): <subject>`):
   - Keep the subject line strictly under 60 characters with no trailing period.
   - Skip creating a new commit if all changes are already committed on the issue branch.

## 4. Push and Open or Update Pull Request

1. Push the branch with `git push -u origin <branch>`.
2. Check for an existing PR on the branch (`gh pr view --json number,url,state`). Write the PR body to a temporary file in the workspace (e.g., `.pr-body.md`), create a ready-for-review PR against `<base>` (`gh pr create --base <base> --title ... --body-file <path>`) or update the existing PR (`gh pr edit --title ... --body-file <path>`), and remove the temporary file afterwards. Never pass `--attach`.
3. PR formatting:
   - Title: Conventional Commit format, strictly under 72 characters.
   - Body must include:
     - `## Summary`
     - `## Verification` (grounded in `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise the earlier `verify` turn in the current conversation, along with command step outcomes)
     - `## Blocked Acceptance Criteria` (only when any criterion is `BLOCKED` in `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise the earlier `verify` turn in the current conversation)
     - `Closes #{{issue.number}}`
     - `Closes #<spec>` (only when `closeSpec = true`)

## 5. Update Issue Checklist

1. Fetch the fresh issue body via `gh issue view {{issue.number}} --json body --jq .body`.
2. If the body contains `- [ ]` checklist items, read `## Acceptance Criteria Verdicts` from `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise from the earlier `verify` turn in the current conversation, and toggle `- [ ]` to `- [x]` **strictly** for criteria unambiguously marked `VERIFIED`, then save with `gh issue edit {{issue.number}} --body-file -`.
3. Skip editing the issue body if no checklist exists or if verdicts cannot be matched unambiguously.

## 6. Merge or Leave Open and Return to Base

1. Check `## Acceptance Criteria Verdicts` from `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise from the earlier `verify` turn in the current conversation.
2. **If zero criteria are `BLOCKED`**:
   - Merge the PR using `--squash --delete-branch` (if the repository disallows squash merges, fall back to `--merge --delete-branch`, then `--rebase --delete-branch`).
   - Prefer `gh pr merge --auto <strategy> --delete-branch`; if `--auto` is unavailable or fails, wait for checks with `gh pr checks --watch` and then run `gh pr merge <strategy> --delete-branch`. Never use `--admin`.
   - Once merged, return to `<base>`: `git checkout <base> && git pull --ff-only`.
3. **If any criterion is `BLOCKED`, or if CI/merge fails**:
   - Leave the PR open (never use `--admin`) and report the exact blocker or failure.
   - If `git status --porcelain` is empty, return to `<base>`: `git checkout <base> && git pull --ff-only`.
