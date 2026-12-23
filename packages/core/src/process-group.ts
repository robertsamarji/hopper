import { spawn } from "node:child_process";

export const DEFAULT_CANCEL_GRACE_PERIOD_MS = 3000;
export const DEFAULT_TIMEOUT_GRACE_PERIOD_MS = 1000;

export interface RunDetachedProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  timeoutGracePeriodMs?: number;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
}

export type DetachedProcessResult =
  | {
      status: "exited";
      exitCode: number;
      stdout: string;
      stderr: string;
    }
  | {
      status: "signaled";
      signal: string;
      stdout: string;
      stderr: string;
    }
  | {
      status: "timed_out";
      stdout: string;
      stderr: string;
    }
  | {
      status: "interrupted";
      exitCode: number | null;
      stdout: string;
      stderr: string;
    }
  | {
      status: "error";
      errorMessage: string;
      stdout: string;
      stderr: string;
    };

export const isAnySignalAborted = (
  signal?: AbortSignal,
  forceKillSignal?: AbortSignal
): boolean => signal?.aborted === true || forceKillSignal?.aborted === true;

export const isProcessGroupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);

    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

export const killProcessGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return;
    }

    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
};

export const runDetachedProcess = async (
  options: RunDetachedProcessOptions
): Promise<DetachedProcessResult> => {
  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return {
      status: "interrupted",
      exitCode: null,
      stdout: "",
      stderr: "",
    };
  }

  const cancelGracePeriodMs =
    options.cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS;

  const timeoutGracePeriodMs =
    options.timeoutGracePeriodMs ?? DEFAULT_TIMEOUT_GRACE_PERIOD_MS;

  const { promise, resolve } = Promise.withResolvers<DetachedProcessResult>();

  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });

  if (options.stdin !== undefined && child.stdin !== null) {
    child.stdin.on("error", () => {
      // Ignore EPIPE / stream destruction errors when child exits before reading stdin.
    });
    child.stdin.end(options.stdin);
  }

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  child.stdout?.setEncoding("utf-8");
  child.stderr?.setEncoding("utf-8");

  child.stdout?.on("data", (chunk: string) => {
    stdoutChunks.push(chunk);
  });

  child.stderr?.on("data", (chunk: string) => {
    stderrChunks.push(chunk);
  });

  let settled = false;
  let terminationReason: "interrupted" | "timed_out" | null = null;

  let closedState: {
    code: number | null;
    stdout: string;
    stderr: string;
  } | null = null;

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const listenerController = new AbortController();

  const clearTimeoutTimer = (): void => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  const clearKillTimer = (): void => {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const finish = (result: DetachedProcessResult): void => {
    if (settled) {
      return;
    }

    settled = true;
    clearTimeoutTimer();
    clearKillTimer();
    listenerController.abort();
    resolve(result);
  };

  const settleWithTermination = (
    reason: "interrupted" | "timed_out",
    state: { code: number | null; stdout: string; stderr: string }
  ): void => {
    if (reason === "interrupted") {
      finish({
        status: "interrupted",
        exitCode: state.code,
        stdout: state.stdout,
        stderr: state.stderr,
      });

      return;
    }

    finish({
      status: "timed_out",
      stdout: state.stdout,
      stderr: state.stderr,
    });
  };

  const escalateToSigkill = (): void => {
    clearKillTimer();

    if (settled) {
      return;
    }

    if (child.pid !== undefined) {
      killProcessGroup(child.pid, "SIGKILL");
    }

    if (closedState !== null && terminationReason !== null) {
      settleWithTermination(terminationReason, closedState);
    }
  };

  const beginTermination = (
    reason: "interrupted" | "timed_out",
    gracePeriodMs: number
  ): void => {
    if (settled || terminationReason !== null) {
      return;
    }

    terminationReason = reason;
    clearTimeoutTimer();

    if (child.pid === undefined) {
      return;
    }

    if (options.forceKillSignal?.aborted === true) {
      killProcessGroup(child.pid, "SIGKILL");

      return;
    }

    const pgid = child.pid;
    killProcessGroup(pgid, "SIGTERM");

    killTimer = setTimeout(() => {
      killTimer = null;
      escalateToSigkill();
    }, gracePeriodMs);
  };

  const onAbort = (): void => {
    beginTermination("interrupted", cancelGracePeriodMs);
  };

  const onForceKill = (): void => {
    if (settled) {
      return;
    }

    if (terminationReason === null) {
      terminationReason = "interrupted";
      clearTimeoutTimer();
    }

    escalateToSigkill();
  };

  options.signal?.addEventListener("abort", onAbort, {
    once: true,
    signal: listenerController.signal,
  });
  options.forceKillSignal?.addEventListener("abort", onForceKill, {
    once: true,
    signal: listenerController.signal,
  });

  if (options.timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      beginTermination("timed_out", timeoutGracePeriodMs);
    }, options.timeoutMs);
  }

  child.on("error", (error: Error) => {
    finish({
      status: "error",
      errorMessage: error.message,
      stdout: stdoutChunks.join(""),
      stderr: stderrChunks.join(""),
    });
  });

  child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    const stdout = stdoutChunks.join("");
    const stderr = stderrChunks.join("");

    if (terminationReason !== null) {
      if (
        killTimer !== null &&
        child.pid !== undefined &&
        isProcessGroupAlive(child.pid)
      ) {
        closedState = { code, stdout, stderr };

        return;
      }

      settleWithTermination(terminationReason, { code, stdout, stderr });

      return;
    }

    if (signal !== null) {
      finish({ status: "signaled", signal, stdout, stderr });

      return;
    }

    if (code !== null) {
      finish({ status: "exited", exitCode: code, stdout, stderr });

      return;
    }

    finish({
      status: "error",
      errorMessage: "Process closed without an exit code or signal.",
      stdout,
      stderr,
    });
  });

  return await promise;
};
