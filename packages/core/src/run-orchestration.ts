import type { PromptSpinnerFactory } from "@bunli/core";

import type { AgyReadiness } from "./agy-readiness.ts";
import type { AgyTurnTransport } from "./agy-turn-transport.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { GhGraphqlProcessRunner } from "./github-issues.ts";
import { detectGitHubOriginRepo } from "./github-validation.ts";
import type { GitHubFetch, GitHubOriginRepo } from "./github-validation.ts";
import {
  pipelineUsesAgy,
  runAgyPreflight,
  runLocalStartupPreflight,
} from "./hopper-config-preflight.ts";
import type { PromptFilesystemAdapter } from "./hopper-config-preflight.ts";
import type { HopperConfig, Pipeline } from "./hopper-config-schema.ts";
import { formatHopperConfigValidationReport } from "./hopper-config.ts";
import type { HopperConfigLocation } from "./hopper-config.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type {
  AgentQuestionPolicy,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import { collectKnownSecrets, createSecretRedactor } from "./redaction.ts";
import { createRunLifecycleSession } from "./run-lifecycle.ts";
import type {
  RunProgressMode,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import type {
  CreateRunStoreOptions,
  RunStore,
  RunTriggerInput,
} from "./run-store.ts";
import { EXIT_CANCELLED, EXIT_FAILURE, EXIT_TERMINATED } from "./runtime.ts";
import type { TerminationSignal } from "./runtime.ts";

export type HopperRunCommandLabel = "hopper issue" | "hopper flow";

export interface RunProjectPreflightOptions {
  cwd: string;
  pipeline?: string;
  commandLabel: HopperRunCommandLabel;
  fs?: PromptFilesystemAdapter;
  detectOriginRepo?: (cwd: string) => Promise<GitHubOriginRepo | null>;
  stderr: (line: string) => void;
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
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  location: HopperConfigLocation;
  agyReadiness?: AgyReadiness;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  stdoutIsTTY: boolean;
  spinnerFactory?: RunProgressSpinnerFactory;
  stderr: (line: string) => void;
  signal: AbortSignal;
  getTerminationSignal: () => TerminationSignal | null;
}

export type AgyReadinessCheckResult =
  | { ok: true }
  | { ok: false; exitCode: number };

interface CreateRunExecutionSessionBaseOptions {
  originRepo: GitHubOriginRepo;
  projectRoot: string;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  promptSnapshot: ReadonlyMap<string, string>;
  auth: ResolvedGitHubAuth;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  credentialsFilePath?: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutIsTTY: boolean;
  spinnerFactory?: RunProgressSpinnerFactory;
  now?: () => Date;
  signal: AbortSignal;
  forceKillSignal: AbortSignal;
  cancelGracePeriodMs?: number;
  runStore?: RunStore;
  openRunStore?: (options: CreateRunStoreOptions) => RunStore;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  agyTransport?: AgyTurnTransport;
  agentQuestionPolicy?: AgentQuestionPolicy;
  runCommandProcess?: ShellCommandProcessRunner;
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

export const resolveInterruptedExitCode = (
  terminationSignal: TerminationSignal | null
): number =>
  terminationSignal === "SIGTERM" ? EXIT_TERMINATED : EXIT_CANCELLED;

export const isPromptCancelledError = (error: Error): boolean =>
  error.name === "PromptCancelledError";

export const normalizeSpinnerFactory = (
  spinner?: RunProgressSpinnerFactory | PromptSpinnerFactory
): RunProgressSpinnerFactory | undefined => {
  if (spinner === undefined) {
    return undefined;
  }

  return (text?: string) => spinner(text);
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
    cwd: options.cwd,
    pipeline: options.pipeline,
    fs: options.fs,
  });

  if (!localPreflight.ok) {
    options.stderr(formatHopperConfigValidationReport(localPreflight));

    return { ok: false };
  }

  const detectOrigin = options.detectOriginRepo ?? detectGitHubOriginRepo;
  const originRepo = await detectOrigin(localPreflight.projectRoot);

  if (originRepo === null) {
    options.stderr(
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
    options.stdoutIsTTY && pipelineUsesAgy(options.selectedPipeline),
    options.spinnerFactory,
    "Checking agy readiness...",
    async () =>
      await runAgyPreflight(
        options.selectedPipelineName,
        options.selectedPipeline,
        options.location,
        {
          agyReadiness: options.agyReadiness,
          env: options.env,
          homeDir: options.homeDir,
          signal: options.signal,
        }
      )
  );

  if (!agyResult.ok) {
    if ("interrupted" in agyResult || options.signal.aborted) {
      return {
        ok: false,
        exitCode: resolveInterruptedExitCode(options.getTerminationSignal()),
      };
    }

    options.stderr(formatHopperConfigValidationReport(agyResult));

    return { ok: false, exitCode: EXIT_FAILURE };
  }

  if (options.signal.aborted) {
    return {
      ok: false,
      exitCode: resolveInterruptedExitCode(options.getTerminationSignal()),
    };
  }

  return { ok: true };
};

export const createRunExecutionSession = async (
  options: CreateRunExecutionSessionOptions
): Promise<RunExecutionSession> => {
  const repoDisplayName = `${options.originRepo.owner}/${options.originRepo.repo}`;

  const triggerInput: RunTriggerInput =
    options.trigger === "flow"
      ? { trigger: "flow", flowId: options.flowId }
      : { trigger: "issue" };

  const secretLiterals = await collectKnownSecrets({
    auth: options.auth,
    env: options.env,
    homeDir: options.homeDir,
    credentialsFilePath: options.credentialsFilePath,
    onWarning: options.stderr,
  });

  const redactor = createSecretRedactor({ literals: secretLiterals });

  const lifecycleSession = createRunLifecycleSession({
    repo: repoDisplayName,
    projectRoot: options.projectRoot,
    pipelineName: options.selectedPipelineName,
    conversation: options.selectedPipeline.conversation,
    ...triggerInput,
    env: options.env,
    homeDir: options.homeDir,
    stdout: options.stdout,
    stderr: options.stderr,
    stdoutIsTTY: options.stdoutIsTTY,
    spinnerFactory: options.spinnerFactory,
    redactor,
    now: options.now,
    runStore: options.runStore,
    openRunStore: options.openRunStore,
  });

  const runIssue = async (
    input: ExecuteIssueRunInput
  ): Promise<ExecuteIssueRunResult> => {
    using lifecycle = lifecycleSession.beginRun({
      issueContext: input.issueContext,
      progressMode: input.progressMode,
    });

    const pipelineResult = await runPipeline({
      pipeline: options.selectedPipeline,
      issueNumber: input.issueContext.issue.number,
      repo: options.originRepo,
      auth: options.auth,
      projectRoot: options.projectRoot,
      promptSnapshot: options.promptSnapshot,
      issueContext: input.issueContext,
      redactor,
      signal: options.signal,
      forceKillSignal: options.forceKillSignal,
      cancelGracePeriodMs: options.cancelGracePeriodMs,
      env: options.env,
      fetch: options.fetch,
      runGhProcess: options.runGhProcess,
      agyTransport: options.agyTransport,
      agentQuestionPolicy: options.agentQuestionPolicy,
      runCommandProcess: options.runCommandProcess,
      onNonAskQuestionDeclined: (warning) => {
        options.stderr(warning);
      },
      lifecycle,
    });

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
