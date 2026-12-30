import { spawn } from "node:child_process";

export const DEFAULT_CANCEL_GRACE_PERIOD_MS = 3000;
export const DEFAULT_TIMEOUT_GRACE_PERIOD_MS = 1000;
const PROCESS_GROUP_POLL_INTERVAL_MS = 25;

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

export interface RunAbortableProcessOptions {
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  stdin?: string;
  signal?: AbortSignal;
}

export type AbortableProcessResult =
  | {
      status: "completed";
      exitCode: number;
      stdout: string;
      stderr: string;
    }
  | {
      status: "timed_out";
      timeoutMs: number;
    }
  | {
      status: "interrupted";
    };

export class AbortableProcessInterruptedError extends Error {
  constructor() {
    super("Process was interrupted.");
    this.name = "AbortableProcessInterruptedError";
  }
}

export const runAbortableProcess = async (
  options: RunAbortableProcessOptions
): Promise<AbortableProcessResult> => {
  if (isAnySignalAborted(options.signal)) {
    return { status: "interrupted" };
  }

  const proc = Bun.spawn(options.args, {
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : new Response(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });

  let termination: "interrupted" | "timed_out" | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listenerController = new AbortController();

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const onAbort = (): void => {
    if (termination !== null) {
      return;
    }

    termination = "interrupted";
    clearTimer();
    proc.kill();
  };

  options.signal?.addEventListener("abort", onAbort, {
    once: true,
    signal: listenerController.signal,
  });

  timer = setTimeout(() => {
    timer = null;

    if (termination !== null) {
      return;
    }

    termination = "timed_out";
    proc.kill();
  }, options.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (termination === "interrupted" || isAnySignalAborted(options.signal)) {
      return { status: "interrupted" };
    }

    if (termination === "timed_out") {
      return { status: "timed_out", timeoutMs: options.timeoutMs };
    }

    return {
      status: "completed",
      exitCode,
      stdout,
      stderr,
    };
  } finally {
    clearTimer();
    listenerController.abort();
  }
};

export const runAbortableProcessOrThrow = async (
  options: RunAbortableProcessOptions
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const result = await runAbortableProcess(options);

  if (result.status === "interrupted") {
    throw new AbortableProcessInterruptedError();
  }

  if (result.status === "timed_out") {
    throw new Error(`Command timed out after ${result.timeoutMs}ms.`);
  }

  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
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
  let groupPollTimer: ReturnType<typeof setInterval> | null = null;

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

  const clearGroupPollTimer = (): void => {
    if (groupPollTimer !== null) {
      clearInterval(groupPollTimer);
      groupPollTimer = null;
    }
  };

  const finish = (result: DetachedProcessResult): void => {
    if (settled) {
      return;
    }

    settled = true;
    clearTimeoutTimer();
    clearKillTimer();
    clearGroupPollTimer();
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
    clearGroupPollTimer();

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
        const pgid = child.pid;
        closedState = { code, stdout, stderr };

        clearGroupPollTimer();
        groupPollTimer = setInterval(() => {
          if (
            settled ||
            terminationReason === null ||
            closedState === null ||
            isProcessGroupAlive(pgid)
          ) {
            return;
          }

          clearGroupPollTimer();
          settleWithTermination(terminationReason, closedState);
        }, PROCESS_GROUP_POLL_INTERVAL_MS);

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
