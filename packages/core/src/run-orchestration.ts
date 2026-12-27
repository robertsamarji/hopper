import type { PromptSpinnerFactory } from "@bunli/core";

import type { AgyAcpProcessSpawner } from "./agy-acp.ts";
import type { AgyPromptProcessRunner } from "./agy-runner.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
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
import { createIssueProgressRenderer } from "./issue-progress.ts";
import type {
  IssueProgressMode,
  IssueSpinnerFactory,
} from "./issue-progress.ts";
import type { PauseableTimerClock } from "./pauseable-timer.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type {
  AgentQuestionPolicy,
  AgyAcpTurnRunner,
  PipelineEvent,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import { collectKnownSecrets, createSecretRedactor } from "./redaction.ts";
import {
  createRunRecorder,
  formatRunStoreDegradationWarning,
} from "./run-recorder.ts";
import type { RunRecorder } from "./run-recorder.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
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
  config: HopperConfig;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  location: HopperConfigLocation;
  agy?: RunAgyPreflightOptions;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  stdoutIsTTY: boolean;
  spinnerFactory?: IssueSpinnerFactory;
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
  spinnerFactory?: IssueSpinnerFactory;
  now?: () => Date;
  signal: AbortSignal;
  forceKillSignal: AbortSignal;
  cancelGracePeriodMs?: number;
  runStore?: RunStore;
  openRunStore?: (options: CreateRunStoreOptions) => RunStore;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  runAgyProcess?: AgyPromptProcessRunner;
  runAgyAcpTurn?: AgyAcpTurnRunner;
  spawnAcpProcess?: AgyAcpProcessSpawner;
  clock?: PauseableTimerClock;
  agentQuestionPolicy?: AgentQuestionPolicy;
  runCommandProcess?: ShellCommandProcessRunner;
}

export type CreateRunExecutionSessionOptions =
  CreateRunExecutionSessionBaseOptions & RunTriggerInput;

export interface ExecuteIssueRunInput {
  issueContext: GitHubIssueContext;
  progressMode?: IssueProgressMode;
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

const defaultNow = (): Date => new Date();

export const resolveInterruptedExitCode = (
  terminationSignal: TerminationSignal | null
): number =>
  terminationSignal === "SIGTERM" ? EXIT_TERMINATED : EXIT_CANCELLED;

export const isPromptCancelledError = (error: Error): boolean =>
  error.name === "PromptCancelledError";

export const normalizeSpinnerFactory = (
  spinner?: IssueSpinnerFactory | PromptSpinnerFactory
): IssueSpinnerFactory | undefined => {
  if (spinner === undefined) {
    return undefined;
  }

  return (text?: string) => spinner(text);
};

export const withTtySpinner = async <T>(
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

export const runProjectPreflight = async (
  options: RunProjectPreflightOptions
): Promise<ProjectPreflightResult> => {
  const loaded = await loadHopperConfig({ cwd: options.cwd });

  if (!loaded.ok) {
    options.stderr(formatHopperConfigValidationReport(loaded));

    return { ok: false };
  }

  const location: HopperConfigLocation = {
    projectRoot: loaded.projectRoot,
    configPath: loaded.configPath,
  };

  const selection = selectHopperPipeline(
    loaded.config,
    location,
    options.pipeline
  );

  if (!selection.ok) {
    options.stderr(formatHopperConfigValidationReport(selection));

    return { ok: false };
  }

  const fsPreflight = await runPromptFilesystemPreflight(
    loaded.config,
    location,
    { fs: options.fs }
  );

  if (!fsPreflight.ok) {
    options.stderr(formatHopperConfigValidationReport(fsPreflight));

    return { ok: false };
  }

  const detectOrigin = options.detectOriginRepo ?? detectGitHubOriginRepo;
  const originRepo = await detectOrigin(loaded.projectRoot);

  if (originRepo === null) {
    options.stderr(
      `Could not detect a GitHub \`origin\` repository at ${loaded.projectRoot}. Run \`${options.commandLabel}\` inside a git repository with a GitHub \`origin\` remote.`
    );

    return { ok: false };
  }

  return {
    ok: true,
    config: loaded.config,
    location,
    selectedPipelineName: selection.selectedPipelineName,
    selectedPipeline: selection.selectedPipeline,
    promptSnapshot: fsPreflight.promptSnapshot,
    originRepo,
  };
};

export const runAgyReadinessCheck = async (
  options: RunAgyReadinessCheckOptions
): Promise<AgyReadinessCheckResult> => {
  const agySignal =
    options.agy?.signal === undefined
      ? options.signal
      : AbortSignal.any([options.agy.signal, options.signal]);

  const agyResult = await withTtySpinner(
    options.stdoutIsTTY && pipelineUsesAgy(options.selectedPipeline),
    options.spinnerFactory,
    "Checking agy readiness...",
    async () =>
      await runAgyPreflight(
        options.config,
        options.selectedPipelineName,
        options.location,
        {
          ...options.agy,
          env: options.agy?.env ?? options.env,
          homeDir: options.agy?.homeDir ?? options.homeDir,
          signal: agySignal,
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
  const now = options.now ?? defaultNow;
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

  let ownedStore: RunStore | null = null;
  let activeStore: RunStore | null = null;
  let degraded = false;
  let persistedRunCount = 0;

  if (options.runStore === undefined) {
    const openStore = options.openRunStore ?? createRunStore;

    try {
      ownedStore = openStore({
        env: options.env,
        homeDir: options.homeDir,
        now,
      });
      activeStore = ownedStore;
    } catch (error) {
      if (error instanceof RunStoreError) {
        degraded = true;
        options.stderr(
          formatRunStoreDegradationWarning(options.trigger, error)
        );
      } else {
        throw error;
      }
    }
  } else {
    activeStore = options.runStore;
  }

  const runIssue = async (
    input: ExecuteIssueRunInput
  ): Promise<ExecuteIssueRunResult> => {
    const startedAtMs = now().getTime();
    let recorder: RunRecorder | null = null;

    if (!degraded && activeStore !== null) {
      recorder = createRunRecorder({
        store: activeStore,
        repo: repoDisplayName,
        projectRoot: options.projectRoot,
        pipelineName: options.selectedPipelineName,
        conversation: options.selectedPipeline.conversation,
        ...triggerInput,
        issueContext: input.issueContext,
        now,
        onWarning: options.stderr,
      });

      if (recorder.isDegraded()) {
        degraded = true;
      } else if (recorder.runId !== null) {
        persistedRunCount += 1;
      }
    }

    const renderer = createIssueProgressRenderer({
      stdout: options.stdout,
      isTTY: options.stdoutIsTTY,
      spinner: options.spinnerFactory,
      redactor,
      mode: input.progressMode,
    });

    renderer.printStartHeader({
      issueNumber: input.issueContext.issue.number,
      issueTitle: input.issueContext.issue.title,
      issueUrl: input.issueContext.issue.url,
      parentNumber: input.issueContext.parent?.number ?? null,
      parentTitle: input.issueContext.parent?.title ?? null,
      pipelineName: options.selectedPipelineName,
      conversation: options.selectedPipeline.conversation,
      runId: recorder?.runId ?? null,
    });

    const onEvent = (event: PipelineEvent): void => {
      if (recorder !== null) {
        recorder.onEvent(event);

        if (recorder.isDegraded()) {
          degraded = true;
        }
      }

      renderer.onEvent(event);
    };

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
      runAgyProcess: options.runAgyProcess,
      runAgyAcpTurn: options.runAgyAcpTurn,
      spawnAcpProcess: options.spawnAcpProcess,
      clock: options.clock,
      agentQuestionPolicy: options.agentQuestionPolicy,
      runCommandProcess: options.runCommandProcess,
      onNonAskQuestionDeclined: (warning) => {
        options.stderr(warning);
      },
      onEvent,
      now,
    });

    if (recorder !== null) {
      recorder.complete(pipelineResult);

      if (recorder.isDegraded()) {
        degraded = true;
      }
    }

    const durationMs = Math.max(0, now().getTime() - startedAtMs);
    const runId = recorder?.runId ?? null;

    renderer.printCompletionFooter(pipelineResult, {
      totalDurationMs: durationMs,
      runId,
      isDegraded: degraded,
    });

    return {
      pipelineResult,
      durationMs,
      runId,
      isDegraded: degraded,
    };
  };

  const close = (): void => {
    if (ownedStore !== null) {
      ownedStore.close();
      ownedStore = null;
      activeStore = null;
    }
  };

  return {
    runIssue,
    isRunStoreDegraded: () => degraded,
    get persistedRunCount(): number {
      return persistedRunCount;
    },
    close,
    [Symbol.dispose]: close,
  };
};
