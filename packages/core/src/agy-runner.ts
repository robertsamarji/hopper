import { z } from "zod";

import type { AgyProcessResult } from "./external-cli.ts";
import { buildGitHubChildEnv, redactSensitiveTokens } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { PromptPermissions } from "./hopper-config-schema.ts";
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

const AgyJsonOutputSchema = z.object({
  conversation_id: z.string().optional(),
  status: z.string(),
  response: z.string().optional(),
  error: z.string().optional(),
  finished_reason: z.string().optional(),
  duration_seconds: z.number().optional(),
  num_turns: z.number().optional(),
});

type AgyJsonOutput = z.infer<typeof AgyJsonOutputSchema>;

export interface AgyPromptProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
}

export type AgyPromptProcessRunner = (
  args: string[],
  options: AgyPromptProcessOptions
) => Promise<AgyProcessResult>;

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
  | "empty-response";

export interface AgyPromptTurnFailure {
  ok: false;
  kind: AgyPromptTurnFailureKind;
  message: string;
  exitCode: number | null;
  status: string | null;
  finishedReason: string | null;
  agyError: AgyStructuredError | null;
  stdout: string;
  stderr: string;
}

export type AgyPromptTurnResult = AgyPromptTurnSuccess | AgyPromptTurnFailure;

const PERMISSIONS_FLAGS: Record<PromptPermissions, readonly string[]> = {
  plan: ["--mode", "plan"],
  "accept-edits": ["--mode", "accept-edits"],
  auto: ["--mode", "auto"],
  "dangerously-skip": ["--dangerously-skip-permissions"],
};

export const mapPermissionsToAgyFlags = (
  permissions: PromptPermissions
): string[] => [...PERMISSIONS_FLAGS[permissions]];

export const buildAgyPromptArgs = (
  options: BuildAgyPromptArgsOptions
): string[] => {
  const args = [
    "agy",
    "--input-format",
    "text",
    "--output-format",
    "json",
    "--disable-slash-commands",
    "--model",
    options.model,
    "--print-timeout",
    `${options.timeoutSeconds}s`,
    ...mapPermissionsToAgyFlags(options.permissions),
  ];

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
  { cwd, env, stdin }
): Promise<AgyProcessResult> => {
  const proc = Bun.spawn(args, {
    cwd,
    env,
    stdin: new Response(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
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
  redactedStderr: string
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

  if (agyError !== null) {
    details.push(`AGY_ERROR (${formatAgyErrorSummary(agyError)})`);
  } else if (
    parsedOutput?.error !== undefined &&
    parsedOutput.error.trim().length > 0
  ) {
    details.push(parsedOutput.error.trim());
  } else if (redactedStderr.trim().length > 0) {
    details.push(redactedStderr.trim());
  }

  if (details.length === 0) {
    return "`agy` prompt turn failed.";
  }

  return `\`agy\` prompt turn failed: ${details.join("; ")}.`;
};

const getKnownToken = (auth: ResolvedGitHubAuth): string | undefined =>
  auth.kind === "token" ? auth.token : undefined;

const evaluateParsedAgyOutput = (
  exitCode: number,
  output: AgyJsonOutput,
  agyError: AgyStructuredError | null,
  stdout: string,
  redactedStderr: string
): AgyPromptTurnResult => {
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
        redactedStderr
      ),
      exitCode,
      status: output.status,
      finishedReason: output.finished_reason ?? null,
      agyError,
      stdout,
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
      stdout,
      stderr: redactedStderr,
    };
  }

  const successResult: AgyPromptTurnSuccess = {
    ok: true,
    conversationId,
    response: output.response ?? "",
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

export const runAgyPromptTurn = async (
  options: RunAgyPromptTurnOptions
): Promise<AgyPromptTurnResult> => {
  const args = buildAgyPromptArgs(options);
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);
  const runProcess = options.runProcess ?? defaultAgyPromptProcessRunner;
  const knownToken = getKnownToken(options.auth);

  let processResult: AgyProcessResult;

  try {
    processResult = await runProcess(args, {
      cwd: options.cwd,
      env,
      stdin: options.stdin,
    });
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);
    const detail = redactSensitiveTokens(rawDetail, knownToken);

    return {
      ok: false,
      kind: "spawn-error",
      message: `Failed to execute \`agy\`: ${detail}`,
      exitCode: null,
      status: null,
      finishedReason: null,
      agyError: null,
      stdout: "",
      stderr: "",
    };
  }

  const redactedStderr = redactSensitiveTokens(
    processResult.stderr,
    knownToken
  );

  const agyError = parseAgyErrorFromStderr(redactedStderr);
  const parsedOutput = tryParseAgyJsonOutput(processResult.stdout);

  if (processResult.exitCode === 0 && redactedStderr.trim().length > 0) {
    options.onStderr?.(redactedStderr);
  }

  if (!parsedOutput.ok) {
    if (processResult.exitCode !== 0) {
      return {
        ok: false,
        kind: "agy-error",
        message: buildAgyFailureMessage(
          processResult.exitCode,
          null,
          agyError,
          redactedStderr
        ),
        exitCode: processResult.exitCode,
        status: null,
        finishedReason: null,
        agyError,
        stdout: processResult.stdout,
        stderr: redactedStderr,
      };
    }

    return {
      ok: false,
      kind: "malformed-json",
      message:
        agyError === null
          ? parsedOutput.reason
          : `${parsedOutput.reason} AGY_ERROR (${formatAgyErrorSummary(agyError)}).`,
      exitCode: processResult.exitCode,
      status: null,
      finishedReason: null,
      agyError,
      stdout: processResult.stdout,
      stderr: redactedStderr,
    };
  }

  return evaluateParsedAgyOutput(
    processResult.exitCode,
    parsedOutput.data,
    agyError,
    processResult.stdout,
    redactedStderr
  );
};

export const runAgySummarizationTurn = async (
  options: RunAgySummarizationTurnOptions
): Promise<AgyPromptTurnResult> => {
  const result = await runAgyPromptTurn({
    model: options.model,
    permissions: "plan",
    timeoutSeconds: options.timeoutSeconds,
    conversationId: options.conversationId,
    stdin: HOPPER_STEP_SUMMARIZATION_PROMPT,
    cwd: options.cwd,
    auth: options.auth,
    env: options.env,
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
      stdout: "",
      stderr: result.stderr,
    };
  }

  return {
    ...result,
    response: trimmedResponse,
  };
};
