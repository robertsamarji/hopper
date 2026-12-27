import os from "node:os";
import path from "node:path";

import { z } from "zod";

export const HOPPER_GITHUB_REPO = "robertsamarji/hopper";
export const HOPPER_RELEASES_BASE_URL = `https://github.com/${HOPPER_GITHUB_REPO}/releases`;

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_CANCELLED = 130;
export const EXIT_TERMINATED = 143;

export const CI_ENV_VARS = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "TRAVIS",
] as const;

export const isCIEnv = (env: NodeJS.ProcessEnv = process.env): boolean => {
  for (const key of CI_ENV_VARS) {
    const raw = env[key];

    if (raw === undefined) {
      continue;
    }

    const normalized = raw.trim().toLowerCase();

    if (normalized.length > 0 && normalized !== "0" && normalized !== "false") {
      return true;
    }
  }

  return false;
};

let pendingInterruptedExitCode: number | null = null;

export const recordInterruptedExitCode = (exitCode: number): void => {
  if (exitCode === EXIT_CANCELLED || exitCode === EXIT_TERMINATED) {
    pendingInterruptedExitCode = exitCode;
  }
};

export const consumeInterruptedExitCode = (): number | null => {
  const exitCode = pendingInterruptedExitCode;
  pendingInterruptedExitCode = null;

  return exitCode;
};

export const resetInterruptedExitCode = (): void => {
  pendingInterruptedExitCode = null;
};

export const PERMISSION_ERROR_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

export const NodeErrnoSchema = z.object({
  code: z.string(),
});

const BUNFS_PREFIX = "/$bunfs/";

export interface XdgPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface LinkedAbortController {
  controller: AbortController;
  dispose: () => void;
}

export type TerminationSignal = "SIGINT" | "SIGTERM";

export interface SignalEventTarget {
  on: (event: TerminationSignal, listener: () => void) => void;
  off: (event: TerminationSignal, listener: () => void) => void;
}

export interface TwoStageSignalControllerOptions {
  target?: SignalEventTarget;
  rawCtrlCEchoWindowMs?: number;
}

export interface TwoStageSignalController {
  readonly signal: AbortSignal;
  readonly forceKillSignal: AbortSignal;
  readonly terminationSignal: TerminationSignal | null;
  triggerSigint: () => void;
  dispose: () => void;
}

export const isStandaloneBinary = (bunMain: string = Bun.main): boolean =>
  bunMain.startsWith(BUNFS_PREFIX);

const resolveXdgSubdir = (
  envKey: "XDG_CACHE_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME",
  fallbackSegments: readonly string[],
  options: XdgPathOptions = {}
): string => {
  const env = options.env ?? process.env;
  const xdgBase = env[envKey];

  if (xdgBase !== undefined && xdgBase.length > 0 && path.isAbsolute(xdgBase)) {
    return path.join(xdgBase, "hopper");
  }

  const homeDir = options.homeDir ?? os.homedir();

  return path.join(homeDir, ...fallbackSegments, "hopper");
};

export const resolveCacheDir = (options: XdgPathOptions = {}): string =>
  resolveXdgSubdir("XDG_CACHE_HOME", [".cache"], options);

export const resolveDataDir = (options: XdgPathOptions = {}): string =>
  resolveXdgSubdir("XDG_DATA_HOME", [".local", "share"], options);

export const resolveStateDir = (options: XdgPathOptions = {}): string =>
  resolveXdgSubdir("XDG_STATE_HOME", [".local", "state"], options);

export const resolveUpdateCheckCachePath = (
  options: XdgPathOptions = {}
): string => path.join(resolveCacheDir(options), "update-check.json");

export const defaultStdout = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

export const defaultStderr = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

export const createLinkedAbortController = (
  externalSignal?: AbortSignal
): LinkedAbortController => {
  const controller = new AbortController();

  const onAbort = (): void => {
    controller.abort();
  };

  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  process.on("SIGINT", onAbort);

  return {
    controller,
    dispose: () => {
      process.off("SIGINT", onAbort);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
};

export const createTwoStageSignalController = (
  options: TwoStageSignalControllerOptions = {}
): TwoStageSignalController => {
  const target: SignalEventTarget = options.target ?? process;
  const controller = new AbortController();
  const forceKillController = new AbortController();

  const DEFAULT_RAW_CTRL_C_ECHO_WINDOW_MS = 100;

  const rawCtrlCEchoWindowMs =
    options.rawCtrlCEchoWindowMs ??
    (options.target === undefined ? DEFAULT_RAW_CTRL_C_ECHO_WINDOW_MS : 0);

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

    if (sigintCount >= 2 && !forceKillController.signal.aborted) {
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

  target.on("SIGINT", onSigint);
  target.on("SIGTERM", onSigterm);

  return {
    get signal(): AbortSignal {
      return controller.signal;
    },
    get forceKillSignal(): AbortSignal {
      return forceKillController.signal;
    },
    get terminationSignal(): TerminationSignal | null {
      return terminationSignal;
    },
    triggerSigint,
    dispose: () => {
      if (disposed) {
        return;
      }

      disposed = true;
      target.off("SIGINT", onSigint);
      target.off("SIGTERM", onSigterm);
    },
  };
};

export const getErrnoCodeFromError = (error: Error): string | null => {
  const directErrno = NodeErrnoSchema.safeParse(error);

  if (directErrno.success) {
    return directErrno.data.code;
  }

  const causeErrno = NodeErrnoSchema.safeParse(error.cause);

  if (causeErrno.success) {
    return causeErrno.data.code;
  }

  return null;
};
