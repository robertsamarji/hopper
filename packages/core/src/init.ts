import path from "node:path";

import { resolveHopperConfigLocation } from "./hopper-config.ts";
import {
  createInlineTtyPrompts,
  isPromptCancellationError,
} from "./inline-tty-prompts.ts";
import { findGitRoot } from "./project-dotenv.ts";
import {
  createLinkedAbortController,
  defaultStderr,
  defaultStdout,
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
} from "./runtime.ts";
import {
  scaffoldStarterConfig,
  validateDefaultPipelineOption,
} from "./starter-config/scaffold.ts";
import type {
  ScaffoldStarterConfigOptions,
  ScaffoldStarterConfigResult,
  StarterConfigScaffoldPrompt,
} from "./starter-config/scaffold.ts";

export interface InitFlagInput {
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
  defaultPipeline?: string;
  model?: string;
  summarizerModel?: string;
}

export interface InitPrompt extends StarterConfigScaffoldPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
}

type InheritedScaffoldOptions = Omit<
  ScaffoldStarterConfigOptions,
  | "agyCheckMode"
  | "defaultPipeline"
  | "dryRun"
  | "force"
  | "interactive"
  | "model"
  | "prompt"
  | "summarizerModel"
>;

export interface InitRunOptions extends InheritedScaffoldOptions {
  stdinIsTTY?: boolean;
  prompt?: InitPrompt;
  findGitRoot?: (cwd: string) => Promise<string | null>;
  scaffold?: (
    options?: ScaffoldStarterConfigOptions
  ) => Promise<ScaffoldStarterConfigResult>;
}

export interface InitCommandResult {
  exitCode: number;
}

const isStdinTty = (override?: boolean): boolean => {
  if (override !== undefined) {
    return override;
  }

  if (process.stdin.isTTY) {
    return true;
  }

  return false;
};

const checkOutsideGitGate = async (params: {
  cwd: string;
  requireConfirmation: boolean;
  prompt?: InitPrompt;
  signal: AbortSignal;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  findGitRootFn: (cwd: string) => Promise<string | null>;
}): Promise<{ status: "proceed" } | { status: "exit"; exitCode: number }> => {
  const gitRoot = await params.findGitRootFn(params.cwd);

  if (params.signal.aborted) {
    return { status: "exit", exitCode: EXIT_CANCELLED };
  }

  if (gitRoot !== null) {
    return { status: "proceed" };
  }

  const resolvedCwd = path.resolve(params.cwd);
  params.stdout(
    `Not inside a git repository — Hopper will scaffold into ${resolvedCwd}.`
  );

  if (!params.requireConfirmation) {
    return { status: "proceed" };
  }

  if (params.prompt === undefined) {
    params.stderr(
      "Interactive confirmation is unavailable. Pass `--yes` or `--dry-run` instead."
    );

    return { status: "exit", exitCode: EXIT_FAILURE };
  }

  let confirmed: boolean;

  try {
    confirmed = await params.prompt.confirm(
      `Scaffold Starter Config into ${resolvedCwd}?`,
      { default: false }
    );
  } catch (error) {
    const normalizedError =
      error instanceof Error ? error : new Error(String(error));

    if (params.signal.aborted || isPromptCancellationError(normalizedError)) {
      return { status: "exit", exitCode: EXIT_CANCELLED };
    }

    throw error;
  }

  if (params.signal.aborted) {
    return { status: "exit", exitCode: EXIT_CANCELLED };
  }

  if (!confirmed) {
    params.stdout("Init cancelled.");

    return { status: "exit", exitCode: EXIT_OK };
  }

  return { status: "proceed" };
};

const resolveInitPrompt = (
  interactive: boolean,
  providedPrompt: InitPrompt | undefined,
  signal: AbortSignal
): InitPrompt | undefined => {
  if (!interactive) {
    return providedPrompt;
  }

  return providedPrompt ?? createInlineTtyPrompts({ signal });
};

export const executeInit = async (
  positional: readonly string[],
  flags: InitFlagInput,
  options: InitRunOptions = {}
): Promise<InitCommandResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;

  if (positional.length > 0) {
    stderr(
      `Unexpected positional argument "${positional[0]}". Usage: hopper init [--yes] [--dry-run] [--force] [--default-pipeline <name>] [--model <slug>] [--summarizer-model <slug>]`
    );

    return { exitCode: EXIT_FAILURE };
  }

  if (flags.defaultPipeline !== undefined) {
    const validated = validateDefaultPipelineOption(flags.defaultPipeline);

    if (!validated.ok) {
      stderr(validated.failure.message);

      if (validated.failure.hint !== undefined) {
        stderr(validated.failure.hint);
      }

      return { exitCode: EXIT_FAILURE };
    }
  }

  const yes = flags.yes === true;
  const dryRun = flags.dryRun === true;
  const force = flags.force === true;
  const stdinIsTTY = isStdinTty(options.stdinIsTTY);

  if (!stdinIsTTY && !yes && !dryRun) {
    stderr(
      "Cannot run `hopper init` interactively in a non-interactive terminal. Pass `--yes` (`-y`) to scaffold files or `--dry-run` to preview."
    );

    return { exitCode: EXIT_FAILURE };
  }

  const interactive = stdinIsTTY && !yes;
  const cwd = options.cwd ?? process.cwd();
  const findGitRootFn = options.findGitRoot ?? findGitRoot;

  const resolveLocation =
    options.resolveConfigLocation ?? resolveHopperConfigLocation;

  const runScaffold = options.scaffold ?? scaffoldStarterConfig;
  const { controller, dispose } = createLinkedAbortController(options.signal);

  try {
    if (controller.signal.aborted) {
      return { exitCode: EXIT_CANCELLED };
    }

    const prompt = resolveInitPrompt(
      interactive,
      options.prompt,
      controller.signal
    );

    const gitGate = await checkOutsideGitGate({
      cwd,
      requireConfirmation: interactive && !dryRun,
      prompt,
      signal: controller.signal,
      stdout,
      stderr,
      findGitRootFn,
    });

    if (gitGate.status === "exit") {
      return { exitCode: gitGate.exitCode };
    }

    const {
      stdinIsTTY: _stdinIsTTY,
      findGitRoot: _findGitRoot,
      scaffold: _scaffold,
      ...scaffoldOptions
    } = options;

    const result = await runScaffold({
      ...scaffoldOptions,
      cwd,
      dryRun,
      force,
      interactive,
      prompt,
      defaultPipeline: flags.defaultPipeline,
      model: flags.model,
      summarizerModel: flags.summarizerModel,
      signal: controller.signal,
      stdout,
      stderr,
      resolveConfigLocation: resolveLocation,
    });

    return { exitCode: result.exitCode };
  } finally {
    dispose();
  }
};
