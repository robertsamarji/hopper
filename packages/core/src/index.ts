/**
 * `@hopper/core` package entry point — CLI-production surface only.
 *
 * Exports here are strictly limited to runtime values and types imported by
 * non-test `@hopper/cli` production code (enforced by the CLI surface contract
 * test). Tests, harnesses, and build scripts must import internal core modules
 * directly via relative paths rather than widening this entry point.
 */

// CLI identity & exit-code handoff
export const HOPPER_CLI_NAME = "hopper";

export { createRunExitCodeHandoff } from "./run-orchestration.ts";

export type { RunExitCodeHandoff } from "./run-orchestration.ts";

// CLI commands
export { createFlowCommand } from "./commands/flow.ts";

export { initCommand } from "./commands/init.ts";

export { createIssueCommand } from "./commands/issue.ts";

export { setupCommand } from "./commands/setup.ts";

export { uninstallCommand } from "./commands/uninstall.ts";

export { createUpgradeCommand } from "./commands/upgrade.ts";

// Periodic update-check hooks
export {
  INTERNAL_UPDATE_CHECK_ENV,
  refreshUpdateCheckCache,
  runPeriodicUpdateCheck,
} from "./update-check.ts";

// Interactive Run viewer: `runs` command & TUI handoff (ADR-0005)
export {
  runsCommandOptions,
  runsDeleteCommand,
  runsShowCommand,
} from "./commands/runs.ts";

export { executeRunsList } from "./runs.ts";

export type { RenderInteractiveRunsList } from "./runs.ts";

// Interactive Run viewer: Run Store & query seam (ADR-0005)
export { RunStoreError } from "./run-store.ts";

export type {
  RunHeader,
  RunStatus,
  RunStore,
  RunWithSteps,
} from "./run-store.ts";

export {
  buildListRunsFilter,
  pickRunsListFlags,
  resolveRunsEmptyState,
  resolveRunsEmptyStateFromStore,
} from "./runs-query.ts";

export type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunsEmptyState,
} from "./runs-query.ts";

// Interactive Run viewer: presentation seam (ADR-0005)
export {
  formatAgentQuestionRoundsLines,
  formatDurationWithWait,
  formatOptionalDurationMs,
  formatRunResumedFromLine,
  formatRunWorktreeLine,
  presentRunDetail,
} from "./run-presentation.ts";

export type {
  DurationFormatOptions,
  PresentedAgentQuestions,
  PresentedAgentQuestionsSeverity,
  PresentedCapturedText,
  PresentedCommandAttempt,
  PresentedCommandStepDetail,
  PresentedCommandStreams,
  PresentedOutcomeHandler,
  PresentedPromptFailure,
  PresentedPromptResponse,
  PresentedPromptStepDetail,
  PresentedPromptSummarization,
  PresentedRunStep,
} from "./run-presentation.ts";
