import { z } from "zod";

import type { AgyProcessResult } from "./external-cli.ts";
import { buildGitHubChildEnv } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { PromptPermissions } from "./hopper-config-schema.ts";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  isAnySignalAborted,
  runDetachedProcess,
} from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import type { SecretRedactor } from "./redaction.ts";
import { HOPPER_STEP_SUMMARIZATION_PROMPT } from "./run-context.ts";

const LINE_SPLIT_PATTERN = /\r?\n/u;
const AGY_ERROR_PREFIX = "AGY_ERROR:";

const AgyStructuredErrorSchema = z.looseObject({
  short_error: z.string().optional(),
  status: z.string().optional(),
  reason: z.string().optional(),
  error_code: z.number().optional(),
  code_kind: z.string().optional(),
  retryable: z.boolean().optional(),
  error_id: z.string().optional(),
});

export type AgyStructuredError = z.infer<typeof AgyStructuredErrorSchema>;

export const AgyDeniedActionSchema = z.looseObject({
  action: z.string().optional(),
  display_name: z.string().optional(),
});

export type AgyDeniedAction = z.infer<typeof AgyDeniedActionSchema>;

const AgyJsonOutputSchema = z.object({
  conversation_id: z.string().optional(),
  status: z.string(),
  response: z.string().optional(),
  error: z.string().optional(),
  finished_reason: z.string().optional(),
  duration_seconds: z.number().optional(),
  num_turns: z.number().optional(),
  denied_actions: z
    .array(AgyDeniedActionSchema)
    .nullish()
    .transform((value) => value ?? []),
});

type AgyJsonOutput = z.infer<typeof AgyJsonOutputSchema>;

export interface AgyPromptProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
}

export type AgyPromptProcessResult =
  | AgyProcessResult
  | {
      interrupted: true;
      exitCode: number | null;
      stdout: string;
      stderr: string;
    };

export type AgyPromptProcessRunner = (
  args: string[],
  options: AgyPromptProcessOptions
) => Promise<AgyPromptProcessResult>;

export interface BuildAgyPromptArgsOptions {
  model: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  conversationId?: string;
}

export interface RunAgyPromptTurnOptions extends BuildAgyPromptArgsOptions {
  stdin: string;
  cwd: string;
  auth: ResolvedGitHubAuth;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
  redactor?: SecretRedactor;
  runProcess?: AgyPromptProcessRunner;
  onStderr?: (stderr: string) => void;
}

export interface RunAgySummarizationTurnOptions {
  conversationId: string;
  model: string;
  timeoutSeconds: number;
  cwd: string;
  auth: ResolvedGitHubAuth;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
  redactor?: SecretRedactor;
  runProcess?: AgyPromptProcessRunner;
  onStderr?: (stderr: string) => void;
}

export interface AgyPromptTurnSuccess {
  ok: true;
  conversationId: string;
  response: string;
  stderr: string;
  durationSeconds?: number;
  numTurns?: number;
}

export type AgyPromptTurnFailureKind =
  | "spawn-error"
  | "malformed-json"
  | "agy-error"
  | "permission-denied"
  | "empty-response"
  | "interrupted"
  | "unattended-agent-question"
  | "timeout";

export interface AgyPromptTurnFailure {
  ok: false;
  kind: AgyPromptTurnFailureKind;
  message: string;
  exitCode: number | null;
  status: string | null;
  finishedReason: string | null;
  agyError: AgyStructuredError | null;
  deniedActions: AgyDeniedAction[];
  stdout: string;
  stderr: string;
}

export type AgyPromptTurnResult = AgyPromptTurnSuccess | AgyPromptTurnFailure;

interface PermissionAgyPolicy {
  readonly flags: readonly string[];
  readonly disableSlashCommands: boolean;
}

const PERMISSIONS_POLICY: Record<PromptPermissions, PermissionAgyPolicy> = {
  plan: { flags: ["--mode", "plan"], disableSlashCommands: false },
  "accept-edits": {
    flags: ["--mode", "accept-edits"],
    disableSlashCommands: true,
  },
  auto: { flags: ["--mode", "auto"], disableSlashCommands: true },
  "dangerously-skip": {
    flags: ["--dangerously-skip-permissions"],
    disableSlashCommands: true,
  },
};

export const mapPermissionsToAgyFlags = (
  permissions: PromptPermissions
): string[] => [...PERMISSIONS_POLICY[permissions].flags];

export const buildAgyPromptArgs = (
  options: BuildAgyPromptArgsOptions
): string[] => {
  const policy = PERMISSIONS_POLICY[options.permissions];
  const args = ["agy", "--input-format", "text", "--output-format", "json"];

  if (policy.disableSlashCommands) {
    args.push("--disable-slash-commands");
  }

  args.push(
    "--model",
    options.model,
    "--print-timeout",
    `${options.timeoutSeconds}s`,
    ...policy.flags
  );

  if (options.conversationId !== undefined) {
    args.push("--conversation", options.conversationId);
  }

  return args;
};

export const parseAgyErrorFromStderr = (
  stderr: string
): AgyStructuredError | null => {
  let latest: AgyStructuredError | null = null;

  for (const line of stderr.split(LINE_SPLIT_PATTERN)) {
    const trimmed = line.trim();

    if (!trimmed.startsWith(AGY_ERROR_PREFIX)) {
      continue;
    }

    const rawJson = trimmed.slice(AGY_ERROR_PREFIX.length).trim();

    if (rawJson.length === 0) {
      continue;
    }

    try {
      const parsed: unknown = JSON.parse(rawJson);
      const validated = AgyStructuredErrorSchema.safeParse(parsed);

      if (validated.success) {
        latest = validated.data;
      }
    } catch {
      // Ignore unparseable AGY_ERROR lines and keep scanning.
    }
  }

  return latest;
};

export const defaultAgyPromptProcessRunner: AgyPromptProcessRunner = async (
  args,
  { cwd, env, stdin, signal, forceKillSignal, cancelGracePeriodMs }
): Promise<AgyPromptProcessResult> => {
  const [command, ...commandArgs] = args;

  if (command === undefined) {
    throw new Error("`agy` process command args must not be empty.");
  }

  const result = await runDetachedProcess({
    command,
    args: commandArgs,
    cwd,
    env,
    stdin,
    signal,
    forceKillSignal,
    cancelGracePeriodMs: cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS,
  });

  if (result.status === "interrupted") {
    return {
      interrupted: true,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  if (result.status === "error") {
    throw new Error(result.errorMessage);
  }

  if (result.status === "signaled") {
    return {
      exitCode: 1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  if (result.status === "timed_out") {
    return {
      exitCode: 1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

const tryParseAgyJsonOutput = (
  stdout: string
): { ok: true; data: AgyJsonOutput } | { ok: false; reason: string } => {
  const trimmed = stdout.trim();

  if (trimmed.length === 0) {
    return {
      ok: false,
      reason: "`agy` produced empty stdout instead of a JSON result object.",
    };
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      reason: "`agy` stdout was not valid JSON.",
    };
  }

  const validated = AgyJsonOutputSchema.safeParse(parsedJson);

  if (!validated.success) {
    return {
      ok: false,
      reason: "`agy` JSON output did not match the expected result schema.",
    };
  }

  return { ok: true, data: validated.data };
};

const JsonStringSchema = z.string();
const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

type AgyJsonValue = z.infer<typeof JsonValueSchema>;

type AgyJsonObject = Record<string, AgyJsonValue>;

const redactJsonValue = (
  value: AgyJsonValue,
  redactor: SecretRedactor
): AgyJsonValue => {
  const stringResult = JsonStringSchema.safeParse(value);

  if (stringResult.success) {
    return redactor.redact(stringResult.data);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, redactor));
  }

  const objectResult = JsonObjectSchema.safeParse(value);

  if (objectResult.success) {
    const redacted: AgyJsonObject = {};

    for (const [key, entryValue] of Object.entries(objectResult.data)) {
      redacted[key] = redactJsonValue(entryValue, redactor);
    }

    return redacted;
  }

  return value;
};

const redactDeniedAction = (
  entry: AgyDeniedAction,
  redactor: SecretRedactor
): AgyDeniedAction => {
  const parsed = JsonObjectSchema.safeParse(entry);

  if (!parsed.success) {
    return entry;
  }

  return AgyDeniedActionSchema.parse(redactJsonValue(parsed.data, redactor));
};

const formatSingleDeniedAction = (entry: AgyDeniedAction): string => {
  const action = entry.action?.trim() ?? "";
  const displayName = entry.display_name?.trim() ?? "";

  if (action.length > 0 && displayName.length > 0) {
    return `${action} (${displayName})`;
  }

  if (action.length > 0) {
    return action;
  }

  if (displayName.length > 0) {
    return displayName;
  }

  return JSON.stringify(entry);
};

export const formatDeniedActionsSummary = (
  deniedActions: readonly AgyDeniedAction[]
): string => {
  const counts = new Map<string, number>();

  for (const entry of deniedActions) {
    const label = formatSingleDeniedAction(entry);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const parts: string[] = [];

  for (const [label, count] of counts) {
    parts.push(count > 1 ? `${label} ×${count}` : label);
  }

  return parts.join(", ");
};

const buildPermissionRemediationHint = (
  permissions: PromptPermissions
): string => {
  if (permissions === "plan" || permissions === "accept-edits") {
    return 'Switch this step\'s `permissions` to `"auto"` (or `"dangerously-skip"`) in Hopper Config, or add `permissions.allow` rules in `agy` settings.';
  }

  if (permissions === "auto") {
    return 'Add `permissions.allow` rules in `agy` settings, verify whether your account supports `agy --mode auto` (Workspace/Enterprise accounts may fall back to `request-review`), or switch this step\'s `permissions` to `"dangerously-skip"`.';
  }

  return "Check explicit `permissions.deny` rules in `agy` settings.";
};

export const buildPermissionDeniedMessage = (
  permissions: PromptPermissions,
  deniedActions: readonly AgyDeniedAction[],
  redactor: SecretRedactor
): string => {
  const summary = formatDeniedActionsSummary(deniedActions);
  const hint = buildPermissionRemediationHint(permissions);

  return redactor.redact(
    `\`agy\` prompt turn denied actions under \`permissions: "${permissions}"\`: ${summary}. ${hint}`
  );
};

const formatAgyErrorSummary = (agyError: AgyStructuredError): string => {
  const parts: string[] = [];

  if (agyError.status !== undefined) {
    parts.push(agyError.status);
  }

  if (agyError.reason !== undefined && agyError.reason !== agyError.status) {
    parts.push(`reason=${agyError.reason}`);
  }

  if (agyError.short_error !== undefined) {
    parts.push(agyError.short_error);
  }

  return parts.length > 0 ? parts.join(": ") : JSON.stringify(agyError);
};

const buildAgyFailureMessage = (
  exitCode: number,
  parsedOutput: AgyJsonOutput | null,
  agyError: AgyStructuredError | null,
  deniedActions: readonly AgyDeniedAction[],
  redactedStderr: string,
  redactor: SecretRedactor
): string => {
  const details: string[] = [];

  if (exitCode !== 0) {
    details.push(`exited with code ${exitCode}`);
  }

  if (parsedOutput !== null && parsedOutput.status !== "SUCCESS") {
    details.push(`status=${parsedOutput.status}`);
  }

  if (parsedOutput?.finished_reason !== undefined) {
    details.push(`finished_reason=${parsedOutput.finished_reason}`);
  }

  if (deniedActions.length > 0) {
    details.push(`denied_actions=${formatDeniedActionsSummary(deniedActions)}`);
  }

  if (agyError !== null) {
    details.push(`AGY_ERROR (${formatAgyErrorSummary(agyError)})`);
  } else if (
    parsedOutput?.error !== undefined &&
    parsedOutput.error.trim().length > 0
  ) {
    details.push(redactor.redact(parsedOutput.error.trim()));
  } else if (redactedStderr.trim().length > 0) {
    details.push(redactedStderr.trim());
  }

  if (details.length === 0) {
    return "`agy` prompt turn failed.";
  }

  return redactor.redact(`\`agy\` prompt turn failed: ${details.join("; ")}.`);
};

const evaluateParsedAgyOutput = (
  exitCode: number,
  output: AgyJsonOutput,
  permissions: PromptPermissions,
  agyError: AgyStructuredError | null,
  redactedStdout: string,
  redactedStderr: string,
  redactor: SecretRedactor
): AgyPromptTurnResult => {
  const deniedActions = output.denied_actions.map((entry) =>
    redactDeniedAction(entry, redactor)
  );

  const isSuccess =
    exitCode === 0 &&
    output.status === "SUCCESS" &&
    output.finished_reason === undefined;

  if (!isSuccess) {
    return {
      ok: false,
      kind: "agy-error",
      message: buildAgyFailureMessage(
        exitCode,
        output,
        agyError,
        deniedActions,
        redactedStderr,
        redactor
      ),
      exitCode,
      status: output.status,
      finishedReason: output.finished_reason ?? null,
      agyError,
      deniedActions,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  if (deniedActions.length > 0) {
    return {
      ok: false,
      kind: "permission-denied",
      message: buildPermissionDeniedMessage(
        permissions,
        deniedActions,
        redactor
      ),
      exitCode: 0,
      status: output.status,
      finishedReason: null,
      agyError,
      deniedActions,
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  const conversationId = output.conversation_id?.trim() ?? "";

  if (conversationId.length === 0) {
    return {
      ok: false,
      kind: "malformed-json",
      message: "`agy` JSON output succeeded without a valid `conversation_id`.",
      exitCode,
      status: output.status,
      finishedReason: null,
      agyError,
      deniedActions: [],
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  const successResult: AgyPromptTurnSuccess = {
    ok: true,
    conversationId,
    response: redactor.redact(output.response ?? ""),
    stderr: redactedStderr,
  };

  if (output.duration_seconds !== undefined) {
    successResult.durationSeconds = output.duration_seconds;
  }

  if (output.num_turns !== undefined) {
    successResult.numTurns = output.num_turns;
  }

  return successResult;
};

const isAgyProcessInterrupted = (
  processResult: AgyPromptProcessResult,
  options: RunAgyPromptTurnOptions
): boolean =>
  ("interrupted" in processResult && processResult.interrupted) ||
  isAnySignalAborted(options.signal, options.forceKillSignal);

const evaluateAgyProcessResult = (
  processResult: AgyPromptProcessResult,
  options: RunAgyPromptTurnOptions,
  redactor: SecretRedactor
): AgyPromptTurnResult => {
  const redactedStderr = redactor.redact(processResult.stderr);
  const redactedStdout = redactor.redact(processResult.stdout);
  const agyError = parseAgyErrorFromStderr(redactedStderr);

  if (isAgyProcessInterrupted(processResult, options)) {
    return {
      ok: false,
      kind: "interrupted",
      message: "`agy` prompt turn was interrupted.",
      exitCode: processResult.exitCode,
      status: null,
      finishedReason: null,
      agyError,
      deniedActions: [],
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  const exitCode = processResult.exitCode ?? 1;
  const parsedOutput = tryParseAgyJsonOutput(processResult.stdout);

  if (exitCode === 0 && redactedStderr.trim().length > 0) {
    options.onStderr?.(redactedStderr);
  }

  if (!parsedOutput.ok) {
    if (exitCode !== 0) {
      return {
        ok: false,
        kind: "agy-error",
        message: buildAgyFailureMessage(
          exitCode,
          null,
          agyError,
          [],
          redactedStderr,
          redactor
        ),
        exitCode,
        status: null,
        finishedReason: null,
        agyError,
        deniedActions: [],
        stdout: redactedStdout,
        stderr: redactedStderr,
      };
    }

    return {
      ok: false,
      kind: "malformed-json",
      message:
        agyError === null
          ? parsedOutput.reason
          : redactor.redact(
              `${parsedOutput.reason} AGY_ERROR (${formatAgyErrorSummary(agyError)}).`
            ),
      exitCode,
      status: null,
      finishedReason: null,
      agyError,
      deniedActions: [],
      stdout: redactedStdout,
      stderr: redactedStderr,
    };
  }

  return evaluateParsedAgyOutput(
    exitCode,
    parsedOutput.data,
    options.permissions,
    agyError,
    redactedStdout,
    redactedStderr,
    redactor
  );
};

export const runAgyPromptTurn = async (
  options: RunAgyPromptTurnOptions
): Promise<AgyPromptTurnResult> => {
  const args = buildAgyPromptArgs(options);
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);
  const runProcess = options.runProcess ?? defaultAgyPromptProcessRunner;

  const redactor =
    options.redactor ?? createFallbackSecretRedactor(options.auth, options.env);

  const cancelGracePeriodMs =
    options.cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS;

  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return {
      ok: false,
      kind: "interrupted",
      message: "`agy` prompt turn was interrupted.",
      exitCode: null,
      status: null,
      finishedReason: null,
      agyError: null,
      deniedActions: [],
      stdout: "",
      stderr: "",
    };
  }

  let processResult: AgyPromptProcessResult;

  try {
    processResult = await runProcess(args, {
      cwd: options.cwd,
      env,
      stdin: options.stdin,
      signal: options.signal,
      forceKillSignal: options.forceKillSignal,
      cancelGracePeriodMs,
    });
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);
    const detail = redactor.redact(rawDetail);

    return {
      ok: false,
      kind: "spawn-error",
      message: `Failed to execute \`agy\`: ${detail}`,
      exitCode: null,
      status: null,
      finishedReason: null,
      agyError: null,
      deniedActions: [],
      stdout: "",
      stderr: "",
    };
  }

  return evaluateAgyProcessResult(processResult, options, redactor);
};

export const runAgySummarizationTurn = async (
  options: RunAgySummarizationTurnOptions
): Promise<AgyPromptTurnResult> => {
  const result = await runAgyPromptTurn({
    model: options.model,
    permissions: "auto",
    timeoutSeconds: options.timeoutSeconds,
    conversationId: options.conversationId,
    stdin: HOPPER_STEP_SUMMARIZATION_PROMPT,
    cwd: options.cwd,
    auth: options.auth,
    env: options.env,
    signal: options.signal,
    forceKillSignal: options.forceKillSignal,
    cancelGracePeriodMs: options.cancelGracePeriodMs,
    redactor: options.redactor,
    runProcess: options.runProcess,
    onStderr: options.onStderr,
  });

  if (!result.ok) {
    return result;
  }

  const trimmedResponse = result.response.trim();

  if (trimmedResponse.length === 0) {
    return {
      ok: false,
      kind: "empty-response",
      message: "`agy` summarization turn succeeded with an empty response.",
      exitCode: 0,
      status: "SUCCESS",
      finishedReason: null,
      agyError: null,
      deniedActions: [],
      stdout: "",
      stderr: result.stderr,
    };
  }

  return {
    ...result,
    response: trimmedResponse,
  };
};
