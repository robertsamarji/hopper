import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { GitHubOriginRepo } from "./github-validation.ts";
import {
  pipelineUsesAgy,
  runAgyPreflight,
  runLocalStartupPreflight,
} from "./hopper-config-preflight.ts";
import type {
  HopperConfig,
  Pipeline,
  WorkspaceConfig,
} from "./hopper-config-schema.ts";
import { formatHopperConfigValidationReport } from "./hopper-config.ts";
import type { HopperConfigLocation } from "./hopper-config.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type {
  AgentQuestionPolicy,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import { collectKnownSecrets, createSecretRedactor } from "./redaction.ts";
import type {
  RunConfirmPrompt,
  RunHost,
  RunHostSignals,
  RunHostTty,
} from "./run-host.ts";
import { createRunLifecycleSession } from "./run-lifecycle.ts";
import type {
  RunProgressMode,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import type { RunTriggerInput } from "./run-store.ts";
import {
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_TERMINATED,
} from "./runtime.ts";
import type { SignalEventTarget, TerminationSignal } from "./runtime.ts";

export type HopperRunCommandLabel = "hopper issue" | "hopper flow";

export const HOPPER_WORKSPACE_MODE_ENV = "HOPPER_WORKSPACE_MODE";

export interface WorkspaceFlagInput {
  inPlace?: boolean;
  keepWorktree?: boolean;
}

export type WorkspaceFlagValidationResult =
  | { ok: true }
  | { ok: false; error: string };

export const validateWorkspaceFlagCombination = (
  flags: WorkspaceFlagInput
): WorkspaceFlagValidationResult => {
  if (flags.inPlace === true && flags.keepWorktree === true) {
    return {
      ok: false,
      error: "Cannot combine --in-place and --keep-worktree.",
    };
  }

  return { ok: true };
};

export type ResolvedWorkspaceExecutionResult =
  | { ok: true; mode: WorkspaceConfig["mode"] }
  | { ok: false; error: string };

export const resolveWorkspaceExecutionMode = (
  workspace: WorkspaceConfig,
  flags: WorkspaceFlagInput
): ResolvedWorkspaceExecutionResult => {
  const combinationCheck = validateWorkspaceFlagCombination(flags);

  if (!combinationCheck.ok) {
    return combinationCheck;
  }

  const resolvedMode: WorkspaceConfig["mode"] =
    flags.inPlace === true ? "in-place" : workspace.mode;

  if (flags.keepWorktree === true && resolvedMode === "in-place") {
    return {
      ok: false,
      error:
        'Cannot use --keep-worktree when the resolved workspace mode is "in-place".',
    };
  }

  return { ok: true, mode: resolvedMode };
};

export interface RunProjectPreflightOptions {
  host: RunHost;
  pipeline?: string;
  commandLabel: HopperRunCommandLabel;
}

export interface ProjectPreflightSuccess {
  ok: true;
  config: HopperConfig;
  location: HopperConfigLocation;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  promptSnapshot: ReadonlyMap<string, string>;
  originRepo: GitHubOriginRepo;
}

export type ProjectPreflightResult = ProjectPreflightSuccess | { ok: false };

export interface RunAgyReadinessCheckOptions {
  host: RunHost;
  signals: RunSignalScope;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  location: HopperConfigLocation;
}

export type AgyReadinessCheckResult =
  | { ok: true }
  | { ok: false; exitCode: number };

interface CreateRunExecutionSessionBaseOptions {
  host: RunHost;
  signals: RunSignalScope;
  originRepo: GitHubOriginRepo;
  projectRoot: string;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  promptSnapshot: ReadonlyMap<string, string>;
  auth: ResolvedGitHubAuth;
  workspaceMode: WorkspaceConfig["mode"];
  agentQuestionPolicy?: AgentQuestionPolicy;
}

export type CreateRunExecutionSessionOptions =
  CreateRunExecutionSessionBaseOptions & RunTriggerInput;

export interface ExecuteIssueRunInput {
  issueContext: GitHubIssueContext;
  progressMode?: RunProgressMode;
}

export interface ExecuteIssueRunResult {
  pipelineResult: RunPipelineResult;
  durationMs: number;
  runId: string | null;
  isDegraded: boolean;
}

export interface RunExecutionSession {
  readonly runIssue: (
    input: ExecuteIssueRunInput
  ) => Promise<ExecuteIssueRunResult>;
  readonly isRunStoreDegraded: () => boolean;
  readonly persistedRunCount: number;
  readonly close: () => void;
  readonly [Symbol.dispose]: () => void;
}

export interface RunSignalScopeOptions extends RunHostSignals {
  rawCtrlCEchoWindowMs?: number;
}

export interface RunSignalScope extends Disposable {
  readonly signal: AbortSignal;
  readonly forceKillSignal: AbortSignal;
  readonly terminationSignal: TerminationSignal | null;
  readonly isAborted: boolean;
  readonly triggerSigint: () => void;
  readonly interruptedExitCode: () => number;
  readonly dispose: () => void;
  readonly [Symbol.dispose]: () => void;
}

export interface RunInteractiveConfirmationGateOptions {
  tty: Pick<RunHostTty, "stdinIsTTY" | "stdout" | "stderr"> & {
    prompt?: RunConfirmPrompt;
  };
  signals: RunSignalScope;
  yes: boolean;
  previewLines: readonly string[];
  promptMessage: string;
  nonInteractiveMessage: string;
  yesWarningLine?: string;
  declinedMessage?: string;
}

export type RunInteractiveConfirmationGateOutcome =
  | { status: "proceed" }
  | { status: "exit"; exitCode: number };

export interface CreateRunExitCodeHandoffOptions {
  exit?: (code: number) => void;
  setExitCode?: (code: number) => void;
}

export interface RunExitCodeHandoff {
  readonly record: (exitCode: number) => void;
  readonly consume: () => number | null;
  readonly reset: () => void;
  readonly applyCommandExitCode: (exitCode: number) => void;
}

const DEFAULT_RAW_CTRL_C_ECHO_WINDOW_MS = 100;
const FORCE_KILL_SIGINT_THRESHOLD = 2;

export const resolveInterruptedExitCode = (
  terminationSignal: TerminationSignal | null
): number =>
  terminationSignal === "SIGTERM" ? EXIT_TERMINATED : EXIT_CANCELLED;

export const isPromptCancelledError = (error: Error): boolean =>
  error.name === "PromptCancelledError";

export const createRunSignalScope = (
  options: RunSignalScopeOptions = {}
): RunSignalScope => {
  const target: SignalEventTarget = options.target ?? process;
  const controller = new AbortController();
  const forceKillController = new AbortController();

  const rawCtrlCEchoWindowMs =
    options.rawCtrlCEchoWindowMs ??
    (options.target === undefined ? DEFAULT_RAW_CTRL_C_ECHO_WINDOW_MS : 0);

  const combinedSignal =
    options.externalSignal === undefined
      ? controller.signal
      : AbortSignal.any([options.externalSignal, controller.signal]);

  let terminationSignal: TerminationSignal | null = null;
  let sigintCount = 0;
  let rawCtrlCEchoDeadlineMs: number | null = null;
  let disposed = false;

  const triggerFirstOrForceSigint = (): void => {
    sigintCount += 1;
    terminationSignal ??= "SIGINT";

    if (!controller.signal.aborted) {
      controller.abort("SIGINT");
    }

    if (
      sigintCount >= FORCE_KILL_SIGINT_THRESHOLD &&
      !forceKillController.signal.aborted
    ) {
      forceKillController.abort("SIGINT");
    }
  };

  const onSigint = (): void => {
    if (
      rawCtrlCEchoDeadlineMs !== null &&
      Date.now() <= rawCtrlCEchoDeadlineMs
    ) {
      rawCtrlCEchoDeadlineMs = null;

      return;
    }

    triggerFirstOrForceSigint();
  };

  const triggerSigint = (): void => {
    rawCtrlCEchoDeadlineMs =
      rawCtrlCEchoWindowMs > 0 ? Date.now() + rawCtrlCEchoWindowMs : null;
    triggerFirstOrForceSigint();
  };

  const onSigterm = (): void => {
    terminationSignal ??= "SIGTERM";

    if (!controller.signal.aborted) {
      controller.abort("SIGTERM");
    }
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }

    disposed = true;
    target.off("SIGINT", onSigint);
    target.off("SIGTERM", onSigterm);
  };

  target.on("SIGINT", onSigint);
  target.on("SIGTERM", onSigterm);

  return {
    get signal(): AbortSignal {
      return combinedSignal;
    },
    get forceKillSignal(): AbortSignal {
      return forceKillController.signal;
    },
    get terminationSignal(): TerminationSignal | null {
      return terminationSignal;
    },
    get isAborted(): boolean {
      return combinedSignal.aborted;
    },
    triggerSigint,
    interruptedExitCode: () => resolveInterruptedExitCode(terminationSignal),
    dispose,
    [Symbol.dispose]: dispose,
  };
};

export const runInteractiveConfirmationGate = async (
  options: RunInteractiveConfirmationGateOptions
): Promise<RunInteractiveConfirmationGateOutcome> => {
  if (options.yes) {
    if (options.yesWarningLine !== undefined) {
      options.tty.stderr(options.yesWarningLine);
    }

    return { status: "proceed" };
  }

  for (const line of options.previewLines) {
    options.tty.stderr(line);
  }

  if (!options.tty.stdinIsTTY || options.tty.prompt === undefined) {
    options.tty.stderr(options.nonInteractiveMessage);

    return { status: "exit", exitCode: EXIT_FAILURE };
  }

  if (options.signals.isAborted) {
    return { status: "exit", exitCode: options.signals.interruptedExitCode() };
  }

  try {
    const prompt =
      options.tty.prompt.withSignal?.(options.signals.signal) ??
      options.tty.prompt;

    const confirmed = await prompt.confirm(options.promptMessage, {
      default: false,
    });

    if (options.signals.isAborted) {
      return {
        status: "exit",
        exitCode: options.signals.interruptedExitCode(),
      };
    }

    if (!confirmed) {
      if (options.declinedMessage !== undefined) {
        options.tty.stdout(options.declinedMessage);
      }

      return { status: "exit", exitCode: EXIT_OK };
    }

    return { status: "proceed" };
  } catch (error) {
    if (
      (error instanceof Error && isPromptCancelledError(error)) ||
      options.signals.isAborted
    ) {
      return {
        status: "exit",
        exitCode: options.signals.interruptedExitCode(),
      };
    }

    throw error;
  }
};

export const createRunExitCodeHandoff = (
  options: CreateRunExitCodeHandoffOptions = {}
): RunExitCodeHandoff => {
  const exit =
    options.exit ??
    ((code: number): void => {
      process.exit(code);
    });

  const setExitCode =
    options.setExitCode ??
    ((code: number): void => {
      process.exitCode = code;
    });

  let pendingInterruptedExitCode: number | null = null;

  const record = (exitCode: number): void => {
    if (exitCode === EXIT_CANCELLED || exitCode === EXIT_TERMINATED) {
      pendingInterruptedExitCode = exitCode;
    }
  };

  const consume = (): number | null => {
    const exitCode = pendingInterruptedExitCode;
    pendingInterruptedExitCode = null;

    return exitCode;
  };

  const reset = (): void => {
    pendingInterruptedExitCode = null;
  };

  const applyCommandExitCode = (exitCode: number): void => {
    if (exitCode === EXIT_TERMINATED) {
      record(exitCode);
      exit(EXIT_TERMINATED);

      return;
    }

    if (exitCode !== EXIT_OK) {
      record(exitCode);
      setExitCode(exitCode);
    }
  };

  return {
    record,
    consume,
    reset,
    applyCommandExitCode,
  };
};

export const withTtySpinner = async <T>(
  enabled: boolean,
  spinnerFactory: RunProgressSpinnerFactory | undefined,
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

export const runProjectPreflight = async (
  options: RunProjectPreflightOptions
): Promise<ProjectPreflightResult> => {
  const localPreflight = await runLocalStartupPreflight({
    cwd: options.host.cwd,
    pipeline: options.pipeline,
  });

  if (!localPreflight.ok) {
    options.host.tty.stderr(formatHopperConfigValidationReport(localPreflight));

    return { ok: false };
  }

  const originRepo = await options.host.github.detectOriginRepo(
    localPreflight.projectRoot
  );

  if (originRepo === null) {
    options.host.tty.stderr(
      `Could not detect a GitHub \`origin\` repository at ${localPreflight.projectRoot}. Run \`${options.commandLabel}\` inside a git repository with a GitHub \`origin\` remote.`
    );

    return { ok: false };
  }

  return {
    ok: true,
    config: localPreflight.config,
    location: localPreflight.location,
    selectedPipelineName: localPreflight.selectedPipelineName,
    selectedPipeline: localPreflight.selectedPipeline,
    promptSnapshot: localPreflight.promptSnapshot,
    originRepo,
  };
};

export const runAgyReadinessCheck = async (
  options: RunAgyReadinessCheckOptions
): Promise<AgyReadinessCheckResult> => {
  const agyResult = await withTtySpinner(
    options.host.tty.stdoutIsTTY && pipelineUsesAgy(options.selectedPipeline),
    options.host.tty.spinnerFactory,
    "Checking agy readiness...",
    async () =>
      await runAgyPreflight(
        options.selectedPipelineName,
        options.selectedPipeline,
        options.location,
        {
          agyReadiness: options.host.agy.readiness,
          env: options.host.env,
          homeDir: options.host.homeDir,
          signal: options.signals.signal,
        }
      )
  );

  if (!agyResult.ok) {
    if ("interrupted" in agyResult || options.signals.isAborted) {
      return {
        ok: false,
        exitCode: options.signals.interruptedExitCode(),
      };
    }

    options.host.tty.stderr(formatHopperConfigValidationReport(agyResult));

    return { ok: false, exitCode: EXIT_FAILURE };
  }

  if (options.signals.isAborted) {
    return {
      ok: false,
      exitCode: options.signals.interruptedExitCode(),
    };
  }

  return { ok: true };
};

export const createRunExecutionSession = async (
  options: CreateRunExecutionSessionOptions
): Promise<RunExecutionSession> => {
  const { host, signals } = options;
  const repoDisplayName = `${options.originRepo.owner}/${options.originRepo.repo}`;

  const triggerInput: RunTriggerInput =
    options.trigger === "flow"
      ? { trigger: "flow", flowId: options.flowId }
      : { trigger: "issue" };

  const secretLiterals = await collectKnownSecrets({
    auth: options.auth,
    env: host.env,
    homeDir: host.homeDir,
    credentialsFilePath: host.credentialsFilePath,
    onWarning: host.tty.stderr,
  });

  const redactor = createSecretRedactor({ literals: secretLiterals });

  const storeOptions =
    host.store.kind === "borrowed"
      ? { runStore: host.store.store }
      : { openRunStore: host.store.open };

  const lifecycleSession = createRunLifecycleSession({
    repo: repoDisplayName,
    projectRoot: options.projectRoot,
    pipelineName: options.selectedPipelineName,
    conversation: options.selectedPipeline.conversation,
    ...triggerInput,
    env: host.env,
    homeDir: host.homeDir,
    stdout: host.tty.stdout,
    stderr: host.tty.stderr,
    stdoutIsTTY: host.tty.stdoutIsTTY,
    spinnerFactory: host.tty.spinnerFactory,
    redactor,
    now: host.clock.now,
    ...storeOptions,
  });

  const executionEnv: NodeJS.ProcessEnv = {
    ...host.env,
    [HOPPER_WORKSPACE_MODE_ENV]: options.workspaceMode,
  };

  const runIssue = async (
    input: ExecuteIssueRunInput
  ): Promise<ExecuteIssueRunResult> => {
    using lifecycle = lifecycleSession.beginRun({
      issueContext: input.issueContext,
      progressMode: input.progressMode,
      signal: signals.signal,
    });

    let pipelineResult: RunPipelineResult;

    try {
      pipelineResult = await runPipeline({
        pipeline: options.selectedPipeline,
        issueNumber: input.issueContext.issue.number,
        repo: options.originRepo,
        auth: options.auth,
        projectRoot: options.projectRoot,
        promptSnapshot: options.promptSnapshot,
        issueContext: input.issueContext,
        redactor,
        signal: signals.signal,
        forceKillSignal: signals.forceKillSignal,
        env: executionEnv,
        agyTransport: host.agy.transport,
        agentQuestionPolicy: options.agentQuestionPolicy,
        runCommandProcess: host.shell.runCommandProcess,
        onNonAskQuestionDeclined: (warning) => {
          host.tty.stderr(warning);
        },
        lifecycle,
      });
    } catch (error) {
      try {
        lifecycle.failUnexpected(
          error instanceof Error ? error : new Error(String(error))
        );
      } catch {
        // Swallow secondary cleanup errors so the original pipeline error is always rethrown.
      }

      throw error;
    }

    const completion = lifecycle.complete(pipelineResult);

    return {
      pipelineResult,
      durationMs: completion.durationMs,
      runId: completion.runId,
      isDegraded: completion.isDegraded,
    };
  };

  const close = (): void => {
    lifecycleSession.close();
  };

  return {
    runIssue,
    isRunStoreDegraded: lifecycleSession.isDegraded,
    get persistedRunCount(): number {
      return lifecycleSession.persistedRunCount;
    },
    close,
    [Symbol.dispose]: close,
  };
};
