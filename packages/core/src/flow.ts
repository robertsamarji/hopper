import {
  buildFlowQueue,
  diffFlowQueues,
  evaluateFlowFilter,
  formatFlowFilterDriftReasons,
} from "./flow-filter.ts";
import type { FlowQueueSnapshot, OpenRepositoryIssue } from "./flow-filter.ts";
import {
  formatFlowConfirmationPreview,
  formatFlowDriftSkipLine,
  formatFlowDryRunReport,
  formatFlowEmptyQueueMessage,
  formatFlowFetchFailureLine,
  formatFlowFinalSummary,
  formatFlowRefreshDiffNotice,
  formatFlowStartHeader,
} from "./flow-progress.ts";
import type {
  FlowFinalStatus,
  FlowStopReason,
  FlowSummaryEntry,
} from "./flow-progress.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import { isSystemicGitHubFetchFailure } from "./github-issues.ts";
import type { WorkspaceConfig } from "./hopper-config-schema.ts";
import { createRunHost } from "./run-host.ts";
import type { RunHost } from "./run-host.ts";
import {
  createRunExecutionSession,
  createRunSignalScope,
  resolveWorkspaceExecutionMode,
  runAgyReadinessCheck,
  runInteractiveConfirmationGate,
  runProjectPreflight,
  validateWorkspaceFlagCombination,
  withTtySpinner,
} from "./run-orchestration.ts";
import type {
  ExecuteIssueRunResult,
  ProjectPreflightSuccess,
  RunExecutionSession,
  RunSignalScope,
  WorkspaceFlagInput,
} from "./run-orchestration.ts";
import type { RunProgressMode } from "./run-progress-view.ts";
import { EXIT_FAILURE, EXIT_OK } from "./runtime.ts";

const POSITIVE_INT_STRING_PATTERN = /^[1-9]\d*$/u;

export interface FlowFlagInput extends WorkspaceFlagInput {
  pipeline?: string;
  dryRun?: boolean;
  limit?: string;
  yes?: boolean;
  continueOnError?: boolean;
}

export interface FlowCommandResult {
  exitCode: number;
}

export type ParseFlowLimitResult =
  | { ok: true; limit: number | null }
  | { ok: false; error: string };

interface ValidatedFlowInputs {
  limit: number | null;
  dryRun: boolean;
  yes: boolean;
  continueOnError: boolean;
  inPlace: boolean;
  keepWorktree: boolean;
}

type InitialDiscoveryResult =
  | { ok: true; auth: ResolvedGitHubAuth; queue: FlowQueueSnapshot }
  | { ok: false; exitCode: number };

interface FlowLoopState {
  currentQueue: OpenRepositoryIssue[];
  attemptedIssues: Set<number>;
  executedCount: number;
  succeededCount: number;
  failedCount: number;
  interruptedCount: number;
  skippedCount: number;
  fetchFailedCount: number;
  entries: FlowSummaryEntry[];
  stopReason: FlowStopReason | null;
  abortedByError: boolean;
  interrupted: boolean;
}

interface FlowLoopContext {
  preflight: ProjectPreflightSuccess;
  inputs: ValidatedFlowInputs;
  auth: ResolvedGitHubAuth;
  host: RunHost;
  signals: RunSignalScope;
  session: RunExecutionSession;
  repoDisplayName: string;
}

type CandidateStepOutcome = "continue-queue" | "refresh" | "stop";

const writeLines = (
  writer: (line: string) => void,
  lines: readonly string[]
): void => {
  for (const line of lines) {
    writer(line);
  }
};

export const parseFlowLimitFlag = (
  raw: string | undefined
): ParseFlowLimitResult => {
  if (raw === undefined) {
    return { ok: true, limit: null };
  }

  const trimmed = raw.trim();

  if (!POSITIVE_INT_STRING_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid --limit value "${raw}". Expected a positive integer (>= 1).`,
    };
  }

  const parsed = Math.trunc(Number(trimmed));

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return {
      ok: false,
      error: `Invalid --limit value "${raw}". Expected a positive integer (>= 1).`,
    };
  }

  return { ok: true, limit: parsed };
};

const validateFlowInputs = (
  positional: readonly string[],
  flags: FlowFlagInput,
  stderr: (line: string) => void
): ValidatedFlowInputs | null => {
  if (positional.length > 0) {
    stderr(
      `Unexpected positional argument "${positional[0]}". Usage: hopper flow [options]`
    );

    return null;
  }

  const limitResult = parseFlowLimitFlag(flags.limit);

  if (!limitResult.ok) {
    stderr(limitResult.error);

    return null;
  }

  const workspaceFlagCheck = validateWorkspaceFlagCombination(flags);

  if (!workspaceFlagCheck.ok) {
    stderr(workspaceFlagCheck.error);

    return null;
  }

  return {
    limit: limitResult.limit,
    dryRun: flags.dryRun === true,
    yes: flags.yes === true,
    continueOnError: flags.continueOnError === true,
    inPlace: flags.inPlace === true,
    keepWorktree: flags.keepWorktree === true,
  };
};

const discoverInitialFlowQueue = async (params: {
  preflight: ProjectPreflightSuccess;
  repoDisplayName: string;
  host: RunHost;
  signals: RunSignalScope;
}): Promise<InitialDiscoveryResult> => {
  const { preflight, repoDisplayName, host, signals } = params;

  const auth = await host.github.resolveAuth({
    env: host.env,
    cwd: preflight.location.projectRoot,
    homeDir: host.homeDir,
    credentialsFilePath: host.credentialsFilePath,
    onWarning: host.tty.stderr,
  });

  const openIssuesResult = await withTtySpinner(
    host.tty.stdoutIsTTY,
    host.tty.spinnerFactory,
    `Fetching open issues from ${repoDisplayName}...`,
    async () =>
      await host.github.fetchOpenIssues({
        repo: preflight.originRepo,
        auth,
        env: host.env,
        signal: signals.signal,
      })
  );

  if (!openIssuesResult.ok) {
    if (openIssuesResult.reason === "interrupted" || signals.isAborted) {
      return {
        ok: false,
        exitCode: signals.interruptedExitCode(),
      };
    }

    host.tty.stderr(openIssuesResult.message);

    return { ok: false, exitCode: EXIT_FAILURE };
  }

  if (signals.isAborted) {
    return {
      ok: false,
      exitCode: signals.interruptedExitCode(),
    };
  }

  return {
    ok: true,
    auth,
    queue: buildFlowQueue(openIssuesResult.issues, preflight.config.flow),
  };
};

const buildFlowProgressMode = (
  executedCount: number,
  remainingEligibleInQueue: number,
  limit: number | null
): RunProgressMode => {
  const index = executedCount + 1;

  if (limit === null) {
    return {
      kind: "flow",
      index,
      total: executedCount + remainingEligibleInQueue,
    };
  }

  return {
    kind: "flow",
    index,
    total:
      executedCount +
      Math.min(remainingEligibleInQueue, Math.max(0, limit - executedCount)),
  };
};

const markInterrupted = (
  state: FlowLoopState,
  signals: RunSignalScope
): void => {
  state.interrupted = true;
  state.stopReason = {
    kind: "interrupted",
    signal: signals.terminationSignal,
  };
};

const recordRunOutcome = (
  state: FlowLoopState,
  ctx: FlowLoopContext,
  issueNumber: number,
  issueTitle: string,
  runOutcome: ExecuteIssueRunResult
): CandidateStepOutcome => {
  state.executedCount += 1;

  if (runOutcome.pipelineResult.ok) {
    state.succeededCount += 1;
    state.entries.push({
      kind: "run-succeeded",
      issueNumber,
      issueTitle,
      durationMs: runOutcome.durationMs,
      runId: runOutcome.runId,
    });

    return "refresh";
  }

  if (runOutcome.pipelineResult.kind === "interrupted") {
    state.interruptedCount += 1;
    markInterrupted(state, ctx.signals);
    state.entries.push({
      kind: "run-interrupted",
      issueNumber,
      issueTitle,
      durationMs: runOutcome.durationMs,
      runId: runOutcome.runId,
    });

    return "stop";
  }

  state.failedCount += 1;

  state.entries.push({
    kind: "run-failed",
    issueNumber,
    issueTitle,
    durationMs: runOutcome.durationMs,
    runId: runOutcome.runId,
  });

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return "stop";
  }

  if (!ctx.inputs.continueOnError) {
    state.abortedByError = true;
    state.stopReason = { kind: "fail-fast-run-failed" };

    return "stop";
  }

  return "refresh";
};

const processFlowCandidate = async (
  candidate: OpenRepositoryIssue,
  state: FlowLoopState,
  ctx: FlowLoopContext
): Promise<CandidateStepOutcome> => {
  const issueResult = await withTtySpinner(
    ctx.host.tty.stdoutIsTTY,
    ctx.host.tty.spinnerFactory,
    `Fetching issue #${candidate.number} from ${ctx.repoDisplayName}...`,
    async () =>
      await ctx.host.github.fetchIssueContext({
        repo: ctx.preflight.originRepo,
        issueNumber: candidate.number,
        auth: ctx.auth,
        env: ctx.host.env,
        signal: ctx.signals.signal,
      })
  );

  if (!issueResult.ok) {
    if (issueResult.reason === "interrupted" || ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);

      return "stop";
    }

    ctx.host.tty.stderr(issueResult.message);
    ctx.host.tty.stdout(
      formatFlowFetchFailureLine(candidate.number, candidate.title)
    );
    state.fetchFailedCount += 1;
    state.entries.push({
      kind: "fetch-failed",
      issueNumber: candidate.number,
      issueTitle: candidate.title,
    });

    if (isSystemicGitHubFetchFailure(issueResult.reason)) {
      state.abortedByError = true;
      state.stopReason = {
        kind: "systemic-fetch-error",
        reason: issueResult.reason,
      };

      return "stop";
    }

    if (!ctx.inputs.continueOnError) {
      state.abortedByError = true;
      state.stopReason = { kind: "fail-fast-fetch-error" };

      return "stop";
    }

    return "continue-queue";
  }

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return "stop";
  }

  const issueContext = issueResult.context;
  const isOpen = issueContext.issue.state.toUpperCase() === "OPEN";

  const driftEvaluation = evaluateFlowFilter(
    issueContext.issue,
    ctx.preflight.config.flow
  );

  if (!isOpen || !driftEvaluation.eligible) {
    const reasons = formatFlowFilterDriftReasons(
      issueContext.issue.state,
      driftEvaluation
    );

    ctx.host.tty.stdout(
      formatFlowDriftSkipLine(
        issueContext.issue.number,
        issueContext.issue.title,
        reasons
      )
    );
    state.skippedCount += 1;
    state.entries.push({
      kind: "skipped",
      issueNumber: issueContext.issue.number,
      issueTitle: issueContext.issue.title,
      reasons,
    });

    return "continue-queue";
  }

  const progressMode = buildFlowProgressMode(
    state.executedCount,
    state.currentQueue.length + 1,
    ctx.inputs.limit
  );

  const runOutcome = await ctx.session.runIssue({
    issueContext,
    progressMode,
  });

  return recordRunOutcome(
    state,
    ctx,
    issueContext.issue.number,
    issueContext.issue.title,
    runOutcome
  );
};

const refreshQueueBetweenRuns = async (
  state: FlowLoopState,
  ctx: FlowLoopContext
): Promise<boolean> => {
  const refreshResult = await withTtySpinner(
    ctx.host.tty.stdoutIsTTY,
    ctx.host.tty.spinnerFactory,
    "Refreshing open issues...",
    async () =>
      await ctx.host.github.fetchOpenIssues({
        repo: ctx.preflight.originRepo,
        auth: ctx.auth,
        env: ctx.host.env,
        signal: ctx.signals.signal,
      })
  );

  if (!refreshResult.ok) {
    if (refreshResult.reason === "interrupted" || ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);

      return false;
    }

    ctx.host.tty.stderr(refreshResult.message);
    state.abortedByError = true;
    state.stopReason = { kind: "refresh-failed" };

    return false;
  }

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return false;
  }

  const refreshedQueue = buildFlowQueue(
    refreshResult.issues,
    ctx.preflight.config.flow,
    state.attemptedIssues
  );

  const diff = diffFlowQueues(state.currentQueue, refreshedQueue.eligible);

  const diffNotice = formatFlowRefreshDiffNotice(
    diff,
    refreshedQueue.eligible.length
  );

  if (diffNotice !== null) {
    ctx.host.tty.stdout(diffNotice);
  }

  state.currentQueue = [...refreshedQueue.eligible];

  return true;
};

const runFlowLoop = async (
  initialQueue: FlowQueueSnapshot,
  ctx: FlowLoopContext
): Promise<FlowLoopState> => {
  const state: FlowLoopState = {
    currentQueue: [...initialQueue.eligible],
    attemptedIssues: new Set<number>(),
    executedCount: 0,
    succeededCount: 0,
    failedCount: 0,
    interruptedCount: 0,
    skippedCount: 0,
    fetchFailedCount: 0,
    entries: [],
    stopReason: null,
    abortedByError: false,
    interrupted: false,
  };

  while (state.currentQueue.length > 0) {
    if (ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);
      break;
    }

    if (ctx.inputs.limit !== null && state.executedCount >= ctx.inputs.limit) {
      state.stopReason = { kind: "limit-reached", limit: ctx.inputs.limit };
      break;
    }

    const candidate = state.currentQueue.shift();

    if (candidate === undefined) {
      break;
    }

    if (state.attemptedIssues.has(candidate.number)) {
      continue;
    }

    state.attemptedIssues.add(candidate.number);

    // oxlint-disable-next-line no-await-in-loop -- Flow executes Pipeline Runs strictly sequentially one issue at a time.
    const outcome = await processFlowCandidate(candidate, state, ctx);

    if (outcome === "stop") {
      break;
    }

    if (outcome === "continue-queue") {
      continue;
    }

    if (ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);
      break;
    }

    if (ctx.inputs.limit !== null && state.executedCount >= ctx.inputs.limit) {
      state.stopReason = { kind: "limit-reached", limit: ctx.inputs.limit };
      break;
    }

    // oxlint-disable-next-line no-await-in-loop -- Between-Run queue refresh must wait for the previous Run to finish.
    const refreshed = await refreshQueueBetweenRuns(state, ctx);

    if (!refreshed) {
      break;
    }
  }

  return state;
};

const resolveFinalStatus = (state: FlowLoopState): FlowFinalStatus => {
  if (state.interrupted) {
    return "interrupted";
  }

  if (
    state.abortedByError ||
    state.failedCount > 0 ||
    state.fetchFailedCount > 0
  ) {
    return "failed";
  }

  return "succeeded";
};

const executeAuthenticatedFlow = async (params: {
  preflight: ProjectPreflightSuccess;
  workspaceMode: WorkspaceConfig["mode"];
  inputs: ValidatedFlowInputs;
  auth: ResolvedGitHubAuth;
  initialQueue: FlowQueueSnapshot;
  repoDisplayName: string;
  host: RunHost;
  signals: RunSignalScope;
}): Promise<FlowCommandResult> => {
  const {
    preflight,
    workspaceMode,
    inputs,
    auth,
    initialQueue,
    repoDisplayName,
    host,
    signals,
  } = params;

  const flowId = host.clock.generateFlowId();
  const flowStartedAtMs = host.clock.now().getTime();

  writeLines(
    host.tty.stdout,
    formatFlowStartHeader({
      flowId,
      repo: repoDisplayName,
      pipelineName: preflight.selectedPipelineName,
      conversation: preflight.selectedPipeline.conversation,
      limit: inputs.limit,
      continueOnError: inputs.continueOnError,
      eligibleCount: initialQueue.eligible.length,
    })
  );

  using session = await createRunExecutionSession({
    host,
    signals,
    originRepo: preflight.originRepo,
    projectRoot: preflight.location.projectRoot,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    promptSnapshot: preflight.promptSnapshot,
    auth,
    workspaceMode,
    trigger: "flow",
    flowId,
    agentQuestionPolicy: { mode: "unattended", context: "flow" },
  });

  const loopState = await runFlowLoop(initialQueue, {
    preflight,
    inputs,
    auth,
    host,
    signals,
    session,
    repoDisplayName,
  });

  const finalStatus = resolveFinalStatus(loopState);

  const totalDurationMs = Math.max(
    0,
    host.clock.now().getTime() - flowStartedAtMs
  );

  writeLines(
    host.tty.stdout,
    formatFlowFinalSummary({
      flowId,
      status: finalStatus,
      stopReason: loopState.stopReason,
      executedCount: loopState.executedCount,
      succeededCount: loopState.succeededCount,
      failedCount: loopState.failedCount,
      interruptedCount: loopState.interruptedCount,
      skippedCount: loopState.skippedCount,
      fetchFailedCount: loopState.fetchFailedCount,
      remainingCount: loopState.currentQueue.length,
      totalDurationMs,
      persistedRunCount: session.persistedRunCount,
      isRunStoreDegraded: session.isRunStoreDegraded(),
      entries: loopState.entries,
    })
  );

  if (loopState.interrupted || signals.isAborted) {
    return { exitCode: signals.interruptedExitCode() };
  }

  return {
    exitCode: finalStatus === "failed" ? EXIT_FAILURE : EXIT_OK,
  };
};

export const executeFlow = async (
  positional: readonly string[],
  flags: FlowFlagInput = {},
  host: RunHost = createRunHost()
): Promise<FlowCommandResult> => {
  // 1. Validate positional args and --limit
  const inputs = validateFlowInputs(positional, flags, host.tty.stderr);

  if (inputs === null) {
    return { exitCode: EXIT_FAILURE };
  }

  // 2. Local project preflight (git-agnostic)
  const preflight = await runProjectPreflight({
    host,
    pipeline: flags.pipeline,
    commandLabel: "hopper flow",
  });

  if (!preflight.ok) {
    return { exitCode: EXIT_FAILURE };
  }

  const resolvedWorkspace = resolveWorkspaceExecutionMode(
    preflight.config.workspace,
    inputs
  );

  if (!resolvedWorkspace.ok) {
    host.tty.stderr(resolvedWorkspace.error);

    return { exitCode: EXIT_FAILURE };
  }

  const repoDisplayName = `${preflight.originRepo.owner}/${preflight.originRepo.repo}`;

  // 3. Install two-stage signal scope before remote calls
  using signals = createRunSignalScope(host.signals);

  if (signals.isAborted) {
    return { exitCode: signals.interruptedExitCode() };
  }

  // 4. resolveGitHubAuth + fetchOpenRepositoryIssues
  const discovery = await discoverInitialFlowQueue({
    preflight,
    repoDisplayName,
    host,
    signals,
  });

  if (!discovery.ok) {
    return { exitCode: discovery.exitCode };
  }

  // 5. Empty queue (0 eligible)
  if (discovery.queue.eligible.length === 0) {
    writeLines(
      host.tty.stdout,
      formatFlowEmptyQueueMessage({
        repo: repoDisplayName,
        queue: discovery.queue,
      })
    );

    return { exitCode: EXIT_OK };
  }

  // 6. --dry-run (ignores -y, skips agy/secrets/flowId/Run Store)
  if (inputs.dryRun) {
    writeLines(
      host.tty.stdout,
      formatFlowDryRunReport({
        repo: repoDisplayName,
        pipelineName: preflight.selectedPipelineName,
        conversation: preflight.selectedPipeline.conversation,
        limit: inputs.limit,
        continueOnError: inputs.continueOnError,
        queue: discovery.queue,
      })
    );

    return { exitCode: EXIT_OK };
  }

  // 7. Interactive confirmation gate (before agy preflight)
  const previewLines = inputs.yes
    ? []
    : formatFlowConfirmationPreview({
        repo: repoDisplayName,
        pipelineName: preflight.selectedPipelineName,
        conversation: preflight.selectedPipeline.conversation,
        limit: inputs.limit,
        continueOnError: inputs.continueOnError,
        eligible: discovery.queue.eligible,
      });

  const gate = await runInteractiveConfirmationGate({
    tty: host.tty,
    signals,
    yes: inputs.yes,
    previewLines,
    promptMessage: "Start Flow?",
    nonInteractiveMessage:
      "Cannot prompt for Flow confirmation in non-interactive mode. Re-run with --yes (-y) to proceed.",
    declinedMessage: "Flow cancelled.",
  });

  if (gate.status === "exit") {
    return { exitCode: gate.exitCode };
  }

  // 8. runAgyReadinessCheck
  const agyCheck = await runAgyReadinessCheck({
    host,
    signals,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    location: preflight.location,
  });

  if (!agyCheck.ok) {
    return { exitCode: agyCheck.exitCode };
  }

  // 9-11. Allocate flowId, open session, run sequential loop, print summary
  return await executeAuthenticatedFlow({
    preflight,
    workspaceMode: resolvedWorkspace.mode,
    inputs,
    auth: discovery.auth,
    initialQueue: discovery.queue,
    repoDisplayName,
    host,
    signals,
  });
};
