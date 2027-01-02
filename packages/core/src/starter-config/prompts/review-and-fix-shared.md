# Review and Address Findings (Shared) for Issue #{{issue.number}}

> **Delegation note**: This shared-mode step coordinates two parallel read-only `research` sub-agents (reading the canonical rubrics in `.hopper/prompts/review-standards.md` and `.hopper/prompts/review-spec.md`) and then triages and fixes valid findings in the same turn.

Coordinate parallel, read-only standards and specification compliance reviews for issue `#{{issue.number}}`, then triage and resolve valid findings in this same turn.

## Rules

- **Read-only during review**: Do not modify any source files, run formatters/fixers, or apply edits until both `research` sub-agents have finished returning their reviews.
- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not run git branch, commit, push, PR, or GitHub issue-editing commands — shipping is handled exclusively by the `ship` step.

## 1. Resolve Base Branch and Capture Change Context

1. Resolve the base branch `<base>` and diff ref `<base-ref>`:
   - If `HOPPER_BASE_BRANCH` is set and non-empty, use it as `<base>`.
   - Otherwise, try `git symbolic-ref refs/remotes/origin/HEAD` and strip the `refs/remotes/origin/` prefix.
   - If that fails, try `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`.
   - If all fail, fall back to `main`.
   - Resolve `<base-ref>`: if `git rev-parse --verify --quiet "refs/remotes/origin/<base>"` succeeds, use `origin/<base>`; otherwise fall back to `<base>` (preferring `origin/<base>` avoids false diffs against a stale local `<base>` branch).
2. Capture change metadata relative to `<base-ref>`:
   - Run `git status --porcelain`.
   - Choose `<diff-spec>`: if the working tree has staged or unstaged tracked changes, use `<base-ref>`; otherwise use `<base-ref>...HEAD`.
   - Run `git diff --stat <diff-spec>` and `git diff --name-only <diff-spec>`.
   - List untracked files with `git ls-files --others --exclude-standard`.
   - If both the tracked diff and the untracked file list are empty, output `NO CHANGES` and stop immediately without spawning sub-agents.
3. Capture the filtered diff for sub-agent prompts (excluding common lockfile noise from the size threshold):
   - Run `git diff <diff-spec> -- . ':(exclude)bun.lock' ':(exclude)bun.lockb' ':(exclude)package-lock.json' ':(exclude)pnpm-lock.yaml' ':(exclude)yarn.lock'`.
   - If the filtered diff is `<= ~500` lines, keep it verbatim to inline directly in both sub-agent prompts (noting any excluded lockfile changes shown in `git diff --stat`).
   - If the filtered diff exceeds `~500` lines, omit the full diff from the sub-agent prompts and instead pass `<base-ref>`, `git status --porcelain`, `git diff --stat`, the changed tracked file list, and the untracked file list so the sub-agents can inspect the changed and untracked files directly via `read_file`.

## 2. Prepare Issue and Parent Spec Context

1. Collect the verbatim `<hopper-issue>` block from earlier in this conversation. If Turn 1 was auto-compacted and `<hopper-issue>` is no longer available verbatim, re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}} --json number,title,state,parent,body,labels,comments`.
2. Collect the verbatim `<hopper-parent-issue>` block if present in this conversation. If absent or compacted and the issue has a native `parent` or a `Part of #<digits>` reference in its body, fetch that parent issue via `gh issue view <n> --json number,title,state,body,labels,comments`.

## 3. Spawn Parallel Read-Only Sub-Agents

Launch **two parallel `research` sub-agents** (`Model: "inherit"`) in a single turn. Output no filler text while waiting for them to complete:

1. **Standards reviewer** (`research`, `Model: "inherit"`):
   - Instruct it to read `.hopper/prompts/review-standards.md` and apply its full rubric, rules, and output format for issue `#{{issue.number}}`.
   - Provide `<base-ref>`, `git status --porcelain`, `git diff --stat`, the changed tracked file list, the untracked file list, and either the captured filtered diff (when `<= ~500` lines) or explicit instructions to read the listed changed/untracked files directly via `read_file` without re-running `git diff`.
2. **Spec compliance reviewer** (`research`, `Model: "inherit"`):
   - Instruct it to read `.hopper/prompts/review-spec.md` and apply its full rubric, rules, and output format for issue `#{{issue.number}}`.
   - Provide the exact same change context (`<base-ref>`, status, `diff --stat`, changed/untracked file lists, and inlined diff when `<= ~500` lines).
   - Inline the verbatim `<hopper-issue>` and `<hopper-parent-issue>` (if applicable) blocks directly in the sub-agent prompt, because `research` sub-agents run without network access and cannot call `gh`.

### Fallback for Missing Diff Context

Only if either `research` sub-agent explicitly reports that it could not inspect a specific file's diff due to worktree sandbox restrictions (for example, on a large-diff run where the full diff was omitted):

1. Capture the requested diff hunks in this parent turn.
2. Re-invoke only the affected `research` sub-agent (`Model: "inherit"`) with those hunks provided directly in its prompt.

## 4. Triage and Address Findings

Once both reviews have returned:

1. If both reviews report zero findings, make no edits, record that there were no review findings to address, and proceed directly to Section 5.
2. Otherwise, triage and fix findings in this same turn:
   - Fix every valid `[HARD VIOLATION]`, `[SPEC GAP]`, `[DEFECT]`, and `[SCOPE CREEP]` finding.
   - Evaluate each `[JUDGEMENT CALL]` finding and apply every clearly warranted improvement or refactoring (this step is the designated place for refactoring).
   - If you dismiss a `[JUDGEMENT CALL]` finding, record a concise 1-line rationale explaining why it was left unchanged.
3. Run targeted tests and typechecking covering every modified area to confirm all fixes pass without regressions. (Formatting/linting and the full check suite run automatically in `final-checks` after `verify`.)

## 5. Output Format

Emit both reviews clearly separated under these exact headings (preserving each sub-agent's findings and summary count line), followed by the triage and fix summary:

```markdown
## Review: Standards

<standards sub-agent review>

## Review: Spec Compliance

<spec sub-agent review>

## Review Findings Addressed

<No review findings to address — or list each addressed finding, any dismissed `[JUDGEMENT CALL]` with its 1-line rationale, and the commands verified>
```
