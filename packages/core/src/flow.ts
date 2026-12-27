import type { PromptSpinnerFactory } from "@bunli/core";

import type { AgyAcpProcessSpawner } from "./agy-acp.ts";
import type { AgyPromptProcessRunner } from "./agy-runner.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
import { evaluateFlowFilter } from "./flow-filter.ts";
import type { OpenRepositoryIssue } from "./flow-filter.ts";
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
import { buildFlowQueue, diffFlowQueues } from "./flow-queue.ts";
import type { FlowQueueSnapshot } from "./flow-queue.ts";
import { resolveGitHubAuth } from "./github-auth.ts";
import type {
  ResolvedGitHubAuth,
  ResolveGitHubAuthOptions,
} from "./github-auth.ts";
import { fetchGitHubIssueContext } from "./github-issue-preamble.ts";
import type {
  FetchGitHubIssueContextOptions,
  FetchGitHubIssueContextResult,
} from "./github-issue-preamble.ts";
import {
  fetchOpenRepositoryIssues,
  isSystemicGitHubFetchFailure,
} from "./github-issues.ts";
import type {
  FetchOpenRepositoryIssuesOptions,
  FetchOpenRepositoryIssuesResult,
  GhGraphqlProcessRunner,
} from "./github-issues.ts";
import type { GitHubFetch, GitHubOriginRepo } from "./github-validation.ts";
import type {
  PromptFilesystemAdapter,
  RunAgyPreflightOptions,
} from "./hopper-config-preflight.ts";
import { formatFlowFilterDriftReasons } from "./issue-progress.ts";
import type {
  IssueProgressMode,
  IssueSpinnerFactory,
} from "./issue-progress.ts";
import type { PauseableTimerClock } from "./pauseable-timer.ts";
import type { AgyAcpTurnRunner } from "./pipeline-runner.ts";
import {
  createRunExecutionSession,
  isPromptCancelledError,
  normalizeSpinnerFactory,
  resolveInterruptedExitCode,
  runAgyReadinessCheck,
  runProjectPreflight,
  withTtySpinner,
} from "./run-orchestration.ts";
import type {
  ExecuteIssueRunResult,
  ProjectPreflightSuccess,
  RunExecutionSession,
} from "./run-orchestration.ts";
import { generateFlowId } from "./run-store.ts";
import type { CreateRunStoreOptions, RunStore } from "./run-store.ts";
import {
  createTwoStageSignalController,
  defaultStderr,
  defaultStdout,
  EXIT_FAILURE,
  EXIT_OK,
} from "./runtime.ts";
import type {
  SignalEventTarget,
  TerminationSignal,
  TwoStageSignalController,
} from "./runtime.ts";

const POSITIVE_INT_STRING_PATTERN = /^[1-9]\d*$/u;

export interface FlowFlagInput {
  pipeline?: string;
  dryRun?: boolean;
  limit?: string;
  yes?: boolean;
  continueOnError?: boolean;
}

export interface FlowPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
}

export interface FlowRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  credentialsFilePath?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  prompt?: FlowPrompt;
  spinner?: IssueSpinnerFactory | PromptSpinnerFactory;
  now?: () => Date;
  signal?: AbortSignal;
  signalTarget?: SignalEventTarget;
  cancelGracePeriodMs?: number;
  fs?: PromptFilesystemAdapter;
  agy?: RunAgyPreflightOptions;
  detectOriginRepo?: (cwd: string) => Promise<GitHubOriginRepo | null>;
  resolveAuth?: (
    options?: ResolveGitHubAuthOptions
  ) => Promise<ResolvedGitHubAuth>;
  fetchOpenIssues?: (
    options: FetchOpenRepositoryIssuesOptions
  ) => Promise<FetchOpenRepositoryIssuesResult>;
  fetchIssueContext?: (
    options: FetchGitHubIssueContextOptions
  ) => Promise<FetchGitHubIssueContextResult>;
  generateFlowId?: () => string;
  runStore?: RunStore;
  openRunStore?: (options: CreateRunStoreOptions) => RunStore;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  runAgyProcess?: AgyPromptProcessRunner;
  runAgyAcpTurn?: AgyAcpTurnRunner;
  spawnAcpProcess?: AgyAcpProcessSpawner;
  clock?: PauseableTimerClock;
  runCommandProcess?: ShellCommandProcessRunner;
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
}

type ConfirmationGateOutcome =
  | { status: "proceed" }
  | { status: "exit"; exitCode: number };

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
  env: NodeJS.ProcessEnv;
  options: FlowRunOptions;
  session: RunExecutionSession;
  repoDisplayName: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutIsTTY: boolean;
  spinnerFactory?: IssueSpinnerFactory;
  combinedSignal: AbortSignal;
  signalController: TwoStageSignalController;
}

type CandidateStepOutcome = "continue-queue" | "refresh" | "stop";

const defaultNow = (): Date => new Date();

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

  return {
    limit: limitResult.limit,
    dryRun: flags.dryRun === true,
    yes: flags.yes === true,
    continueOnError: flags.continueOnError === true,
  };
};

const discoverInitialFlowQueue = async (params: {
  preflight: ProjectPreflightSuccess;
  repoDisplayName: string;
  options: FlowRunOptions;
  env: NodeJS.ProcessEnv;
  stderr: (line: string) => void;
  stdoutIsTTY: boolean;
  spinnerFactory?: IssueSpinnerFactory;
  combinedSignal: AbortSignal;
  signalController: TwoStageSignalController;
}): Promise<InitialDiscoveryResult> => {
  const resolveAuthFn = params.options.resolveAuth ?? resolveGitHubAuth;

  const auth = await resolveAuthFn({
    env: params.env,
    cwd: params.preflight.location.projectRoot,
    homeDir: params.options.homeDir,
    credentialsFilePath: params.options.credentialsFilePath,
    onWarning: params.stderr,
  });

  const fetchOpenIssuesFn =
    params.options.fetchOpenIssues ?? fetchOpenRepositoryIssues;

  const openIssuesResult = await withTtySpinner(
    params.stdoutIsTTY,
    params.spinnerFactory,
    `Fetching open issues from ${params.repoDisplayName}...`,
    async () =>
      await fetchOpenIssuesFn({
        repo: params.preflight.originRepo,
        auth,
        env: params.env,
        fetch: params.options.fetch,
        runGhProcess: params.options.runGhProcess,
        signal: params.combinedSignal,
      })
  );

  if (!openIssuesResult.ok) {
    if (
      openIssuesResult.reason === "interrupted" ||
      params.combinedSignal.aborted
    ) {
      return {
        ok: false,
        exitCode: resolveInterruptedExitCode(
          params.signalController.terminationSignal
        ),
      };
    }

    params.stderr(openIssuesResult.message);

    return { ok: false, exitCode: EXIT_FAILURE };
  }

  if (params.combinedSignal.aborted) {
    return {
      ok: false,
      exitCode: resolveInterruptedExitCode(
        params.signalController.terminationSignal
      ),
    };
  }

  return {
    ok: true,
    auth,
    queue: buildFlowQueue(
      openIssuesResult.issues,
      params.preflight.config.flow
    ),
  };
};

const runConfirmationGate = async (params: {
  repo: string;
  preflight: ProjectPreflightSuccess;
  inputs: ValidatedFlowInputs;
  eligible: readonly OpenRepositoryIssue[];
  stdinIsTTY: boolean;
  prompt?: FlowPrompt;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal: AbortSignal;
  getTerminationSignal: () => TerminationSignal | null;
}): Promise<ConfirmationGateOutcome> => {
  if (params.inputs.yes) {
    return { status: "proceed" };
  }

  const previewLines = formatFlowConfirmationPreview({
    repo: params.repo,
    pipelineName: params.preflight.selectedPipelineName,
    conversation: params.preflight.selectedPipeline.conversation,
    limit: params.inputs.limit,
    continueOnError: params.inputs.continueOnError,
    eligible: params.eligible,
  });

  writeLines(params.stderr, previewLines);

  if (!params.stdinIsTTY || params.prompt === undefined) {
    params.stderr(
      "Cannot prompt for Flow confirmation in non-interactive mode. Re-run with --yes (-y) to proceed."
    );

    return { status: "exit", exitCode: EXIT_FAILURE };
  }

  try {
    const confirmed = await params.prompt.confirm("Start Flow?", {
      default: false,
    });

    if (params.signal.aborted) {
      return {
        status: "exit",
        exitCode: resolveInterruptedExitCode(params.getTerminationSignal()),
      };
    }

    if (!confirmed) {
      params.stdout("Flow cancelled.");

      return { status: "exit", exitCode: EXIT_OK };
    }

    return { status: "proceed" };
  } catch (error) {
    if (
      (error instanceof Error && isPromptCancelledError(error)) ||
      params.signal.aborted
    ) {
      return {
        status: "exit",
        exitCode: resolveInterruptedExitCode(params.getTerminationSignal()),
      };
    }

    throw error;
  }
};

const buildFlowProgressMode = (
  executedCount: number,
  remainingEligibleInQueue: number,
  limit: number | null
): IssueProgressMode => {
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
  signalController: TwoStageSignalController
): void => {
  state.interrupted = true;
  state.stopReason = {
    kind: "interrupted",
    signal: signalController.terminationSignal,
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
    markInterrupted(state, ctx.signalController);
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

  if (ctx.combinedSignal.aborted) {
    markInterrupted(state, ctx.signalController);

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
  const fetchIssueFn = ctx.options.fetchIssueContext ?? fetchGitHubIssueContext;

  const issueResult = await withTtySpinner(
    ctx.stdoutIsTTY,
    ctx.spinnerFactory,
    `Fetching issue #${candidate.number} from ${ctx.repoDisplayName}...`,
    async () =>
      await fetchIssueFn({
        repo: ctx.preflight.originRepo,
        issueNumber: candidate.number,
        auth: ctx.auth,
        env: ctx.env,
        fetch: ctx.options.fetch,
        runGhProcess: ctx.options.runGhProcess,
        signal: ctx.combinedSignal,
      })
  );

  if (!issueResult.ok) {
    if (issueResult.reason === "interrupted" || ctx.combinedSignal.aborted) {
      markInterrupted(state, ctx.signalController);

      return "stop";
    }

    ctx.stderr(issueResult.message);
    ctx.stdout(formatFlowFetchFailureLine(candidate.number, candidate.title));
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

  if (ctx.combinedSignal.aborted) {
    markInterrupted(state, ctx.signalController);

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

    ctx.stdout(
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
  const fetchOpenIssuesFn =
    ctx.options.fetchOpenIssues ?? fetchOpenRepositoryIssues;

  const refreshResult = await withTtySpinner(
    ctx.stdoutIsTTY,
    ctx.spinnerFactory,
    "Refreshing open issues...",
    async () =>
      await fetchOpenIssuesFn({
        repo: ctx.preflight.originRepo,
        auth: ctx.auth,
        env: ctx.env,
        fetch: ctx.options.fetch,
        runGhProcess: ctx.options.runGhProcess,
        signal: ctx.combinedSignal,
      })
  );

  if (!refreshResult.ok) {
    if (refreshResult.reason === "interrupted" || ctx.combinedSignal.aborted) {
      markInterrupted(state, ctx.signalController);

      return false;
    }

    ctx.stderr(refreshResult.message);
    state.abortedByError = true;
    state.stopReason = { kind: "refresh-failed" };

    return false;
  }

  if (ctx.combinedSignal.aborted) {
    markInterrupted(state, ctx.signalController);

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
    ctx.stdout(diffNotice);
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
    if (ctx.combinedSignal.aborted) {
      markInterrupted(state, ctx.signalController);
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

    if (ctx.combinedSignal.aborted) {
      markInterrupted(state, ctx.signalController);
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
  inputs: ValidatedFlowInputs;
  auth: ResolvedGitHubAuth;
  initialQueue: FlowQueueSnapshot;
  repoDisplayName: string;
  options: FlowRunOptions;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutIsTTY: boolean;
  spinnerFactory?: IssueSpinnerFactory;
  combinedSignal: AbortSignal;
  signalController: TwoStageSignalController;
}): Promise<FlowCommandResult> => {
  const {
    preflight,
    inputs,
    auth,
    initialQueue,
    repoDisplayName,
    options,
    env,
    now,
    stdout,
    stderr,
  } = params;

  const flowId = (options.generateFlowId ?? generateFlowId)();
  const flowStartedAtMs = now().getTime();

  writeLines(
    stdout,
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
    originRepo: preflight.originRepo,
    projectRoot: preflight.location.projectRoot,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    promptSnapshot: preflight.promptSnapshot,
    auth,
    trigger: "flow",
    flowId,
    env,
    homeDir: options.homeDir,
    credentialsFilePath: options.credentialsFilePath,
    stdout,
    stderr,
    stdoutIsTTY: params.stdoutIsTTY,
    spinnerFactory: params.spinnerFactory,
    now,
    signal: params.combinedSignal,
    forceKillSignal: params.signalController.forceKillSignal,
    cancelGracePeriodMs: options.cancelGracePeriodMs,
    runStore: options.runStore,
    openRunStore: options.openRunStore,
    fetch: options.fetch,
    runGhProcess: options.runGhProcess,
    runAgyProcess: options.runAgyProcess,
    runAgyAcpTurn: options.runAgyAcpTurn,
    spawnAcpProcess: options.spawnAcpProcess,
    clock: options.clock,
    agentQuestionPolicy: { mode: "unattended", context: "flow" },
    runCommandProcess: options.runCommandProcess,
  });

  const loopState = await runFlowLoop(initialQueue, {
    preflight,
    inputs,
    auth,
    env,
    options,
    session,
    repoDisplayName,
    stdout,
    stderr,
    stdoutIsTTY: params.stdoutIsTTY,
    spinnerFactory: params.spinnerFactory,
    combinedSignal: params.combinedSignal,
    signalController: params.signalController,
  });

  const finalStatus = resolveFinalStatus(loopState);
  const totalDurationMs = Math.max(0, now().getTime() - flowStartedAtMs);

  writeLines(
    stdout,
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

  if (loopState.interrupted || params.combinedSignal.aborted) {
    return {
      exitCode: resolveInterruptedExitCode(
        params.signalController.terminationSignal
      ),
    };
  }

  return {
    exitCode: finalStatus === "failed" ? EXIT_FAILURE : EXIT_OK,
  };
};

export const executeFlow = async (
  positional: readonly string[],
  flags: FlowFlagInput = {},
  options: FlowRunOptions = {}
): Promise<FlowCommandResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? defaultNow;
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY;
  const spinnerFactory = normalizeSpinnerFactory(options.spinner);

  // 1. Validate positional args and --limit
  const inputs = validateFlowInputs(positional, flags, stderr);

  if (inputs === null) {
    return { exitCode: EXIT_FAILURE };
  }

  // 2. Local project preflight (git-agnostic)
  const preflight = await runProjectPreflight({
    cwd,
    pipeline: flags.pipeline,
    commandLabel: "hopper flow",
    fs: options.fs,
    detectOriginRepo: options.detectOriginRepo,
    stderr,
  });

  if (!preflight.ok) {
    return { exitCode: EXIT_FAILURE };
  }

  const repoDisplayName = `${preflight.originRepo.owner}/${preflight.originRepo.repo}`;

  // 3. Install two-stage signal controller before remote calls
  const signalController = createTwoStageSignalController({
    target: options.signalTarget,
  });

  const combinedSignal =
    options.signal === undefined
      ? signalController.signal
      : AbortSignal.any([signalController.signal, options.signal]);

  try {
    if (combinedSignal.aborted) {
      return {
        exitCode: resolveInterruptedExitCode(
          signalController.terminationSignal
        ),
      };
    }

    // 4. resolveGitHubAuth + fetchOpenRepositoryIssues
    const discovery = await discoverInitialFlowQueue({
      preflight,
      repoDisplayName,
      options,
      env,
      stderr,
      stdoutIsTTY,
      spinnerFactory,
      combinedSignal,
      signalController,
    });

    if (!discovery.ok) {
      return { exitCode: discovery.exitCode };
    }

    // 5. Empty queue (0 eligible)
    if (discovery.queue.eligible.length === 0) {
      writeLines(
        stdout,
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
        stdout,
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
    const gate = await runConfirmationGate({
      repo: repoDisplayName,
      preflight,
      inputs,
      eligible: discovery.queue.eligible,
      stdinIsTTY,
      prompt: options.prompt,
      stdout,
      stderr,
      signal: combinedSignal,
      getTerminationSignal: () => signalController.terminationSignal,
    });

    if (gate.status === "exit") {
      return { exitCode: gate.exitCode };
    }

    // 8. runAgyReadinessCheck
    const agyCheck = await runAgyReadinessCheck({
      config: preflight.config,
      selectedPipelineName: preflight.selectedPipelineName,
      selectedPipeline: preflight.selectedPipeline,
      location: preflight.location,
      agy: options.agy,
      env,
      homeDir: options.homeDir,
      stdoutIsTTY,
      spinnerFactory,
      stderr,
      signal: combinedSignal,
      getTerminationSignal: () => signalController.terminationSignal,
    });

    if (!agyCheck.ok) {
      return { exitCode: agyCheck.exitCode };
    }

    // 9-11. Allocate flowId, open session, run sequential loop, print summary
    return await executeAuthenticatedFlow({
      preflight,
      inputs,
      auth: discovery.auth,
      initialQueue: discovery.queue,
      repoDisplayName,
      options,
      env,
      now,
      stdout,
      stderr,
      stdoutIsTTY,
      spinnerFactory,
      combinedSignal,
      signalController,
    });
  } finally {
    signalController.dispose();
  }
};
