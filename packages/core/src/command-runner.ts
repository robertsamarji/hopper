import { spawn } from "node:child_process";

import { buildGitHubChildEnv, redactSensitiveTokens } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";

export const DEFAULT_COMMAND_KILL_GRACE_PERIOD_MS = 1000;

export interface ShellCommandProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  killGracePeriodMs: number;
}

export type ShellCommandProcessResult =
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
      status: "error";
      errorMessage: string;
      stdout: string;
      stderr: string;
    };

export type ShellCommandProcessRunner = (
  command: string,
  options: ShellCommandProcessOptions
) => Promise<ShellCommandProcessResult>;

export interface RunShellCommandOptions {
  command: string;
  cwd: string;
  auth: ResolvedGitHubAuth;
  timeoutSeconds: number;
  env?: NodeJS.ProcessEnv;
  killGracePeriodMs?: number;
  runProcess?: ShellCommandProcessRunner;
}

export type CommandExecutionResult =
  | {
      ok: true;
      status: "succeeded";
      command: string;
      exitCode: 0;
      stdout: string;
      stderr: string;
    }
  | {
      ok: false;
      status: "failed";
      command: string;
      exitCode: number | null;
      signal: string | null;
      stdout: string;
      stderr: string;
    }
  | {
      ok: false;
      status: "timed_out";
      command: string;
      timeoutSeconds: number;
      stdout: string;
      stderr: string;
    }
  | {
      ok: false;
      status: "error";
      command: string;
      errorMessage: string;
      stdout: string;
      stderr: string;
    };

const getKnownToken = (auth: ResolvedGitHubAuth): string | undefined =>
  auth.kind === "token" ? auth.token : undefined;

const isProcessGroupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);

    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const killProcessGroup = (pid: number, signal: NodeJS.Signals): void => {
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

export const defaultShellCommandProcessRunner: ShellCommandProcessRunner =
  async (
    command,
    { cwd, env, timeoutMs, killGracePeriodMs }
  ): Promise<ShellCommandProcessResult> => {
    const { promise, resolve } =
      Promise.withResolvers<ShellCommandProcessResult>();

    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");

    child.stdout.on("data", (chunk: string) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: string) => {
      stderrChunks.push(chunk);
    });

    let settled = false;
    let timedOut = false;
    let closedResult: { stdout: string; stderr: string } | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);

      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const finish = (result: ShellCommandProcessResult): void => {
      if (settled) {
        return;
      }

      settled = true;
      cleanupTimers();
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) {
        return;
      }

      timedOut = true;

      if (child.pid !== undefined) {
        const pgid = child.pid;
        killProcessGroup(pgid, "SIGTERM");

        killTimer = setTimeout(() => {
          killTimer = null;

          if (settled) {
            return;
          }

          killProcessGroup(pgid, "SIGKILL");

          if (closedResult !== null) {
            finish({
              status: "timed_out",
              stdout: closedResult.stdout,
              stderr: closedResult.stderr,
            });
          }
        }, killGracePeriodMs);
      }
    }, timeoutMs);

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

      if (timedOut) {
        if (
          killTimer !== null &&
          child.pid !== undefined &&
          isProcessGroupAlive(child.pid)
        ) {
          closedResult = { stdout, stderr };

          return;
        }

        finish({ status: "timed_out", stdout, stderr });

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

export const runShellCommand = async (
  options: RunShellCommandOptions
): Promise<CommandExecutionResult> => {
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);
  const knownToken = getKnownToken(options.auth);
  const runProcess = options.runProcess ?? defaultShellCommandProcessRunner;

  const killGracePeriodMs =
    options.killGracePeriodMs ?? DEFAULT_COMMAND_KILL_GRACE_PERIOD_MS;

  let processResult: ShellCommandProcessResult;

  try {
    processResult = await runProcess(options.command, {
      cwd: options.cwd,
      env,
      timeoutMs: options.timeoutSeconds * 1000,
      killGracePeriodMs,
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      status: "error",
      command: options.command,
      errorMessage: redactSensitiveTokens(rawMessage, knownToken),
      stdout: "",
      stderr: "",
    };
  }

  const redactedStdout = redactSensitiveTokens(
    processResult.stdout,
    knownToken
  );

  const redactedStderr = redactSensitiveTokens(
    processResult.stderr,
    knownToken
  );

  if (processResult.status === "exited") {
    if (processResult.exitCode === 0) {
      return {
        ok: true,
        status: "succeeded",
        command: options.command,
        exitCode: 0,
        stdout: redactedStdout,
        stderr: redactedStderr,
      };
    }

    return {
      ok: false,
      status: "failed",
      command: options.command,
      exitCode: processResult.exitCode,
      signal: null,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  if (processResult.status === "signaled") {
    return {
      ok: false,
      status: "failed",
      command: options.command,
      exitCode: null,
      signal: processResult.signal,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  if (processResult.status === "timed_out") {
    return {
      ok: false,
      status: "timed_out",
      command: options.command,
      timeoutSeconds: options.timeoutSeconds,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  return {
    ok: false,
    status: "error",
    command: options.command,
    errorMessage: redactSensitiveTokens(processResult.errorMessage, knownToken),
    stdout: redactedStdout,
    stderr: redactedStderr,
  };
};

export const truncateOutputTail = (
  text: string,
  maxOutputChars: number
): string => {
  if (text.length <= maxOutputChars) {
    return text;
  }

  const truncatedChars = text.length - maxOutputChars;

  return `[... truncated ${truncatedChars} chars ...]\n${text.slice(-maxOutputChars)}`;
};

const escapeXmlAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const formatOutputStreamXml = (
  tagName: "stdout" | "stderr",
  content: string,
  maxOutputChars: number
): string => {
  if (content.length === 0) {
    return `<${tagName} />`;
  }

  const truncated = truncateOutputTail(content, maxOutputChars);

  return `<${tagName}>\n${truncated}\n</${tagName}>`;
};

export const formatTriggerCommandXml = (
  result: CommandExecutionResult,
  maxOutputChars: number
): string => {
  const attributes = [`status="${result.status}"`];

  if (result.status === "succeeded") {
    attributes.push('exit-code="0"');
  } else if (result.status === "failed") {
    if (result.exitCode !== null) {
      attributes.push(`exit-code="${result.exitCode}"`);
    }

    if (result.signal !== null) {
      attributes.push(`signal="${escapeXmlAttribute(result.signal)}"`);
    }
  } else if (result.status === "timed_out") {
    attributes.push(`timeout-seconds="${result.timeoutSeconds}"`);
  }

  const lines = [
    `<hopper-trigger-command ${attributes.join(" ")}>`,
    `<command>${result.command}</command>`,
  ];

  if (result.status === "error") {
    lines.push(`<error>${result.errorMessage}</error>`);
  }

  lines.push(
    formatOutputStreamXml("stdout", result.stdout, maxOutputChars),
    formatOutputStreamXml("stderr", result.stderr, maxOutputChars),
    "</hopper-trigger-command>"
  );

  return lines.join("\n");
};
