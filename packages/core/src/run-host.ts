import { createAgyReadiness } from "./agy-readiness.ts";
import type { AgyReadiness } from "./agy-readiness.ts";
import { createAgyTurnTransport } from "./agy-turn-transport.ts";
import type { AgyTurnTransport } from "./agy-turn-transport.ts";
import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import type { ShellCommandProcessRunner } from "./command-runner.ts";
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
import { fetchOpenRepositoryIssues } from "./github-issues.ts";
import type {
  FetchOpenRepositoryIssuesOptions,
  FetchOpenRepositoryIssuesResult,
} from "./github-issues.ts";
import {
  detectGitHubOriginRepo,
  fetchGitHubDefaultBranch,
} from "./github-validation.ts";
import type {
  FetchGitHubDefaultBranchOptions,
  GitHubOriginRepo,
} from "./github-validation.ts";
import { createInlineTtyPrompts } from "./inline-tty-prompts.ts";
import { createInlineTtySpinnerFactory } from "./inline-tty-spinner.ts";
import type { AgentQuestionPromptDriver } from "./pipeline-runner.ts";
import type { RunProgressSpinnerFactory } from "./run-progress-view.ts";
import { createRunStore, generateFlowId } from "./run-store.ts";
import type { CreateRunStoreOptions, RunStore } from "./run-store.ts";
import { defaultStderr, defaultStdout, isCIEnv } from "./runtime.ts";
import type { SignalEventTarget } from "./runtime.ts";

export interface RunConfirmPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
  withSignal?: (signal: AbortSignal) => RunConfirmPrompt;
}

export interface RunHostTty {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  isCI: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  prompt: RunConfirmPrompt;
  promptAgentQuestions?: AgentQuestionPromptDriver;
  spinnerFactory: RunProgressSpinnerFactory;
}

export interface RunHostTtyOverrides {
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  isCI?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  prompt?: RunConfirmPrompt;
  promptAgentQuestions?: AgentQuestionPromptDriver;
  spinner?: RunProgressSpinnerFactory;
}

export interface RunHostSignals {
  externalSignal?: AbortSignal;
  target?: SignalEventTarget;
}

export interface RunHostClock {
  now: () => Date;
  generateFlowId: () => string;
}

export interface RunHostGitHub {
  detectOriginRepo: (cwd: string) => Promise<GitHubOriginRepo | null>;
  fetchDefaultBranch: (
    options: FetchGitHubDefaultBranchOptions
  ) => Promise<string | null>;
  resolveAuth: (
    options?: ResolveGitHubAuthOptions
  ) => Promise<ResolvedGitHubAuth>;
  fetchOpenIssues: (
    options: FetchOpenRepositoryIssuesOptions
  ) => Promise<FetchOpenRepositoryIssuesResult>;
  fetchIssueContext: (
    options: FetchGitHubIssueContextOptions
  ) => Promise<FetchGitHubIssueContextResult>;
}

export interface RunHostAgy {
  readiness: AgyReadiness;
  transport: AgyTurnTransport;
}

export interface RunHostShell {
  runCommandProcess: ShellCommandProcessRunner;
}

export type RunHostStore =
  | { kind: "borrowed"; store: RunStore }
  | { kind: "owned"; open: (options: CreateRunStoreOptions) => RunStore };

export interface RunHost {
  cwd: string;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  credentialsFilePath?: string;
  tty: RunHostTty;
  signals: RunHostSignals;
  clock: RunHostClock;
  github: RunHostGitHub;
  agy: RunHostAgy;
  shell: RunHostShell;
  store: RunHostStore;
}

export interface RunHostOverrides {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  credentialsFilePath?: string;
  tty?: RunHostTtyOverrides;
  signals?: RunHostSignals;
  clock?: Partial<RunHostClock>;
  github?: Partial<RunHostGitHub>;
  agy?: Partial<RunHostAgy>;
  shell?: Partial<RunHostShell>;
  store?: RunHostStore;
}

const defaultNow = (): Date => new Date();

export const normalizeSpinnerFactory = (
  spinner?: RunProgressSpinnerFactory
): RunProgressSpinnerFactory | undefined => {
  if (spinner === undefined) {
    return undefined;
  }

  return (text?: string) => spinner(text);
};

const resolveStreamIsTty = (
  stream: { isTTY?: boolean },
  override?: boolean
): boolean => {
  if (override !== undefined) {
    return override;
  }

  return stream.isTTY === true;
};

const resolveRunHostTty = (
  env: NodeJS.ProcessEnv,
  overrides?: RunHostTtyOverrides,
  externalSignal?: AbortSignal
): RunHostTty => ({
  stdinIsTTY: resolveStreamIsTty(process.stdin, overrides?.stdinIsTTY),
  stdoutIsTTY: resolveStreamIsTty(process.stdout, overrides?.stdoutIsTTY),
  isCI: overrides?.isCI ?? isCIEnv(env),
  stdout: overrides?.stdout ?? defaultStdout,
  stderr: overrides?.stderr ?? defaultStderr,
  prompt:
    overrides?.prompt ??
    createInlineTtyPrompts({
      signal: externalSignal,
    }),
  promptAgentQuestions: overrides?.promptAgentQuestions,
  spinnerFactory:
    normalizeSpinnerFactory(overrides?.spinner) ??
    createInlineTtySpinnerFactory(),
});

const resolveRunHostClock = (
  overrides?: Partial<RunHostClock>
): RunHostClock => ({
  now: overrides?.now ?? defaultNow,
  generateFlowId: overrides?.generateFlowId ?? generateFlowId,
});

const resolveRunHostGitHub = (
  overrides?: Partial<RunHostGitHub>
): RunHostGitHub => ({
  detectOriginRepo: overrides?.detectOriginRepo ?? detectGitHubOriginRepo,
  fetchDefaultBranch: overrides?.fetchDefaultBranch ?? fetchGitHubDefaultBranch,
  resolveAuth: overrides?.resolveAuth ?? resolveGitHubAuth,
  fetchOpenIssues: overrides?.fetchOpenIssues ?? fetchOpenRepositoryIssues,
  fetchIssueContext: overrides?.fetchIssueContext ?? fetchGitHubIssueContext,
});

const resolveRunHostAgy = (overrides?: Partial<RunHostAgy>): RunHostAgy => ({
  readiness: overrides?.readiness ?? createAgyReadiness(),
  transport: overrides?.transport ?? createAgyTurnTransport(),
});

export const createRunHost = (overrides: RunHostOverrides = {}): RunHost => {
  const env = overrides.env ?? process.env;

  return {
    cwd: overrides.cwd ?? process.cwd(),
    env,
    homeDir: overrides.homeDir,
    credentialsFilePath: overrides.credentialsFilePath,
    tty: resolveRunHostTty(
      env,
      overrides.tty,
      overrides.signals?.externalSignal
    ),
    signals: {
      externalSignal: overrides.signals?.externalSignal,
      target: overrides.signals?.target,
    },
    clock: resolveRunHostClock(overrides.clock),
    github: resolveRunHostGitHub(overrides.github),
    agy: resolveRunHostAgy(overrides.agy),
    shell: {
      runCommandProcess:
        overrides.shell?.runCommandProcess ?? defaultShellCommandProcessRunner,
    },
    store: overrides.store ?? {
      kind: "owned",
      open: createRunStore,
    },
  };
};
