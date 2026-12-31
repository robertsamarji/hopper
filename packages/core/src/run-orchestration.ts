import { existsSync } from "node:fs";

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
  WorkspaceWorktree,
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
import { reconstructResumeInitialState } from "./run-resume.ts";
import type {
  RunTriggerInput,
  RunWithSteps,
  RunWorkspaceCreateInput,
} from "./run-store.ts";
import {
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_TERMINATED,
} from "./runtime.ts";
import type { SignalEventTarget, TerminationSignal } from "./runtime.ts";
import {
  attachWorktree,
  generateWorktreeRunSlug,
  HOPPER_BASE_BRANCH_ENV,
  HOPPER_WORKSPACE_MODE_ENV,
  provisionWorktree,
} from "./workspace.ts";
import type { ProvisionedWorktree, WorktreeRunOutcome } from "./workspace.ts";

export {
  HOPPER_BASE_BRANCH_ENV,
  HOPPER_WORKSPACE_MODE_ENV,
} from "./workspace.ts";

export type HopperRunCommandLabel = "hopper issue" | "hopper flow";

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

export type ResolvedWorkspaceExecution =
  | { mode: "in-place" }
  | {
      mode: "worktree";
      config: WorkspaceWorktree;
      keepWorktree: boolean;
    };

export type ResolvedWorkspaceExecutionResult =
  | { ok: true; workspace: ResolvedWorkspaceExecution }
  | { ok: false; error: string };

export const resolveWorkspaceExecutionMode = (
  workspace: WorkspaceConfig,
  flags: WorkspaceFlagInput
): ResolvedWorkspaceExecutionResult => {
  const combinationCheck = validateWorkspaceFlagCombination(flags);

  if (!combinationCheck.ok) {
    return combinationCheck;
  }

  if (flags.inPlace === true || workspace.mode === "in-place") {
    if (flags.keepWorktree === true) {
      return {
        ok: false,
        error:
          'Cannot use --keep-worktree when the resolved workspace mode is "in-place".',
      };
    }

    return { ok: true, workspace: { mode: "in-place" } };
  }

  return {
    ok: true,
    workspace: {
      mode: "worktree",
      config: workspace,
      keepWorktree: flags.keepWorktree === true,
    },
  };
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
  workspace: ResolvedWorkspaceExecution;
  agentQuestionPolicy?: AgentQuestionPolicy;
}

export type CreateRunExecutionSessionOptions =
  CreateRunExecutionSessionBaseOptions & RunTriggerInput;

export interface ExecuteIssueResumeWorktreeAttachment {
  worktreePath: string;
  baseBranch: string | null;
  allowFreshProvisionIfMissing: boolean;
}

export interface ExecuteIssueResumeInput {
  resumedFromRunId: string;
  resumedFromStep: string;
  isExplicitFromStep?: boolean;
  lineage: readonly RunWithSteps[];
  worktreeAttachment?: ExecuteIssueResumeWorktreeAttachment;
}

export interface ExecuteIssueRunInput {
  issueContext: GitHubIssueContext;
  progressMode?: RunProgressMode;
  resume?: ExecuteIssueResumeInput;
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

  for (const warning of agyResult.warnings ?? []) {
    options.host.tty.stderr(warning);
  }

  return { ok: true };
};

const buildWorktreeFailurePipelineResult = (
  issueContext: GitHubIssueContext,
  failure:
    | { kind: "interrupted"; message: string }
    | { kind: "failed"; message: string; excerpt?: string }
): RunPipelineResult =>
  failure.kind === "interrupted"
    ? {
        ok: false,
        kind: "interrupted",
        stepName: null,
        message: failure.message,
        issueContext,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      }
    : {
        ok: false,
        kind: "workspace-failed",
        message: failure.message,
        excerpt: failure.excerpt,
        issueContext,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      };

const pipelineHasAutoPromptTurns = (pipeline: Pipeline): boolean => {
  for (const step of pipeline.steps) {
    if (step.type === "prompt") {
      if (step.permissions === "auto") {
        return true;
      }

      continue;
    }

    if (
      (step.onSuccess.action === "prompt" &&
        step.onSuccess.permissions === "auto") ||
      (step.onFail.action === "prompt" && step.onFail.permissions === "auto")
    ) {
      return true;
    }
  }

  return false;
};

const finalizeRunWorktree = async (
  provisionedWorktree: ProvisionedWorktree,
  workspace: ResolvedWorkspaceExecution,
  pipelineResult: RunPipelineResult
): Promise<RunPipelineResult> => {
  let runOutcome: WorktreeRunOutcome = "failed";

  if (pipelineResult.ok) {
    runOutcome = "succeeded";
  } else if (pipelineResult.kind === "interrupted") {
    runOutcome = "interrupted";
  }

  const finalized = await provisionedWorktree.finalize(runOutcome);

  if (
    pipelineResult.ok &&
    workspace.mode === "worktree" &&
    workspace.config.requireCleanExit &&
    !finalized.cleanAndRemoteSafe
  ) {
    const sharedConversationId =
      pipelineResult.conversation === "shared"
        ? pipelineResult.sharedConversationId
        : null;

    return {
      ok: false,
      kind: "workspace-failed",
      message: `Worktree hygiene check failed: ${finalized.reason}.`,
      excerpt: finalized.excerpt,
      issueContext: pipelineResult.issueContext,
      sharedConversationId,
      completedSteps: pipelineResult.steps,
      runContext: pipelineResult.runContext,
    };
  }

  return pipelineResult;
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

  const hasAutoPromptTurns = pipelineHasAutoPromptTurns(
    options.selectedPipeline
  );

  const fetchDefaultBranch = async (): Promise<string | null> =>
    await host.github.fetchDefaultBranch({
      repo: options.originRepo,
      auth: options.auth,
      env: host.env,
      signal: signals.signal,
    });

  const tryAttachResumedWorktree = async (
    input: ExecuteIssueRunInput
  ): Promise<
    | { ok: true; worktree: ProvisionedWorktree | null }
    | { ok: false; result: ExecuteIssueRunResult }
  > => {
    if (
      options.workspace.mode !== "worktree" ||
      input.resume?.worktreeAttachment === undefined
    ) {
      return { ok: true, worktree: null };
    }

    const { worktreeAttachment } = input.resume;

    const shouldAttach =
      !worktreeAttachment.allowFreshProvisionIfMissing ||
      existsSync(worktreeAttachment.worktreePath);

    if (!shouldAttach) {
      return { ok: true, worktree: null };
    }

    const attachResult = await attachWorktree({
      projectRoot: options.projectRoot,
      worktreePath: worktreeAttachment.worktreePath,
      baseBranch: worktreeAttachment.baseBranch,
      worktreeConfig: options.workspace.config,
      keepWorktree: options.workspace.keepWorktree,
      auth: options.auth,
      env: host.env,
      signal: signals.signal,
      forceKillSignal: signals.forceKillSignal,
      redactor,
      fetchDefaultBranch,
      checkMainRepoCustomizationShadowing: hasAutoPromptTurns,
      onNotice: host.tty.stderr,
    });

    if (attachResult.ok) {
      return { ok: true, worktree: attachResult.worktree };
    }

    if (attachResult.kind === "failed") {
      host.tty.stderr(attachResult.message);
    }

    return {
      ok: false,
      result: {
        pipelineResult: buildWorktreeFailurePipelineResult(
          input.issueContext,
          attachResult
        ),
        durationMs: 0,
        runId: null,
        isDegraded: lifecycleSession.isDegraded(),
      },
    };
  };

  const provisionFreshWorktree = async (
    issueNumber: number,
    runId: string | null
  ) => {
    if (options.workspace.mode !== "worktree") {
      throw new Error("Cannot provision worktree in in-place mode.");
    }

    const runSlug = generateWorktreeRunSlug({ issueNumber, runId });

    return await provisionWorktree({
      projectRoot: options.projectRoot,
      originRepo: options.originRepo,
      worktreeConfig: options.workspace.config,
      keepWorktree: options.workspace.keepWorktree,
      runSlug,
      auth: options.auth,
      env: host.env,
      homeDir: host.homeDir,
      signal: signals.signal,
      forceKillSignal: signals.forceKillSignal,
      redactor,
      fetchDefaultBranch,
      runCommandProcess: host.shell.runCommandProcess,
      checkMainRepoCustomizationShadowing: hasAutoPromptTurns,
      onNotice: host.tty.stderr,
    });
  };

  const runIssue = async (
    input: ExecuteIssueRunInput
  ): Promise<ExecuteIssueRunResult> => {
    const attachOutcome = await tryAttachResumedWorktree(input);

    if (!attachOutcome.ok) {
      return attachOutcome.result;
    }

    const attachedWorktree = attachOutcome.worktree;

    const workspaceCreateInput: RunWorkspaceCreateInput =
      options.workspace.mode === "in-place"
        ? { mode: "in-place" }
        : {
            mode: "worktree",
            attached:
              attachedWorktree === null
                ? undefined
                : {
                    worktreePath: attachedWorktree.worktreePath,
                    baseBranch: attachedWorktree.baseBranch,
                  },
          };

    using lifecycle = lifecycleSession.beginRun({
      issueContext: input.issueContext,
      progressMode: input.progressMode,
      signal: signals.signal,
      resumedFrom:
        input.resume === undefined
          ? undefined
          : {
              runId: input.resume.resumedFromRunId,
              stepName: input.resume.resumedFromStep,
            },
      workspace: workspaceCreateInput,
    });

    if (
      input.resume !== undefined &&
      (lifecycleSession.isDegraded() || lifecycle.runId === null)
    ) {
      const degradedMessage =
        "Cannot resume Run because the Run Store became unavailable while creating the resumed Run record.";

      host.tty.stderr(degradedMessage);

      const failureResult: RunPipelineResult = {
        ok: false,
        kind: "workspace-failed",
        message: degradedMessage,
        issueContext: input.issueContext,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      };

      const completion = lifecycle.complete(failureResult);

      return {
        pipelineResult: failureResult,
        durationMs: completion.durationMs,
        runId: completion.runId,
        isDegraded: true,
      };
    }

    let provisionedWorktree: ProvisionedWorktree | null = attachedWorktree;
    let executionCwd = options.projectRoot;

    let executionEnv: NodeJS.ProcessEnv = {};

    for (const [key, value] of Object.entries(host.env)) {
      if (key !== HOPPER_BASE_BRANCH_ENV) {
        executionEnv[key] = value;
      }
    }

    executionEnv[HOPPER_WORKSPACE_MODE_ENV] = "in-place";

    let agyAddDirs: readonly string[] | undefined;

    if (options.workspace.mode === "worktree") {
      if (provisionedWorktree === null) {
        const provisionResult = await provisionFreshWorktree(
          input.issueContext.issue.number,
          lifecycle.runId
        );

        if (!provisionResult.ok) {
          const failureResult = buildWorktreeFailurePipelineResult(
            input.issueContext,
            provisionResult
          );

          const completion = lifecycle.complete(failureResult);

          return {
            pipelineResult: failureResult,
            durationMs: completion.durationMs,
            runId: completion.runId,
            isDegraded: completion.isDegraded,
          };
        }

        provisionedWorktree = provisionResult.worktree;
        lifecycle.recordWorkspaceMetadata({
          workspaceMode: "worktree",
          worktreePath: provisionedWorktree.worktreePath,
          baseBranch: provisionedWorktree.baseBranch,
        });
      }

      executionCwd = provisionedWorktree.worktreePath;
      executionEnv = provisionedWorktree.env;
      agyAddDirs = hasAutoPromptTurns
        ? [provisionedWorktree.gitCommonDir]
        : undefined;
    }

    const initialState =
      input.resume === undefined
        ? undefined
        : reconstructResumeInitialState({
            lineage: input.resume.lineage,
            pipeline: options.selectedPipeline,
            startStepName: input.resume.resumedFromStep,
            truncateBeforeStartStep: input.resume.isExplicitFromStep === true,
            redactor,
          });

    let pipelineResult: RunPipelineResult;

    try {
      pipelineResult = await runPipeline({
        pipeline: options.selectedPipeline,
        issueNumber: input.issueContext.issue.number,
        repo: options.originRepo,
        auth: options.auth,
        projectRoot: options.projectRoot,
        executionCwd,
        agyAddDirs,
        promptSnapshot: options.promptSnapshot,
        issueContext: input.issueContext,
        initialState,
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
      if (provisionedWorktree !== null) {
        await provisionedWorktree.finalize("failed");
      }

      try {
        lifecycle.failUnexpected(
          error instanceof Error ? error : new Error(String(error))
        );
      } catch {
        // Swallow secondary cleanup errors so the original pipeline error is always rethrown.
      }

      throw error;
    }

    if (provisionedWorktree !== null) {
      pipelineResult = await finalizeRunWorktree(
        provisionedWorktree,
        options.workspace,
        pipelineResult
      );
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
