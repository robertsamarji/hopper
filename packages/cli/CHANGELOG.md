# @hopper/cli

## 0.7.0

### Minor Changes

- Add prompt `addToContext` response mode, per-step `isolated` override in shared sessions, and mixed shared/isolated resume and run support; track CLI commands via bunli hook and swallow async update-check spawn errors.

### Patch Changes

- Updated dependencies
  - @hopper/core@0.7.0

## 0.6.1

### Patch Changes

- Updated dependencies
  - @hopper/core@0.6.1

## 0.6.0

### Minor Changes

- Add `skipIssuesWithOpenPr` flow filter rule, handle branch collisions and PR superseding, and hand off unmerged ship PRs to human triage.

### Patch Changes

- Updated dependencies
  - @hopper/core@0.6.0

## 0.5.0

### Minor Changes

- Add slash commands support (`slashCommands` schema, two-block ACP prompts, Phase 5 slash-command and `/browser` preflight, run/TUI persistence and display, live E2E suites, and docs) and scope worktree `--add-dir` to auto turns.

### Patch Changes

- Updated dependencies
  - @hopper/core@0.5.0

## 0.4.1

### Patch Changes

- Verify squash- and rebase-merged worktrees via 3-way merge against `origin/<base>` when the base branch advances, and poll process group exit after child close.
- Updated dependencies
  - @hopper/core@0.4.1

## 0.4.0

### Minor Changes

- Auto-approve `agy acp` permission requests when `dangerously-skip` is enabled and pipe `ship` PR bodies via stdin to avoid argument-length and escaping issues.

### Patch Changes

- Updated dependencies
  - @hopper/core@0.4.0

## 0.3.0

### Minor Changes

- Add Run resume support (`hopper issue --resume` and `hopper flow --resume` with `--flow`, `--run`, and `--from-step` replay, summarization-only resume, Run Store v3, resume lineage, worktree path, and recovery hints) and detect `agy acp` soft-error quota responses.

### Patch Changes

- Updated dependencies
  - @hopper/core@0.3.0

## 0.2.0

### Minor Changes

- Add git worktree Workspace mode (`workspace.mode: "worktree"`) with the required `workspace` config envelope, automatic worktree provisioning and isolated Run execution, hygiene gate and cleanup policies, and worktree-first Starter Config and prompts.

### Patch Changes

- Updated dependencies
  - @hopper/core@0.2.0

## 0.1.2

### Patch Changes

- Migrate legacy v1 Run Store databases to schema v2 (backfilling `runs.human_wait_ms` and upgrading legacy prompt step details) and wrap SQLite prepare errors in `createRun` as `RunStoreError`.
- Updated dependencies
  - @hopper/core@0.1.2

## 0.1.1

### Patch Changes

- Replace full-screen OpenTUI prompts with inline raw-TTY spinner, confirm, select, and password prompts so CLI output is preserved without clearing the terminal.
- Updated dependencies
  - @hopper/core@0.1.1
