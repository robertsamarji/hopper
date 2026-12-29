import { existsSync, lstatSync, realpathSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import path from "node:path";

import {
  createInlineTtyPrompts,
  isPromptCancellationError,
} from "./inline-tty-prompts.ts";
import {
  createLinkedAbortController,
  defaultStderr,
  defaultStdout,
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  getErrnoCodeFromError,
  isStandaloneBinary,
  NodeErrnoSchema,
  PERMISSION_ERROR_CODES,
  resolveCacheDir,
  resolveDataDir,
  resolveStateDir,
} from "./runtime.ts";
import type { XdgPathOptions } from "./runtime.ts";
import { resolveWorktreesRootDir } from "./workspace.ts";

export type UninstallMode =
  | { kind: "interactive"; purge: boolean }
  | { kind: "yes"; purge: boolean };

export interface UninstallFlagInput {
  purge?: boolean;
  yes?: boolean;
}

export interface UninstallPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
}

export interface UninstallRunOptions extends XdgPathOptions {
  isStandalone?: boolean;
  stdinIsTTY?: boolean;
  execPath?: string;
  argv0?: string;
  realpath?: (filePath: string) => string;
  isSymlink?: (filePath: string) => boolean;
  prompt?: UninstallPrompt;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  signal?: AbortSignal;
}

export interface UninstallResult {
  exitCode: number;
}

interface ResolvedUninstallTargets {
  resolvedBinaryPath: string;
  symlinkPath: string | null;
  cacheDir: string;
  dataDir: string;
  dataDirExists: boolean;
  stateDir: string;
  stateDirExists: boolean;
  worktreesDir: string;
}

type ValidatedUninstallPlan =
  | { kind: "yes"; purge: boolean }
  | { kind: "interactive"; purge: boolean; prompt?: UninstallPrompt };

type PreconditionResult =
  | { ok: true; plan: ValidatedUninstallPlan }
  | { ok: false };

const defaultIsSymlink = (filePath: string): boolean => {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
};

export const parseUninstallMode = (
  flags: UninstallFlagInput
): UninstallMode => {
  const purge = flags.purge === true;

  if (flags.yes === true) {
    return { kind: "yes", purge };
  }

  return { kind: "interactive", purge };
};

const resolveCandidateSymlink = (
  candidate: string,
  resolvedBinaryPath: string,
  resolveRealpath: (filePath: string) => string,
  checkIsSymlink: (filePath: string) => boolean
): string | null => {
  const candidatePath = candidate.includes(path.sep)
    ? path.resolve(candidate)
    : Bun.which(candidate);

  if (candidatePath === null || candidatePath === resolvedBinaryPath) {
    return null;
  }

  if (!checkIsSymlink(candidatePath)) {
    return null;
  }

  try {
    if (resolveRealpath(candidatePath) === resolvedBinaryPath) {
      return candidatePath;
    }
  } catch {
    return null;
  }

  return null;
};

const resolveUninstallTargets = (
  options: UninstallRunOptions
): ResolvedUninstallTargets => {
  const env = options.env ?? process.env;
  const invokingPath = options.execPath ?? process.execPath;
  const resolveRealpath = options.realpath ?? realpathSync;
  const checkIsSymlink = options.isSymlink ?? defaultIsSymlink;

  let resolvedBinaryPath: string;

  try {
    resolvedBinaryPath = resolveRealpath(invokingPath);
  } catch {
    resolvedBinaryPath = invokingPath;
  }

  let symlinkPath: string | null = null;

  if (checkIsSymlink(invokingPath) && resolvedBinaryPath !== invokingPath) {
    symlinkPath = invokingPath;
  } else {
    const argv0Candidate =
      options.argv0 ??
      (options.execPath === undefined ? process.argv[0] : undefined);

    if (argv0Candidate !== undefined && argv0Candidate.length > 0) {
      symlinkPath = resolveCandidateSymlink(
        argv0Candidate,
        resolvedBinaryPath,
        resolveRealpath,
        checkIsSymlink
      );
    }
  }

  const cacheDir = resolveCacheDir({ env, homeDir: options.homeDir });
  const dataDir = resolveDataDir({ env, homeDir: options.homeDir });
  const stateDir = resolveStateDir({ env, homeDir: options.homeDir });

  const worktreesDir = resolveWorktreesRootDir({
    env,
    homeDir: options.homeDir,
  });

  return {
    resolvedBinaryPath,
    symlinkPath,
    cacheDir,
    dataDir,
    dataDirExists: existsSync(dataDir),
    stateDir,
    stateDirExists: existsSync(stateDir),
    worktreesDir,
  };
};

const unlinkIfExists = async (filePath: string): Promise<boolean> => {
  try {
    await unlink(filePath);

    return true;
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return false;
    }

    throw error;
  }
};

const printRemovalPlan = (
  targets: ResolvedUninstallTargets,
  purge: boolean,
  stdout: (line: string) => void
): void => {
  stdout("The following Hopper files will be removed:");
  stdout(`  - Binary: ${targets.resolvedBinaryPath}`);

  if (targets.symlinkPath !== null) {
    stdout(`  - Symlink: ${targets.symlinkPath}`);
  }

  stdout(`  - Cache directory: ${targets.cacheDir}`);

  if (purge) {
    stdout(`  - Credentials Store: ${targets.dataDir}`);
    stdout(`  - Run Store: ${targets.stateDir}`);
    stdout(`  - Preserved worktrees: ${targets.worktreesDir}`);
  }
};

const confirmInteractiveUninstall = async (params: {
  purge: boolean;
  targets: ResolvedUninstallTargets;
  prompt: UninstallPrompt;
  signal: AbortSignal;
}): Promise<
  | { status: "cancelled" }
  | { status: "declined" }
  | { status: "confirmed"; removeDataDir: boolean; removeStateDir: boolean }
> => {
  const confirmed = await params.prompt.confirm(
    "Proceed with uninstalling Hopper?",
    { default: false }
  );

  if (params.signal.aborted) {
    return { status: "cancelled" };
  }

  if (!confirmed) {
    return { status: "declined" };
  }

  if (params.purge) {
    return { status: "confirmed", removeDataDir: true, removeStateDir: true };
  }

  let removeDataDir = false;

  if (params.targets.dataDirExists) {
    removeDataDir = await params.prompt.confirm(
      `Also remove Credentials Store at ${params.targets.dataDir}?`,
      { default: false }
    );

    if (params.signal.aborted) {
      return { status: "cancelled" };
    }
  }

  let removeStateDir = false;

  if (params.targets.stateDirExists) {
    removeStateDir = await params.prompt.confirm(
      `Also remove Run Store and preserved worktrees at ${params.targets.stateDir} (including ${params.targets.worktreesDir})?`,
      { default: false }
    );

    if (params.signal.aborted) {
      return { status: "cancelled" };
    }
  }

  return { status: "confirmed", removeDataDir, removeStateDir };
};

const performRemoval = async (
  targets: ResolvedUninstallTargets,
  removeOptions: { removeDataDir: boolean; removeStateDir: boolean },
  stdout: (line: string) => void
): Promise<void> => {
  const removedPaths: string[] = [];

  if (targets.symlinkPath !== null) {
    const removed = await unlinkIfExists(targets.symlinkPath);

    if (removed) {
      removedPaths.push(targets.symlinkPath);
    }
  }

  const removedBinary = await unlinkIfExists(targets.resolvedBinaryPath);

  if (removedBinary) {
    removedPaths.push(targets.resolvedBinaryPath);
  }

  if (existsSync(targets.cacheDir)) {
    await rm(targets.cacheDir, { recursive: true, force: true });
    removedPaths.push(targets.cacheDir);
  }

  if (removeOptions.removeDataDir && existsSync(targets.dataDir)) {
    await rm(targets.dataDir, { recursive: true, force: true });
    removedPaths.push(targets.dataDir);
  }

  if (removeOptions.removeStateDir && existsSync(targets.stateDir)) {
    await rm(targets.stateDir, { recursive: true, force: true });
    removedPaths.push(targets.stateDir);
  }

  stdout("Hopper has been uninstalled.");

  for (const removedPath of removedPaths) {
    stdout(`  Removed: ${removedPath}`);
  }

  if (!removeOptions.removeDataDir && targets.dataDirExists) {
    stdout(`  Kept Credentials Store: ${targets.dataDir}`);
  }

  if (!removeOptions.removeStateDir && targets.stateDirExists) {
    stdout(
      `  Kept Run Store: ${targets.stateDir} (including preserved worktrees at ${targets.worktreesDir})`
    );
  }
};

const handleUninstallError = (
  error: Error,
  signal: AbortSignal,
  targets: ResolvedUninstallTargets,
  stdout: (line: string) => void,
  stderr: (line: string) => void
): UninstallResult => {
  if (signal.aborted || isPromptCancellationError(error)) {
    stdout("Uninstall cancelled.");

    return { exitCode: EXIT_CANCELLED };
  }

  const errnoCode = getErrnoCodeFromError(error);

  if (errnoCode !== null && PERMISSION_ERROR_CODES.has(errnoCode)) {
    stderr(
      `Permission denied while removing Hopper files. Check permissions on ${targets.resolvedBinaryPath} and its parent directory.`
    );

    return { exitCode: EXIT_FAILURE };
  }

  stderr(`Uninstall failed: ${error.message}`);

  return { exitCode: EXIT_FAILURE };
};

const validateUninstallPreconditions = (
  mode: UninstallMode,
  options: UninstallRunOptions,
  stderr: (line: string) => void
): PreconditionResult => {
  const standalone = options.isStandalone ?? isStandaloneBinary();

  if (!standalone) {
    stderr(
      "Cannot run `hopper uninstall` from a development install. Run `bun unlink --cwd=packages/cli` in the Hopper repo to unlink."
    );

    return { ok: false };
  }

  if (mode.kind === "yes") {
    return { ok: true, plan: { kind: "yes", purge: mode.purge } };
  }

  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY;

  if (!stdinIsTTY) {
    stderr(
      "Cannot prompt for confirmation in a non-interactive terminal. Pass `-y` or `--yes` to confirm uninstall."
    );

    return { ok: false };
  }

  return {
    ok: true,
    plan: { kind: "interactive", purge: mode.purge, prompt: options.prompt },
  };
};

export const runUninstall = async (
  mode: UninstallMode,
  options: UninstallRunOptions = {}
): Promise<UninstallResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const validation = validateUninstallPreconditions(mode, options, stderr);

  if (!validation.ok) {
    return { exitCode: EXIT_FAILURE };
  }

  const { plan } = validation;
  const targets = resolveUninstallTargets(options);
  const { controller, dispose } = createLinkedAbortController(options.signal);

  try {
    if (controller.signal.aborted) {
      stdout("Uninstall cancelled.");

      return { exitCode: EXIT_CANCELLED };
    }

    printRemovalPlan(targets, plan.purge, stdout);

    let shouldRemoveDataDir = plan.purge;
    let shouldRemoveStateDir = plan.purge;

    if (plan.kind === "interactive") {
      const prompt =
        plan.prompt ?? createInlineTtyPrompts({ signal: controller.signal });

      const decision = await confirmInteractiveUninstall({
        purge: plan.purge,
        targets,
        prompt,
        signal: controller.signal,
      });

      if (decision.status === "cancelled") {
        stdout("Uninstall cancelled.");

        return { exitCode: EXIT_CANCELLED };
      }

      if (decision.status === "declined") {
        stdout("Uninstall cancelled.");

        return { exitCode: EXIT_OK };
      }

      shouldRemoveDataDir = decision.removeDataDir;
      shouldRemoveStateDir = decision.removeStateDir;
    }

    await performRemoval(
      targets,
      {
        removeDataDir: shouldRemoveDataDir,
        removeStateDir: shouldRemoveStateDir,
      },
      stdout
    );

    return { exitCode: EXIT_OK };
  } catch (error) {
    const normalizedError =
      error instanceof Error ? error : new Error(String(error));

    return handleUninstallError(
      normalizedError,
      controller.signal,
      targets,
      stdout,
      stderr
    );
  } finally {
    dispose();
  }
};

export const executeUninstall = async (
  flags: UninstallFlagInput,
  options: UninstallRunOptions = {}
): Promise<UninstallResult> => {
  const mode = parseUninstallMode(flags);

  return await runUninstall(mode, options);
};
