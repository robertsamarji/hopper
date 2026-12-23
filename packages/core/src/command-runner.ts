import { buildGitHubChildEnv } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  isAnySignalAborted,
  runDetachedProcess,
} from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import type { SecretRedactor } from "./redaction.ts";

export const DEFAULT_COMMAND_KILL_GRACE_PERIOD_MS = 1000;

export interface ShellCommandProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  killGracePeriodMs: number;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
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
      status: "interrupted";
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
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
  redactor?: SecretRedactor;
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
      status: "interrupted";
      command: string;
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

export const defaultShellCommandProcessRunner: ShellCommandProcessRunner =
  async (
    command,
    {
      cwd,
      env,
      timeoutMs,
      killGracePeriodMs,
      signal,
      forceKillSignal,
      cancelGracePeriodMs,
    }
  ): Promise<ShellCommandProcessResult> => {
    const result = await runDetachedProcess({
      command: "/bin/sh",
      args: ["-c", command],
      cwd,
      env,
      timeoutMs,
      timeoutGracePeriodMs: killGracePeriodMs,
      signal,
      forceKillSignal,
      cancelGracePeriodMs:
        cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS,
    });

    if (result.status === "interrupted") {
      return {
        status: "interrupted",
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }

    return result;
  };

const mapShellCommandProcessResult = (
  processResult: ShellCommandProcessResult,
  options: {
    redactedCommand: string;
    timeoutSeconds: number;
    redactor: SecretRedactor;
    aborted: boolean;
  }
): CommandExecutionResult => {
  const redactedStdout = options.redactor.redact(processResult.stdout);
  const redactedStderr = options.redactor.redact(processResult.stderr);

  if (processResult.status === "interrupted" || options.aborted) {
    return {
      ok: false,
      status: "interrupted",
      command: options.redactedCommand,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  if (processResult.status === "exited") {
    if (processResult.exitCode === 0) {
      return {
        ok: true,
        status: "succeeded",
        command: options.redactedCommand,
        exitCode: 0,
        stdout: redactedStdout,
        stderr: redactedStderr,
      };
    }

    return {
      ok: false,
      status: "failed",
      command: options.redactedCommand,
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
      command: options.redactedCommand,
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
      command: options.redactedCommand,
      timeoutSeconds: options.timeoutSeconds,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  return {
    ok: false,
    status: "error",
    command: options.redactedCommand,
    errorMessage: options.redactor.redact(processResult.errorMessage),
    stdout: redactedStdout,
    stderr: redactedStderr,
  };
};

export const runShellCommand = async (
  options: RunShellCommandOptions
): Promise<CommandExecutionResult> => {
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);

  const redactor =
    options.redactor ?? createFallbackSecretRedactor(options.auth, options.env);

  const redactedCommand = redactor.redact(options.command);
  const runProcess = options.runProcess ?? defaultShellCommandProcessRunner;

  const killGracePeriodMs =
    options.killGracePeriodMs ?? DEFAULT_COMMAND_KILL_GRACE_PERIOD_MS;

  const cancelGracePeriodMs =
    options.cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS;

  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return {
      ok: false,
      status: "interrupted",
      command: redactedCommand,
      stdout: "",
      stderr: "",
    };
  }

  let processResult: ShellCommandProcessResult;

  try {
    processResult = await runProcess(options.command, {
      cwd: options.cwd,
      env,
      timeoutMs: options.timeoutSeconds * 1000,
      killGracePeriodMs,
      signal: options.signal,
      forceKillSignal: options.forceKillSignal,
      cancelGracePeriodMs,
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      status: "error",
      command: redactedCommand,
      errorMessage: redactor.redact(rawMessage),
      stdout: "",
      stderr: "",
    };
  }

  return mapShellCommandProcessResult(processResult, {
    redactedCommand,
    timeoutSeconds: options.timeoutSeconds,
    redactor,
    aborted: isAnySignalAborted(options.signal, options.forceKillSignal),
  });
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
