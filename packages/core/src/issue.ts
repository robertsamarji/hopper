import type { PromptSpinnerFactory } from "@bunli/core";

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
import { detectGitHubOriginRepo } from "./github-validation.ts";
import type { GitHubFetch, GitHubOriginRepo } from "./github-validation.ts";
import {
  pipelineUsesAgy,
  runAgyPreflight,
  runPromptFilesystemPreflight,
  selectHopperPipeline,
} from "./hopper-config-preflight.ts";
import type {
  PromptFilesystemAdapter,
  RunAgyPreflightOptions,
} from "./hopper-config-preflight.ts";
import type { HopperConfig, Pipeline } from "./hopper-config-schema.ts";
import {
  formatHopperConfigValidationReport,
  loadHopperConfig,
} from "./hopper-config.ts";
import type { HopperConfigLocation } from "./hopper-config.ts";
import {
  createIssueProgressRenderer,
  formatFlowFilterWarningReasons,
} from "./issue-progress.ts";
import type { IssueSpinnerFactory } from "./issue-progress.ts";
import {
  parseIssueCommandArgs,
  verifyIssueTargetRepo,
} from "./issue-target.ts";
import type { ParsedIssueTarget } from "./issue-target.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type { PipelineEvent } from "./pipeline-runner.ts";
import { collectKnownSecrets, createSecretRedactor } from "./redaction.ts";
import { createRunRecorder } from "./run-recorder.ts";
import { createRunStore } from "./run-store.ts";
import type { RunStore } from "./run-store.ts";
import {
  createTwoStageSignalController,
  defaultStderr,
  defaultStdout,
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_TERMINATED,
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
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  prompt?: IssuePrompt;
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
  runCommandProcess?: ShellCommandProcessRunner;
}

export interface IssueCommandResult {
  exitCode: number;
}

interface LocalPreflightSuccess {
  ok: true;
  target: ParsedIssueTarget;
  config: HopperConfig;
  location: HopperConfigLocation;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  promptSnapshot: ReadonlyMap<string, string>;
  originRepo: GitHubOriginRepo;
}

type LocalPreflightResult = LocalPreflightSuccess | { ok: false };

type WarningGateOutcome =
  | { status: "proceed" }
  | { status: "exit"; exitCode: number };

const defaultNow = (): Date => new Date();

const resolveInterruptedExitCode = (
  terminationSignal: TerminationSignal | null
): number =>
  terminationSignal === "SIGTERM" ? EXIT_TERMINATED : EXIT_CANCELLED;

const normalizeSpinnerFactory = (
  spinner?: IssueSpinnerFactory | PromptSpinnerFactory
): IssueSpinnerFactory | undefined => {
  if (spinner === undefined) {
    return undefined;
  }

  return (text?: string) => spinner(text);
};

const withTtySpinner = async <T>(
  enabled: boolean,
  spinnerFactory: IssueSpinnerFactory | undefined,
  label: string,
  task: () => Promise<T>
): Promise<T> => {
  if (!enabled || spinnerFactory === undefined) {
    return await task();
  }

  const active = spinnerFactory(label);
  active.start(label);

  try {
    return await task();
  } finally {
    active.stop();
  }
};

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

  // 2. Local config checks (loadHopperConfig -> selectHopperPipeline -> runPromptFilesystemPreflight)
  const loaded = await loadHopperConfig({ cwd });

  if (!loaded.ok) {
    stderr(formatHopperConfigValidationReport(loaded));

    return { ok: false };
  }

  const location: HopperConfigLocation = {
    projectRoot: loaded.projectRoot,
    configPath: loaded.configPath,
  };

  const selection = selectHopperPipeline(
    loaded.config,
    location,
    flags.pipeline
  );

  if (!selection.ok) {
    stderr(formatHopperConfigValidationReport(selection));

    return { ok: false };
  }

  const fsPreflight = await runPromptFilesystemPreflight(
    loaded.config,
    location,
    { fs: options.fs }
  );

  if (!fsPreflight.ok) {
    stderr(formatHopperConfigValidationReport(fsPreflight));

    return { ok: false };
  }

  // 3. detectGitHubOriginRepo(projectRoot) + URL owner/repo verification
  const detectOrigin = options.detectOriginRepo ?? detectGitHubOriginRepo;
  const originRepo = await detectOrigin(loaded.projectRoot);

  if (originRepo === null) {
    stderr(
      `Could not detect a GitHub \`origin\` repository at ${loaded.projectRoot}. Run \`hopper issue\` inside a git repository with a GitHub \`origin\` remote.`
    );

    return { ok: false };
  }

  const repoCheck = verifyIssueTargetRepo(parsedArgs.target, originRepo);

  if (!repoCheck.ok) {
    stderr(repoCheck.error);

    return { ok: false };
  }

  return {
    ok: true,
    target: parsedArgs.target,
    config: loaded.config,
    location,
    selectedPipelineName: selection.selectedPipelineName,
    selectedPipeline: selection.selectedPipeline,
    promptSnapshot: fsPreflight.promptSnapshot,
    originRepo,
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
    const isCancelled =
      error instanceof Error && error.name === "PromptCancelledError";

    if (isCancelled || params.signal.aborted) {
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
  spinnerFactory?: IssueSpinnerFactory;
  combinedSignal: AbortSignal;
  signalController: TwoStageSignalController;
}): Promise<IssueCommandResult> => {
  const { preflight, auth, issueContext, options, env, now, stdout, stderr } =
    params;

  const secretLiterals = await collectKnownSecrets({
    auth,
    env,
    homeDir: options.homeDir,
    credentialsFilePath: options.credentialsFilePath,
    onWarning: stderr,
  });

  const redactor = createSecretRedactor({ literals: secretLiterals });

  const { runStore: providedRunStore } = options;
  let ownedStore: RunStore | null = null;
  let runStore: RunStore;

  if (providedRunStore === undefined) {
    ownedStore = createRunStore({ env, homeDir: options.homeDir, now });
    runStore = ownedStore;
  } else {
    runStore = providedRunStore;
  }

  try {
    const startedAtMs = now().getTime();
    const repoDisplayName = `${preflight.originRepo.owner}/${preflight.originRepo.repo}`;

    const recorder = createRunRecorder({
      store: runStore,
      repo: repoDisplayName,
      projectRoot: preflight.location.projectRoot,
      pipelineName: preflight.selectedPipelineName,
      conversation: preflight.selectedPipeline.conversation,
      trigger: "issue",
      issueContext,
      now,
      onWarning: stderr,
    });

    const renderer = createIssueProgressRenderer({
      stdout,
      isTTY: params.stdoutIsTTY,
      spinner: params.spinnerFactory,
      redactor,
    });

    renderer.printStartHeader({
      issueNumber: issueContext.issue.number,
      issueTitle: issueContext.issue.title,
      issueUrl: issueContext.issue.url,
      parentNumber: issueContext.parent?.number ?? null,
      parentTitle: issueContext.parent?.title ?? null,
      pipelineName: preflight.selectedPipelineName,
      conversation: preflight.selectedPipeline.conversation,
      runId: recorder.runId,
    });

    const onEvent = (event: PipelineEvent): void => {
      recorder.onEvent(event);
      renderer.onEvent(event);
    };

    const pipelineResult = await runPipeline({
      pipeline: preflight.selectedPipeline,
      issueNumber: preflight.target.issueNumber,
      repo: preflight.originRepo,
      auth,
      projectRoot: preflight.location.projectRoot,
      promptSnapshot: preflight.promptSnapshot,
      issueContext,
      redactor,
      signal: params.combinedSignal,
      forceKillSignal: params.signalController.forceKillSignal,
      cancelGracePeriodMs: options.cancelGracePeriodMs,
      env,
      fetch: options.fetch,
      runGhProcess: options.runGhProcess,
      runAgyProcess: options.runAgyProcess,
      runCommandProcess: options.runCommandProcess,
      onEvent,
      now,
    });

    recorder.complete(pipelineResult);

    const totalDurationMs = Math.max(0, now().getTime() - startedAtMs);

    renderer.printCompletionFooter(pipelineResult, {
      totalDurationMs,
      runId: recorder.runId,
      isDegraded: recorder.isDegraded(),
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
  } finally {
    ownedStore?.close();
  }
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
  const agySignal =
    options.agy?.signal === undefined
      ? params.combinedSignal
      : AbortSignal.any([options.agy.signal, params.combinedSignal]);

  const agyResult = await withTtySpinner(
    params.stdoutIsTTY && pipelineUsesAgy(preflight.selectedPipeline),
    params.spinnerFactory,
    "Checking agy readiness...",
    async () =>
      await runAgyPreflight(
        preflight.config,
        preflight.selectedPipelineName,
        preflight.location,
        {
          ...options.agy,
          env: options.agy?.env ?? env,
          homeDir: options.agy?.homeDir ?? options.homeDir,
          signal: agySignal,
        }
      )
  );

  if (!agyResult.ok) {
    if ("interrupted" in agyResult || params.combinedSignal.aborted) {
      return {
        ok: false,
        exitCode: resolveInterruptedExitCode(
          params.signalController.terminationSignal
        ),
      };
    }

    stderr(formatHopperConfigValidationReport(agyResult));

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
      spinnerFactory,
      combinedSignal,
      signalController,
    });
  } finally {
    signalController.dispose();
  }
};
