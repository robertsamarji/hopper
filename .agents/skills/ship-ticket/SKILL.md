---
name: ship-ticket
description: Branch <type>/ticket-<n>, commit, PR, merge to main — close the spec parent only on the last ticket.
disable-model-invocation: true
---

Ship one **ticket** (GitHub issue) to `main`: branch `<type>/ticket-<n>`, commit outstanding work, open a PR, merge, update local `main`.

Issue tracker mechanics and `gh` sandbox notes: `docs/agents/issue-tracker.md`. Commits: call the Skill tool with "git-commit". PR titles: call the skill tool with "pr-title". Run `gh` (and push/merge) with full network; on sandbox `gh` failures, use the GitLens MCP git/issue tools per that doc.

## Parse

- **Ticket** `<n>` is required (`#123`, `123`, or words naming one issue).
- Optional **spec** override: parent issue number the user names. If it disagrees with the ticket’s linked parent, stop and ask.

**Done when:** ticket number is fixed and parent is resolved or explicitly absent.

## Resolve spec parent

```bash
gh issue view <n> --json number,title,state,parent,body
```

1. `parent.number` from JSON is the **spec** when present.
2. No `parent`: first line matching `Part of #<digits>` in the body (see issue-tracker doc).
3. Still no parent: PR closes only the ticket.

## Last ticket (close spec?)

Close the spec in the PR only when this ticket is the **last open child** of that spec.

```bash
gh issue view <spec> --json subIssues
```

- Let **open siblings** = sub-issues with `state == OPEN` and `number != <ticket>`.
- **Close spec** when there is a spec and `open siblings` is empty.
- If `subIssues.totalCount` exceeds `subIssues.nodes` length, page with `gh api` (parent sub-issues) before deciding.

Tell the user: ticket always closes; spec closes only when **close spec** is true.

**Done when:** closing lines for the PR are chosen (`Closes #<ticket>` plus `Closes #<spec>` only when **close spec**).

## Branch and commit

Unless the user forbids commits, they asked for one here.

1. Load `git-commit` and `pr-title` (if not already loaded) so the allowed `<type>` set and primary-change rule are in context before branching.
2. Parallel: `git status`, `git diff` (staged and unstaged), `git log -5 --oneline`.
3. Refuse paths that look like secrets (`.env`, credentials, keys). Warn; do not stage them.
4. Branch `<type>/ticket-<n>`: pick `<type>` from the diff/commits and ticket title using `pr-title`’s primary-change rule so the branch `<type>` aligns with the PR title `<type>`.
   - On `main`: create `<type>/ticket-<n>` with `git checkout -b` from current HEAD.
   - Already on `<type>/ticket-<n>` or another existing branch for `#<n>`: stay on it.
   - On an unrelated non-`main` branch: stop and ask.
   - Do not reset or force-push `main`.
5. Stage all safe changes. Nothing to commit: skip the commit; continue.
6. Commit in one non-interactive commit using `git-commit`’s message format from the diff and ticket title (`gh issue view`).

**Done when:** on a branch for `#<n>`, work is committed or intentionally clean, and you have not staged secrets.

## Push and PR

1. `git push -u origin HEAD`
2. Base `main`. Title via `pr-title`; body: short summary, test plan bullets, and closing keywords:
   - Always: `Closes #<ticket>`
   - When **close spec**: also `Closes #<spec>`
3. Write the PR body to a temporary file in the workspace (e.g., `.pr-body.md`), run `gh pr create --body-file <path>` (or `gh pr edit --body-file <path>` if a PR already exists for this branch), and delete the temporary file afterwards. When `implement-x` captured verification screenshots or videos, attach each file with `--attach <path>` (see `docs/agents/issue-tracker.md`).
4. **Mark Acceptance Criteria**: update the ticket body (`[ ]` → `[x]`) for every criterion `implement-x` reported as verified, using `implement-x`'s verdict rather than re-assessing it. Leave any blocked or unverified criterion unchecked.

**Done when:** PR URL is known, closing keywords match **close spec**, any verification media is attached, and verified Acceptance Criteria are checked off on the ticket.

## Merge and sync

1. Mergeable now: `gh pr merge <number> --squash --delete-branch` (if rejected, retry with `--merge` or `--rebase` to match repo settings).
2. Checks still running: `gh pr merge <number> --auto --squash --delete-branch` and wait until merged (`gh pr view --json state,mergeable,statusCheckRollup`); if checks fail, stop and report.
3. `git checkout main && git pull`

Report: PR link, whether the spec was closed, and current `main` SHA.

**Done when:** PR is merged on GitHub and local `main` is up to date with `origin/main`.
