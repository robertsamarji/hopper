import type { PromptSpinnerFactory } from "@bunli/core";

import type { AgyAcpProcessSpawner } from "./agy-acp.ts";
import type { AgyPromptProcessRunner } from "./agy-runner.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
import { evaluateFlowFilter } from "./flow-filter.ts";
import { resolveGitHubAuth } from "./github-auth.ts";
import type {
  ResolvedGitHubAuth,
  ResolveGitHubAuthOptions,
} from "./github-auth.ts";
import { fetchGitHubIssueContext } from "./github-issue-preamble.ts";
import type {
  FetchGitHubIssueContextOptions,
  FetchGitHubIssueContextResult,
  GitHubIssueContext,
} from "./github-issue-preamble.ts";
import type { GhGraphqlProcessRunner } from "./github-issues.ts";
import type { GitHubFetch, GitHubOriginRepo } from "./github-validation.ts";
import type {
  PromptFilesystemAdapter,
  RunAgyPreflightOptions,
} from "./hopper-config-preflight.ts";
import { formatFlowFilterWarningReasons } from "./issue-progress.ts";
import type { IssueSpinnerFactory } from "./issue-progress.ts";
import {
  parseIssueCommandArgs,
  verifyIssueTargetRepo,
} from "./issue-target.ts";
import type { ParsedIssueTarget } from "./issue-target.ts";
import type { PauseableTimerClock } from "./pauseable-timer.ts";
import type {
  AgentQuestionPolicy,
  AgentQuestionPromptDriver,
  AgyAcpTurnRunner,
} from "./pipeline-runner.ts";
import {
  createRunExecutionSession,
  isPromptCancelledError,
  normalizeSpinnerFactory,
  resolveInterruptedExitCode,
  runAgyReadinessCheck,
  runProjectPreflight,
  withTtySpinner,
} from "./run-orchestration.ts";
import type { ProjectPreflightSuccess } from "./run-orchestration.ts";
import type { RunStore } from "./run-store.ts";
import {
  createTwoStageSignalController,
  defaultStderr,
  defaultStdout,
  EXIT_FAILURE,
  EXIT_OK,
  isCIEnv,
} from "./runtime.ts";
import type {
  SignalEventTarget,
  TerminationSignal,
  TwoStageSignalController,
} from "./runtime.ts";

export interface IssueFlagInput {
  pipeline?: string;
  yes?: boolean;
}

export interface IssuePrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
}

export interface IssueRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  credentialsFilePath?: string;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  isCI?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  prompt?: IssuePrompt;
  promptAgentQuestions?: AgentQuestionPromptDriver;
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
  fetchIssueContext?: (
    options: FetchGitHubIssueContextOptions
  ) => Promise<FetchGitHubIssueContextResult>;
  runStore?: RunStore;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  runAgyProcess?: AgyPromptProcessRunner;
  runAgyAcpTurn?: AgyAcpTurnRunner;
  spawnAcpProcess?: AgyAcpProcessSpawner;
  clock?: PauseableTimerClock;
  runCommandProcess?: ShellCommandProcessRunner;
}

export interface IssueCommandResult {
  exitCode: number;
}

interface LocalPreflightSuccess extends ProjectPreflightSuccess {
  target: ParsedIssueTarget;
}

type LocalPreflightResult = LocalPreflightSuccess | { ok: false };

type WarningGateOutcome =
  | { status: "proceed" }
  | { status: "exit"; exitCode: number };

const defaultNow = (): Date => new Date();

const runLocalAndRepoPreflight = async (
  positional: readonly string[],
  flags: IssueFlagInput,
  options: IssueRunOptions,
  cwd: string,
  stderr: (line: string) => void
): Promise<LocalPreflightResult> => {
  // 1. Parse <target>
  const parsedArgs = parseIssueCommandArgs(positional);

  if (!parsedArgs.ok) {
    stderr(parsedArgs.error);

    return { ok: false };
  }

  // 2. Local config checks + detectGitHubOriginRepo(projectRoot)
  const projectPreflight = await runProjectPreflight({
    cwd,
    pipeline: flags.pipeline,
    commandLabel: "hopper issue",
    fs: options.fs,
    detectOriginRepo: options.detectOriginRepo,
    stderr,
  });

  if (!projectPreflight.ok) {
    return { ok: false };
  }

  // 3. URL owner/repo verification
  const repoCheck = verifyIssueTargetRepo(
    parsedArgs.target,
    projectPreflight.originRepo
  );

  if (!repoCheck.ok) {
    stderr(repoCheck.error);

    return { ok: false };
  }

  return {
    ...projectPreflight,
    target: parsedArgs.target,
  };
};

const evaluateWarningGate = async (params: {
  issue: Pick<GitHubIssueContext["issue"], "number" | "title" | "state">;
  reasons: readonly string[];
  yes: boolean;
  stdinIsTTY: boolean;
  prompt?: IssuePrompt;
  stderr: (line: string) => void;
  signal: AbortSignal;
  getTerminationSignal: () => TerminationSignal | null;
}): Promise<WarningGateOutcome> => {
  if (params.reasons.length === 0) {
    return { status: "proceed" };
  }

  const isClosed = params.issue.state.toUpperCase() === "CLOSED";
  const closedTag = isClosed ? " [CLOSED]" : "";

  if (params.yes) {
    params.stderr(
      `Warning: Proceeding anyway (--yes) for Issue #${params.issue.number}${closedTag}: ${params.reasons.join(" ")}`
    );

    return { status: "proceed" };
  }

  params.stderr(
    `Issue #${params.issue.number}: ${params.issue.title}${closedTag}`
  );

  for (const reason of params.reasons) {
    params.stderr(`  - ${reason}`);
  }

  if (!params.stdinIsTTY || params.prompt === undefined) {
    params.stderr(
      "Cannot prompt in non-interactive mode. Re-run with --yes (-y) to proceed anyway."
    );

    return { status: "exit", exitCode: EXIT_FAILURE };
  }

  try {
    const confirmed = await params.prompt.confirm("Proceed anyway?", {
      default: false,
    });

    if (params.signal.aborted) {
      return {
        status: "exit",
        exitCode: resolveInterruptedExitCode(params.getTerminationSignal()),
      };
    }

    if (!confirmed) {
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

const runRecordedPipeline = async (params: {
  preflight: LocalPreflightSuccess;
  auth: ResolvedGitHubAuth;
  issueContext: GitHubIssueContext;
  options: IssueRunOptions;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutIsTTY: boolean;
  agentQuestionPolicy: AgentQuestionPolicy;
  spinnerFactory?: IssueSpinnerFactory;
  combinedSignal: AbortSignal;
  signalController: TwoStageSignalController;
}): Promise<IssueCommandResult> => {
  const { preflight, auth, issueContext, options, env, now, stdout, stderr } =
    params;

  using session = await createRunExecutionSession({
    originRepo: preflight.originRepo,
    projectRoot: preflight.location.projectRoot,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    promptSnapshot: preflight.promptSnapshot,
    auth,
    trigger: "issue",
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
    fetch: options.fetch,
    runGhProcess: options.runGhProcess,
    runAgyProcess: options.runAgyProcess,
    runAgyAcpTurn: options.runAgyAcpTurn,
    spawnAcpProcess: options.spawnAcpProcess,
    clock: options.clock,
    agentQuestionPolicy: params.agentQuestionPolicy,
    runCommandProcess: options.runCommandProcess,
  });

  const { pipelineResult } = await session.runIssue({
    issueContext,
    progressMode: { kind: "issue" },
  });

  if (pipelineResult.ok) {
    return { exitCode: EXIT_OK };
  }

  if (pipelineResult.kind === "interrupted") {
    return {
      exitCode: resolveInterruptedExitCode(
        params.signalController.terminationSignal
      ),
    };
  }

  return { exitCode: EXIT_FAILURE };
};

type RemotePreflightResult =
  | {
      ok: true;
      auth: ResolvedGitHubAuth;
      issueContext: GitHubIssueContext;
    }
  | { ok: false; exitCode: number };

const runRemotePreflightAndGate = async (params: {
  preflight: LocalPreflightSuccess;
  flags: IssueFlagInput;
  options: IssueRunOptions;
  env: NodeJS.ProcessEnv;
  stderr: (line: string) => void;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  spinnerFactory?: IssueSpinnerFactory;
  combinedSignal: AbortSignal;
  signalController: TwoStageSignalController;
}): Promise<RemotePreflightResult> => {
  const { preflight, flags, options, env, stderr } = params;

  // 4. resolveGitHubAuth + single fetchGitHubIssueContext
  const resolveAuthFn = options.resolveAuth ?? resolveGitHubAuth;

  const auth = await resolveAuthFn({
    env,
    cwd: preflight.location.projectRoot,
    homeDir: options.homeDir,
    credentialsFilePath: options.credentialsFilePath,
    onWarning: stderr,
  });

  const fetchIssueFn = options.fetchIssueContext ?? fetchGitHubIssueContext;

  const issueResult = await withTtySpinner(
    params.stdoutIsTTY,
    params.spinnerFactory,
    `Fetching issue #${preflight.target.issueNumber} from ${preflight.originRepo.owner}/${preflight.originRepo.repo}...`,
    async () =>
      await fetchIssueFn({
        repo: preflight.originRepo,
        issueNumber: preflight.target.issueNumber,
        auth,
        env,
        fetch: options.fetch,
        runGhProcess: options.runGhProcess,
        signal: params.combinedSignal,
      })
  );

  if (!issueResult.ok) {
    if (issueResult.reason === "interrupted" || params.combinedSignal.aborted) {
      return {
        ok: false,
        exitCode: resolveInterruptedExitCode(
          params.signalController.terminationSignal
        ),
      };
    }

    stderr(issueResult.message);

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

  const issueContext = issueResult.context;

  // 5. Evaluate CLOSED state and evaluateFlowFilter
  const flowEvaluation = evaluateFlowFilter(
    issueContext.issue,
    preflight.config.flow
  );

  const warningReasons = formatFlowFilterWarningReasons(
    issueContext.issue.state,
    flowEvaluation
  );

  const gateOutcome = await evaluateWarningGate({
    issue: issueContext.issue,
    reasons: warningReasons,
    yes: flags.yes === true,
    stdinIsTTY: params.stdinIsTTY,
    prompt: options.prompt,
    stderr,
    signal: params.combinedSignal,
    getTerminationSignal: () => params.signalController.terminationSignal,
  });

  if (gateOutcome.status === "exit") {
    return { ok: false, exitCode: gateOutcome.exitCode };
  }

  // 6. runAgyPreflight (skipped automatically for command-only pipelines)
  const agyCheck = await runAgyReadinessCheck({
    config: preflight.config,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    location: preflight.location,
    agy: options.agy,
    env,
    homeDir: options.homeDir,
    stdoutIsTTY: params.stdoutIsTTY,
    spinnerFactory: params.spinnerFactory,
    stderr,
    signal: params.combinedSignal,
    getTerminationSignal: () => params.signalController.terminationSignal,
  });

  if (!agyCheck.ok) {
    return { ok: false, exitCode: agyCheck.exitCode };
  }

  return { ok: true, auth, issueContext };
};

export const executeIssue = async (
  positional: readonly string[],
  flags: IssueFlagInput = {},
  options: IssueRunOptions = {}
): Promise<IssueCommandResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? defaultNow;
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY;
  const isCI = options.isCI ?? isCIEnv(env);
  const isAttended = stdinIsTTY && stdoutIsTTY && !isCI;
  const spinnerFactory = normalizeSpinnerFactory(options.spinner);

  const preflight = await runLocalAndRepoPreflight(
    positional,
    flags,
    options,
    cwd,
    stderr
  );

  if (!preflight.ok) {
    return { exitCode: EXIT_FAILURE };
  }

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

    const remote = await runRemotePreflightAndGate({
      preflight,
      flags,
      options,
      env,
      stderr,
      stdinIsTTY,
      stdoutIsTTY,
      spinnerFactory,
      combinedSignal,
      signalController,
    });

    if (!remote.ok) {
      return { exitCode: remote.exitCode };
    }

    // 7. Collect secrets -> createRunRecorder -> runPipeline
    const agentQuestionPolicy: AgentQuestionPolicy = isAttended
      ? {
          mode: "attended",
          promptQuestions: options.promptAgentQuestions,
          onRawCtrlC: () => {
            signalController.triggerSigint();
          },
        }
      : {
          mode: "unattended",
          context: isCI ? "ci" : "non-tty",
        };

    return await runRecordedPipeline({
      preflight,
      auth: remote.auth,
      issueContext: remote.issueContext,
      options,
      env,
      now,
      stdout,
      stderr,
      stdoutIsTTY,
      agentQuestionPolicy,
      spinnerFactory,
      combinedSignal,
      signalController,
    });
  } finally {
    signalController.dispose();
  }
};
