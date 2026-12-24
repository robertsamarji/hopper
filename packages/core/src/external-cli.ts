import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  AbortableProcessInterruptedError,
  isAnySignalAborted,
  runAbortableProcessOrThrow,
} from "./process-group.ts";

export const DEFAULT_AGY_TIMEOUT_MS = 15_000;

const AGY_INSTALL_COMMAND =
  "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const AGY_PATH_HINT = 'export PATH="$HOME/.local/bin:$PATH"';
const AGY_UPGRADE_HINT = `agy >= 1.5.28 is required. Upgrade with: ${AGY_INSTALL_COMMAND}`;

const OUTDATED_AGY_PATTERN =
  /unknown (?:command|flag|option)|unrecognized (?:command|flag|option|argument)|unexpected argument|invalid (?:flag|option)/iu;

export type BinaryLookup = (command: string) => string | null;

export type FileExistsCheck = (filePath: string) => Promise<boolean>;

export interface AgyProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AgyProcessOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type AgyProcessRunner = (
  args: string[],
  options: AgyProcessOptions
) => Promise<AgyProcessResult>;

export type GhCliStatus =
  | { status: "installed"; path: string }
  | { status: "missing"; installHint: string };

export type AgyCliStatus =
  | { status: "installed"; path: string }
  | { status: "off-path"; detectedPath: string; pathHint: string }
  | { status: "missing"; installHint: string };

export interface ExternalCliDetectionResult {
  gh: GhCliStatus;
  agy: AgyCliStatus;
}

export type AgyAuthStatus =
  | { status: "authenticated"; detail: string }
  | { status: "unauthenticated"; detail: string }
  | { status: "outdated"; detail: string; upgradeHint: string }
  | { status: "interrupted" }
  | { status: "error"; detail: string };

export interface DetectGhCliOptions {
  which?: BinaryLookup;
  platform?: NodeJS.Platform;
}

export interface DetectAgyCliOptions {
  which?: BinaryLookup;
  homeDir?: string;
  fileExists?: FileExistsCheck;
}

export interface DetectExternalClisOptions
  extends DetectGhCliOptions, DetectAgyCliOptions {}

export interface CheckAgyAuthStatusOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  runProcess?: AgyProcessRunner;
}

const defaultBinaryLookup: BinaryLookup = (command) => Bun.which(command);

const defaultFileExists: FileExistsCheck = async (filePath) => {
  try {
    const fileStats = await stat(filePath);

    return fileStats.isFile();
  } catch {
    return false;
  }
};

export const defaultAgyProcessRunner: AgyProcessRunner = async (
  args,
  { env, timeoutMs, signal }
): Promise<AgyProcessResult> =>
  await runAbortableProcessOrThrow({
    args,
    env,
    timeoutMs,
    signal,
  });

const getGhInstallHint = (platform: NodeJS.Platform): string => {
  if (platform === "darwin") {
    return "Install with `brew install gh` or see https://cli.github.com";
  }

  if (platform === "linux") {
    return "Install instructions: https://github.com/cli/cli/blob/trunk/docs/install_linux.md";
  }

  return "Install instructions: https://cli.github.com";
};

export const detectGhCli = (options: DetectGhCliOptions = {}): GhCliStatus => {
  const which = options.which ?? defaultBinaryLookup;
  const platform = options.platform ?? process.platform;
  const resolved = which("gh");

  if (resolved !== null) {
    return { status: "installed", path: resolved };
  }

  return {
    status: "missing",
    installHint: getGhInstallHint(platform),
  };
};

export const detectAgyCli = async (
  options: DetectAgyCliOptions = {}
): Promise<AgyCliStatus> => {
  const which = options.which ?? defaultBinaryLookup;
  const resolved = which("agy");

  if (resolved !== null) {
    return { status: "installed", path: resolved };
  }

  const homeDir = options.homeDir ?? os.homedir();
  const fileExists = options.fileExists ?? defaultFileExists;
  const localBinPath = path.join(homeDir, ".local", "bin", "agy");

  if (await fileExists(localBinPath)) {
    return {
      status: "off-path",
      detectedPath: localBinPath,
      pathHint: `Add to PATH with: ${AGY_PATH_HINT}`,
    };
  }

  return {
    status: "missing",
    installHint: `Install with: ${AGY_INSTALL_COMMAND}`,
  };
};

export const detectExternalClis = async (
  options: DetectExternalClisOptions = {}
): Promise<ExternalCliDetectionResult> => {
  const gh = detectGhCli(options);
  const agy = await detectAgyCli(options);

  return { gh, agy };
};

const classifyAgyAuthProcessResult = (
  result: AgyProcessResult
): AgyAuthStatus => {
  const stdoutTrimmed = result.stdout.trim();
  const stderrTrimmed = result.stderr.trim();

  const combined = [stdoutTrimmed, stderrTrimmed]
    .filter((part) => part.length > 0)
    .join("\n");

  if (result.exitCode === 0) {
    return {
      status: "authenticated",
      detail: stdoutTrimmed.length > 0 ? stdoutTrimmed : "Signed in to agy.",
    };
  }

  if (result.exitCode === 2 || OUTDATED_AGY_PATTERN.test(combined)) {
    return {
      status: "outdated",
      detail:
        combined.length > 0
          ? combined
          : "`agy login --status` is not supported by this version of agy.",
      upgradeHint: AGY_UPGRADE_HINT,
    };
  }

  if (result.exitCode === 1) {
    return {
      status: "unauthenticated",
      detail:
        combined.length > 0
          ? combined
          : "Not signed in; run `agy login` to sign in.",
    };
  }

  return {
    status: "error",
    detail:
      combined.length > 0
        ? combined
        : `\`agy login --status\` exited with code ${result.exitCode}.`,
  };
};

export const checkAgyAuthStatus = async (
  options: CheckAgyAuthStatusOptions = {}
): Promise<AgyAuthStatus> => {
  if (isAnySignalAborted(options.signal)) {
    return { status: "interrupted" };
  }

  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;
  const runProcess = options.runProcess ?? defaultAgyProcessRunner;

  let result: AgyProcessResult;

  try {
    result = await runProcess(["agy", "login", "--status"], {
      env,
      timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    if (
      isAnySignalAborted(options.signal) ||
      error instanceof AbortableProcessInterruptedError
    ) {
      return { status: "interrupted" };
    }

    const message = error instanceof Error ? error.message : String(error);

    return {
      status: "error",
      detail: `Failed to run \`agy login --status\`: ${message}`,
    };
  }

  if (isAnySignalAborted(options.signal)) {
    return { status: "interrupted" };
  }

  return classifyAgyAuthProcessResult(result);
};
