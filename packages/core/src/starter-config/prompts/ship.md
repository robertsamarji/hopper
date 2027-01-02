# Ship Issue #{{issue.number}}

Commit, push, open or update a pull request, update issue checklists, and merge when eligible for issue `#{{issue.number}}`.

## Rules

- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Never use `--no-verify`, never force-push (`--force` or `--force-with-lease`), never reset `<base>`, and never use `gh pr merge --admin`.

## 1. Resolve Base Branch and Parent Spec

1. Resolve the base branch `<base>` and diff ref `<base-ref>`:
   - If `HOPPER_BASE_BRANCH` is set and non-empty, use it as `<base>`.
   - Otherwise, try `git symbolic-ref refs/remotes/origin/HEAD` and strip the `refs/remotes/origin/` prefix.
   - If that fails, try `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
   - If all fail, fall back to `main`.
   - Resolve `<base-ref>`: if `git rev-parse --verify --quiet "refs/remotes/origin/<base>"` succeeds, use `origin/<base>`; otherwise fall back to `<base>`.
2. Resolve the issue and parent spec `#<spec>` when applicable:
   - Use `<hopper-issue>` and `<hopper-parent-issue>` from the current turn's input when present; otherwise use them from earlier in the current conversation (or re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}} --json number,title,state,parent,body,labels,comments` if Turn 1 was auto-compacted).
   - If `<hopper-parent-issue>` is present (or the fetched issue has a native `parent.number`), use that issue number as `<spec>`.
   - Otherwise, inspect the issue body for the first `Part of #<digits>` line and fetch that issue via `gh issue view <n>`.
3. Evaluate the native sub-issue parent-closing guard (`closeSpec`):
   - Default `closeSpec = false`.
   - Only when a parent spec `#<spec>` exists, query `gh api --paginate repos/{owner}/{repo}/issues/<spec>/sub_issues`.
   - Set `closeSpec = true` **only** if `#{{issue.number}}` appears in `<spec>`'s sub-issues **and** zero other sub-issues have `state == "open"`.

## 2. Branch and Working-Tree Hygiene

1. Inspect `git branch --show-current` (empty string indicates detached `HEAD`), `git status --porcelain`, and commits ahead of `<base-ref>` (`git rev-list --count <base-ref>..HEAD`).
2. If there are no uncommitted changes and zero commits ahead of `<base-ref>`, abort cleanly and report that there are no changes to ship.
3. Choose the Conventional Commit `<type>` (`feat`, `fix`, `refactor`, `chore`, `docs`, `test`) (or keep the current branch's `<type>` prefix when already on a ticket branch for `#{{issue.number}}`) and inspect both local and remote ticket refs before creating or pushing the branch:
   - List local refs (`git for-each-ref --format='%(refname:short)' "refs/heads/<type>/ticket-{{issue.number}}" "refs/heads/<type>/ticket-{{issue.number}}-*"`) and remote refs (`git ls-remote --heads origin "refs/heads/<type>/ticket-{{issue.number}}" "refs/heads/<type>/ticket-{{issue.number}}-*"`).
   - Treat `<type>/ticket-{{issue.number}}` and `<type>/ticket-{{issue.number}}-<k>` (where `<k>` is a positive integer) as the ticket branch family for `#{{issue.number}}`.
   - **If currently on `<base>` or on detached `HEAD` (`git branch --show-current` is empty)**:
     - Candidate branch is `<type>/ticket-{{issue.number}}`.
     - If the candidate already exists locally (`refs/heads/<type>/ticket-{{issue.number}}`) or exists on `origin` and its remote tip is not an ancestor of `HEAD` (`non-fast-forward`, checked via `git merge-base --is-ancestor <remote-sha> HEAD` — treating an unfetched/unknown `<remote-sha>` as diverged), pick the lowest unused sequential integer suffix (`<type>/ticket-{{issue.number}}-2`, `<type>/ticket-{{issue.number}}-3`, …) that is absent from both local and remote refs.
     - Create and check out the chosen branch (`git checkout -b <branch>`).
   - **If already on a ticket branch for `#{{issue.number}}`** (matching `/ticket-{{issue.number}}` or `/ticket-{{issue.number}}-<digits>`, such as during a resumed **Run**):
     - If that branch exists on `origin` and its remote tip is not an ancestor of `HEAD` (`non-fast-forward`), pick the lowest unused sequential integer suffix (`<type>/ticket-{{issue.number}}-2`, `<type>/ticket-{{issue.number}}-3`, …) that is absent from both local and remote refs and rename the current local branch (`git branch -m <new-branch>`).
     - Otherwise, stay on the current ticket branch.
   - **If on any other unrelated non-`<base>` branch**: abort cleanly without modifying git state.

## 3. Secret Refusal and Commit

1. Inspect all modified and untracked files before staging. Refuse to stage or commit secrets or credential artifacts (`.env`, `.env.*`, `*.pem`, `*.key`, credentials files, private keys, or raw tokens/API keys). If any are present, abort cleanly and report the offending path(s).
2. Stage the intended changes and create a non-interactive Conventional Commit (`<type>(<optional-scope>): <subject>`):
   - Keep the subject line strictly under 60 characters with no trailing period.
   - Skip creating a new commit if all changes are already committed on the issue branch.

## 4. Push and Open or Update Pull Request

1. Push the branch with `git push -u origin <branch>` (never use `--force` or `--force-with-lease`).
   - If the push is rejected as `non-fast-forward` because a remote ref appeared or diverged since step 2, re-inspect local (`git for-each-ref`) and remote (`git ls-remote --heads origin`) `<type>/ticket-{{issue.number}}*` refs, rename the local branch (`git branch -m <new-branch>`) to the next unused sequential integer suffix (`<type>/ticket-{{issue.number}}-2`, `<type>/ticket-{{issue.number}}-3`, …), and push with `git push -u origin <new-branch>`.
2. If pushing a suffixed branch (`<type>/ticket-{{issue.number}}-<k>`), discover all open pull requests across colliding `<type>/ticket-{{issue.number}}*` branches:
   - Run `gh pr list --state open --limit 1000 --json number,headRefName,url` and collect every open PR (excluding the PR for the current branch) whose `headRefName` matches `<type>/ticket-{{issue.number}}` or `<type>/ticket-{{issue.number}}-<digits>` (any colliding `<type>/ticket-{{issue.number}}*` branch).
   - Keep this list of superseded PRs (`#<old>` and its `<old-branch>`) for cross-linking and post-merge cleanup.
3. Check for an existing PR on the branch (`gh pr view --json number,url,state`). Pipe the PR body over standard input using a single-quoted heredoc (`<<'EOF'`) to create a ready-for-review PR against `<base>` (`gh pr create --base <base> --title ... --body-file - <<'EOF'`) or update the existing PR (`gh pr edit --title ... --body-file - <<'EOF'`). Do not write a temporary file to the workspace for the PR body. Never pass `--attach`.
4. PR formatting:
   - Title: Conventional Commit format, strictly under 72 characters.
   - Body must include:
     - `## Summary`
     - `## Verification` (grounded in `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise the earlier `verify` turn in the current conversation, along with command step outcomes)
     - `## Blocked Acceptance Criteria` (only when any criterion is `BLOCKED` in `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise the earlier `verify` turn in the current conversation)
     - `Supersedes #<old>` (one line per superseded open PR, only when pushing a suffixed branch that supersedes open PR(s))
     - `Closes #{{issue.number}}`
     - `Closes #<spec>` (only when `closeSpec = true`)
5. If pushing a suffixed branch with superseded open PR(s), post a cross-link comment on each `#<old>` PR (via `gh pr comment <old> --body-file - <<'EOF'`) linking the new superseding PR (`#<new>` / URL) and noting that `#<old>` will remain open until `#<new>` is confirmed `MERGED`.

## 5. Update Issue Checklist

1. Fetch the fresh issue body via `gh issue view {{issue.number}} --json body --jq .body`.
2. If the body contains `- [ ]` checklist items, read `## Acceptance Criteria Verdicts` from `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise from the earlier `verify` turn in the current conversation, and toggle `- [ ]` to `- [x]` **strictly** for criteria unambiguously marked `VERIFIED`, then save with `gh issue edit {{issue.number}} --body-file -`.
3. Skip editing the issue body if no checklist exists or if verdicts cannot be matched unambiguously.

## 6. Merge or Leave Open and Workspace-Aware Teardown

1. Check `## Acceptance Criteria Verdicts` from `<step-context name="verify">` inside `<hopper-run-context>` when present, otherwise from the earlier `verify` turn in the current conversation.
2. **If zero criteria are `BLOCKED`**:
   - Choose the merge strategy: `--squash` (if the repository disallows squash merges, fall back to `--merge`, then `--rebase`). Never use `--admin`.
   - **When `HOPPER_WORKSPACE_MODE=worktree`**:
     - Do **not** pass `--delete-branch` to `gh pr merge` (it attempts a local `git checkout <base>` that fails inside a linked worktree when `<base>` is checked out in the main repository).
     - Prefer `gh pr merge --auto <strategy>`; if `--auto` is unavailable or fails, wait for checks with `gh pr checks --watch` and then run `gh pr merge <strategy>`.
     - Once merged, delete the remote branch if it still exists (e.g., `git push origin --delete <branch>`, ignoring if GitHub already auto-deleted it on merge).
     - Skip `git checkout <base> && git pull --ff-only` — Hopper core verifies workspace hygiene, removes the worktree, and cleans up the local ticket branch automatically.
   - **When `HOPPER_WORKSPACE_MODE=in-place` (or unset)**:
     - Prefer `gh pr merge --auto <strategy> --delete-branch`; if `--auto` is unavailable or fails, wait for checks with `gh pr checks --watch` and then run `gh pr merge <strategy> --delete-branch`.
     - Once merged, fetch and return to `<base>`: `git fetch origin <base> && git checkout <base> && git pull --ff-only`.
   - **When superseded `#<old>` PR(s) exist**:
     - Leave every `#<old>` PR open until the new PR `#<new>` is confirmed `MERGED`.
     - Even when `gh pr merge --auto` queued the merge, watch/wait for checks (`gh pr checks <new> --watch`) and confirm `#<new>`'s state is `MERGED` (polling `gh pr view <new> --json state --jq .state` briefly after checks pass until it equals `MERGED`, since auto-merge completes asynchronously).
     - Only once `#<new>` is confirmed `MERGED`: close each `#<old>` PR (`gh pr close <old> --comment "Superseded by #<new> (merged)."`) and delete its stale remote branch if it still exists (`git push origin --delete <old-branch>`, ignoring if already deleted).
     - If checks or merge fail or stall (so `#<new>` is not confirmed `MERGED`), do not close any `#<old>` PR or delete its remote branch — leave every `#<old>` PR open and follow step 3 below.
3. **If any criterion is `BLOCKED`, or if CI/merge fails**:
   - Leave the PR open (never use `--admin`), leave every `#<old>` PR open if superseded PR(s) exist (do not close them or delete their remote branches), and report the exact blocker or failure.
   - Perform a best-effort triage label handoff on `#{{issue.number}}`:
     - Inspect the issue's current labels (`gh issue view {{issue.number}} --json labels --jq '[.labels[].name]'`) and remove `ready-for-agent` (`gh issue edit {{issue.number}} --remove-label "ready-for-agent"`) only if it is present on the issue.
     - Check whether `ready-for-human` already exists in the repository (`gh api repos/{owner}/{repo}/labels/ready-for-human`) and add `ready-for-human` (`gh issue edit {{issue.number}} --add-label "ready-for-human"`) only if that label exists.
     - This label swap is best-effort: never create missing labels (never run `gh label create`) and never fail or abort `ship` if either label is absent or cannot be updated.
   - Post a concise comment on `#{{issue.number}}` (via `gh issue comment {{issue.number}} --body-file - <<'EOF'`) linking the open pull request and summarizing the exact blocker or failure.
   - If `HOPPER_WORKSPACE_MODE=worktree`, stay on the pushed ticket branch and skip `git checkout <base> && git pull --ff-only`.
   - If `HOPPER_WORKSPACE_MODE=in-place` (or unset) and `git status --porcelain` is empty, fetch and return to `<base>`: `git fetch origin <base> && git checkout <base> && git pull --ff-only`.
