# @hopper/cli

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
