# Code Review (Shared) for Issue #{{issue.number}}

> **Delegation note**: This shared-mode orchestrator delegates to two parallel `research` sub-agents that read the canonical single-source-of-truth rubrics in `.hopper/prompts/review-standards.md` and `.hopper/prompts/review-spec.md`.

Coordinate parallel, read-only standards and specification compliance reviews for issue `#{{issue.number}}`.

## Rules

- **Read-only**: Do not modify any source files during review, do not run formatters or fixers, and do not run git branch, commit, push, PR, or GitHub issue-editing commands — shipping is handled exclusively by the `ship` step.
- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.

## 1. Resolve Base Branch and Check for Changes

1. Resolve the base branch `<base>` and diff ref `<base-ref>`:
   - If `HOPPER_BASE_BRANCH` is set and non-empty, use it as `<base>`.
   - Otherwise, try `git symbolic-ref refs/remotes/origin/HEAD` and strip the `refs/remotes/origin/` prefix.
   - If that fails, try `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
   - If all fail, fall back to `main`.
   - Resolve `<base-ref>`: if `git rev-parse --verify --quiet "refs/remotes/origin/<base>"` succeeds, use `origin/<base>`; otherwise fall back to `<base>` (preferring `origin/<base>` avoids false diffs against a stale local `<base>` branch).
2. Check whether there are any changes relative to `<base-ref>`:
   - Run `git status --porcelain`.
   - If the working tree has staged or unstaged tracked changes, check `git diff <base-ref>`; otherwise check `git diff <base-ref>...HEAD`.
   - List untracked files with `git ls-files --others --exclude-standard`.
   - If both the diff and the untracked file list are empty, output `NO CHANGES` and stop immediately without spawning sub-agents.

## 2. Prepare Issue and Parent Spec Context

1. Collect the verbatim `<hopper-issue>` block from earlier in this conversation. If Turn 1 was auto-compacted and `<hopper-issue>` is no longer available verbatim, re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}}`.
2. Collect the verbatim `<hopper-parent-issue>` block if present in this conversation. If absent or compacted and the issue body contains a `Part of #<digits>` reference, fetch that parent issue via `gh issue view <n>`.

## 3. Spawn Parallel Read-Only Sub-Agents

Launch **two parallel `research` sub-agents** (`Model: "inherit"`) in a single turn. Output no filler text while waiting for them to complete:

1. **Standards reviewer** (`research`, `Model: "inherit"`):
   - Instruct it to read `.hopper/prompts/review-standards.md` and apply its full rubric, rules, and output format for issue `#{{issue.number}}` using the resolved `<base-ref>` (preferring `origin/<base>` over `<base>`).
2. **Spec compliance reviewer** (`research`, `Model: "inherit"`):
   - Instruct it to read `.hopper/prompts/review-spec.md` and apply its full rubric, rules, and output format for issue `#{{issue.number}}` using the resolved `<base-ref>` (preferring `origin/<base>` over `<base>`).
   - Inline the verbatim `<hopper-issue>` and `<hopper-parent-issue>` (if applicable) blocks directly in the sub-agent prompt, because `research` sub-agents run without network access and cannot call `gh`.

### Git Worktree Sandbox Fallback

If either `research` sub-agent reports that `git` failed due to worktree sandbox restrictions (for example, when `.git` points outside the workspace):

1. Capture the diff against `<base-ref>` (`git diff <base-ref>` if tracked working-tree changes exist, otherwise `git diff <base-ref>...HEAD`) and the untracked file list (`git ls-files --others --exclude-standard`) yourself in the parent turn.
2. Re-invoke only the affected `research` sub-agent (`Model: "inherit"`) with the captured diff and untracked file list provided directly in its prompt.

## 4. Output Format

Emit both reviews clearly separated under these exact headings, preserving each sub-agent's findings and summary count line:

```markdown
## Review: Standards

<standards sub-agent review>

## Review: Spec Compliance

<spec sub-agent review>
```
