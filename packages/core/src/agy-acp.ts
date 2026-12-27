import { spawn } from "node:child_process";

import { z } from "zod";

import {
  buildPermissionDeniedMessage,
  formatDeniedActionsSummary,
  parseAgyErrorFromStderr,
} from "./agy-runner.ts";
import type { AgyDeniedAction, AgyStructuredError } from "./agy-runner.ts";
import {
  isAskQuestionElicitation,
  parseAskQuestionSchema,
} from "./ask-question.ts";
import type {
  AskQuestionWireResponse,
  ParsedAskQuestion,
} from "./ask-question.ts";
import { buildGitHubChildEnv } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { PromptPermissions } from "./hopper-config-schema.ts";
import { createPauseableTimer } from "./pauseable-timer.ts";
import type { PauseableTimerClock } from "./pauseable-timer.ts";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  isAnySignalAborted,
  isProcessGroupAlive,
  killProcessGroup,
} from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import type { SecretRedactor } from "./redaction.ts";

const ACP_PROTOCOL_VERSION = 1;

const ACP_CLIENT_INFO = {
  name: "hopper",
  version: "1.0.0",
} as const;

const JSON_RPC_METHOD_NOT_FOUND = -32_601;

const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
const NonEmptyStringSchema = z.string().trim().min(1);
const NumberIdSchema = z.number();

type JsonObject = z.infer<typeof JsonObjectSchema>;

type SendAcpRequest = (
  method: string,
  params: JsonObject
) => Promise<JsonObject>;

const JsonRpcErrorSchema = z.looseObject({
  code: z.number().optional(),
  message: z.string().optional(),
});

const JsonRpcMessageSchema = z.looseObject({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: JsonObjectSchema.optional(),
  result: JsonObjectSchema.optional(),
  error: JsonRpcErrorSchema.optional(),
});

type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

const PermissionOptionSchema = z.looseObject({
  optionId: z.string().optional(),
  kind: z.string().optional(),
});

const RequestPermissionParamsSchema = z.looseObject({
  toolCall: z
    .looseObject({
      name: z.string().optional(),
      kind: z.string().optional(),
      title: z.string().optional(),
    })
    .optional(),
  options: z.array(PermissionOptionSchema).optional(),
});

const ElicitationCreateParamsSchema = z.looseObject({
  sessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  mode: z.string().optional(),
  message: z.string().optional(),
  requestedSchema: JsonValueSchema.optional(),
});

const ToolCallUpdateSchema = z.looseObject({
  sessionUpdate: z.literal("tool_call"),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
});

const AgentMessageChunkUpdateSchema = z.looseObject({
  sessionUpdate: z.literal("agent_message_chunk"),
  content: z
    .looseObject({
      type: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
});

class JsonRpcMethodError extends Error {
  readonly code: number | null;

  constructor(message: string, code: number | null) {
    super(message);
    this.name = "JsonRpcMethodError";
    this.code = code;
  }
}

export interface AgyAcpProcessSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface AgyAcpProcessHandle {
  pid: number | null;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  onError: (listener: (error: Error) => void) => void;
  onClose: (
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ) => void;
  killGroup: (signal: NodeJS.Signals) => void;
  isGroupAlive: () => boolean;
}

export type AgyAcpProcessSpawner = (
  args: string[],
  options: AgyAcpProcessSpawnOptions
) => AgyAcpProcessHandle;

export interface AgyAcpAgentQuestionRequest {
  id: string | number;
  sessionId: string;
  toolCallId: string | null;
  message: string;
  questions: ParsedAskQuestion[];
  precedingContext: string;
  round: number;
}

export type AgyAcpAgentQuestionDecision =
  | {
      kind: "respond";
      response: AskQuestionWireResponse;
    }
  | {
      kind: "unattended-reject";
      message: string;
    }
  | {
      kind: "cancel";
    };

export interface RunAgyAcpTurnOptions {
  model: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  promptText: string;
  cwd: string;
  auth: ResolvedGitHubAuth;
  conversationId?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
  clock?: PauseableTimerClock;
  redactor?: SecretRedactor;
  onSessionEstablished?: (sessionId: string) => void | Promise<void>;
  onAskQuestion?: (
    request: AgyAcpAgentQuestionRequest
  ) => Promise<AgyAcpAgentQuestionDecision>;
  onNonAskQuestionDeclined?: (warning: string) => void;
  onStderr?: (stderr: string) => void;
  spawnAcpProcess?: AgyAcpProcessSpawner;
}

export interface AgyAcpTurnSuccess {
  ok: true;
  conversationId: string;
  response: string;
  stderr: string;
  activeExecutionMs: number;
  humanWaitMs: number;
}

export type AgyAcpTurnFailureKind =
  | "spawn-error"
  | "agy-error"
  | "permission-denied"
  | "timeout"
  | "interrupted"
  | "unattended-agent-question";

export interface AgyAcpTurnFailure {
  ok: false;
  kind: AgyAcpTurnFailureKind;
  message: string;
  conversationId: string | null;
  exitCode: number | null;
  status: null;
  finishedReason: string | null;
  agyError: AgyStructuredError | null;
  deniedActions: AgyDeniedAction[];
  stdout: string | null;
  stderr: string | null;
  activeExecutionMs: number;
  humanWaitMs: number;
}

export type AgyAcpTurnResult = AgyAcpTurnSuccess | AgyAcpTurnFailure;

export const buildAgyAcpArgs = (permissions: PromptPermissions): string[] => {
  if (permissions === "dangerously-skip") {
    return ["agy", "acp", "--dangerously-skip-permissions"];
  }

  return ["agy", "acp"];
};

export const guardAcpPromptLeadingSlash = (promptText: string): string => {
  if (promptText.trimStart().startsWith("/")) {
    return `<hopper-prompt>\n${promptText}\n</hopper-prompt>`;
  }

  return promptText;
};

export const defaultAgyAcpProcessSpawner: AgyAcpProcessSpawner = (
  args,
  { cwd, env }
): AgyAcpProcessHandle => {
  const [command, ...commandArgs] = args;

  if (command === undefined) {
    throw new Error("`agy acp` command args must not be empty.");
  }

  const child = spawn(command, commandArgs, {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (child.stdin === null || child.stdout === null || child.stderr === null) {
    throw new Error("`agy acp` subprocess did not expose piped stdio streams.");
  }

  child.stdin.on("error", () => {
    // Ignore EPIPE / stream destruction errors when child exits early.
  });

  return {
    pid: child.pid ?? null,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    onError: (listener) => {
      child.on("error", listener);
    },
    onClose: (listener) => {
      child.on("close", listener);
    },
    killGroup: (signal) => {
      if (child.pid !== undefined) {
        killProcessGroup(child.pid, signal);

        return;
      }

      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    },
    isGroupAlive: () =>
      child.pid === undefined ? false : isProcessGroupAlive(child.pid),
  };
};

const buildAcpErrorMessage = (input: {
  exitCode: number | null;
  stopReason: string | null;
  protocolError: string | null;
  agyError: AgyStructuredError | null;
  deniedActions: readonly AgyDeniedAction[];
  redactedStderr: string;
  redactor: SecretRedactor;
}): string => {
  const details: string[] = [];

  if (input.exitCode !== null && input.exitCode !== 0) {
    details.push(`exited with code ${input.exitCode}`);
  }

  if (input.stopReason !== null && input.stopReason !== "end_turn") {
    details.push(`stopReason=${input.stopReason}`);
  }

  if (input.deniedActions.length > 0) {
    details.push(
      `denied_actions=${formatDeniedActionsSummary(input.deniedActions)}`
    );
  }

  if (input.agyError !== null) {
    const errorSummary =
      input.agyError.short_error ??
      input.agyError.reason ??
      input.agyError.status ??
      JSON.stringify(input.agyError);

    details.push(`AGY_ERROR (${errorSummary})`);
  } else if (input.protocolError !== null && input.protocolError.length > 0) {
    details.push(input.redactor.redact(input.protocolError));
  } else if (input.redactedStderr.trim().length > 0) {
    details.push(input.redactedStderr.trim());
  }

  if (details.length === 0) {
    return "`agy acp` prompt turn failed.";
  }

  return input.redactor.redact(
    `\`agy acp\` prompt turn failed: ${details.join("; ")}.`
  );
};

const parseStringField = (record: JsonObject, key: string): string | null => {
  const parsed = NonEmptyStringSchema.safeParse(record[key]);

  return parsed.success ? parsed.data : null;
};

interface PendingRpcRequest {
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
}

interface TurnClassificationInput {
  options: RunAgyAcpTurnOptions;
  redactor: SecretRedactor;
  sessionId: string | null;
  stopReason: string | null;
  exitCode: number | null;
  cancelledBySignal: boolean;
  unattendedRejectionMessage: string | null;
  timedOut: boolean;
  spawnErrorMessage: string | null;
  protocolErrorMessage: string | null;
  deniedActions: AgyDeniedAction[];
  allTextChunks: readonly string[];
  stderrChunks: readonly string[];
  activeExecutionMs: number;
  humanWaitMs: number;
}

const buildFailurePayload = (
  base: {
    conversationId: string | null;
    exitCode: number | null;
    finishedReason: string | null;
    agyError: AgyStructuredError | null;
    deniedActions: AgyDeniedAction[];
    stdout: string | null;
    stderr: string | null;
    activeExecutionMs: number;
    humanWaitMs: number;
  },
  kind: AgyAcpTurnFailureKind,
  message: string
): AgyAcpTurnFailure => ({
  ok: false,
  kind,
  message,
  status: null,
  ...base,
});

const createEmptyFailure = (
  kind: AgyAcpTurnFailureKind,
  message: string
): AgyAcpTurnFailure =>
  buildFailurePayload(
    {
      conversationId: null,
      exitCode: null,
      finishedReason: null,
      agyError: null,
      deniedActions: [],
      stdout: null,
      stderr: null,
      activeExecutionMs: 0,
      humanWaitMs: 0,
    },
    kind,
    message
  );

const classifyAgyAcpTurnResult = (
  input: TurnClassificationInput
): AgyAcpTurnResult => {
  const redactedResponse = input.redactor.redact(
    input.allTextChunks.join("").trim()
  );

  const redactedStderr = input.redactor.redact(input.stderrChunks.join(""));
  const agyError = parseAgyErrorFromStderr(redactedStderr);

  const failureBase = {
    conversationId: input.sessionId,
    exitCode: input.exitCode,
    finishedReason: input.stopReason,
    agyError,
    deniedActions: input.deniedActions,
    stdout: redactedResponse.length > 0 ? redactedResponse : null,
    stderr: redactedStderr.trim().length > 0 ? redactedStderr : null,
    activeExecutionMs: input.activeExecutionMs,
    humanWaitMs: input.humanWaitMs,
  };

  if (
    input.cancelledBySignal ||
    isAnySignalAborted(input.options.signal, input.options.forceKillSignal)
  ) {
    return buildFailurePayload(
      failureBase,
      "interrupted",
      "`agy` prompt turn was interrupted."
    );
  }

  if (input.unattendedRejectionMessage !== null) {
    return buildFailurePayload(
      failureBase,
      "unattended-agent-question",
      input.unattendedRejectionMessage
    );
  }

  if (input.timedOut) {
    return buildFailurePayload(
      failureBase,
      "timeout",
      `\`agy\` prompt turn timed out after ${input.options.timeoutSeconds}s of active execution.`
    );
  }

  if (input.spawnErrorMessage !== null) {
    return buildFailurePayload(
      failureBase,
      "spawn-error",
      `Failed to execute \`agy acp\`: ${input.redactor.redact(input.spawnErrorMessage)}`
    );
  }

  const hasNonEndTurnStop =
    input.stopReason !== null && input.stopReason !== "end_turn";

  const hasNonZeroExit = input.exitCode !== null && input.exitCode !== 0;

  if (
    input.protocolErrorMessage !== null ||
    hasNonZeroExit ||
    hasNonEndTurnStop ||
    input.sessionId === null
  ) {
    return buildFailurePayload(
      failureBase,
      "agy-error",
      buildAcpErrorMessage({
        exitCode: input.exitCode,
        stopReason: input.stopReason,
        protocolError: input.protocolErrorMessage,
        agyError,
        deniedActions: input.deniedActions,
        redactedStderr,
        redactor: input.redactor,
      })
    );
  }

  if (input.deniedActions.length > 0) {
    return buildFailurePayload(
      failureBase,
      "permission-denied",
      buildPermissionDeniedMessage(
        input.options.permissions,
        input.deniedActions,
        input.redactor
      )
    );
  }

  if (redactedStderr.trim().length > 0) {
    input.options.onStderr?.(redactedStderr);
  }

  return {
    ok: true,
    conversationId: input.sessionId,
    response: redactedResponse,
    stderr: redactedStderr,
    activeExecutionMs: input.activeExecutionMs,
    humanWaitMs: input.humanWaitMs,
  };
};

const establishAcpSession = async (
  sendRequest: SendAcpRequest,
  options: RunAgyAcpTurnOptions
): Promise<string> => {
  await sendRequest("initialize", {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {
      elicitation: {
        form: {},
      },
    },
    clientInfo: ACP_CLIENT_INFO,
  });

  if (options.conversationId === undefined) {
    const created = await sendRequest("session/new", {
      cwd: options.cwd,
      mcpServers: [],
    });

    const createdSessionId = parseStringField(created, "sessionId");

    if (createdSessionId === null) {
      throw new Error("`session/new` did not return a valid `sessionId`.");
    }

    return createdSessionId;
  }

  const resumed = await sendRequest("session/resume", {
    sessionId: options.conversationId,
    cwd: options.cwd,
    mcpServers: [],
  });

  return parseStringField(resumed, "sessionId") ?? options.conversationId;
};

const applyAcpModelAndMode = async (
  sendRequest: SendAcpRequest,
  sessionId: string,
  model: string,
  permissions: PromptPermissions
): Promise<void> => {
  try {
    await sendRequest("session/set_model", {
      sessionId,
      modelId: model,
    });
  } catch (error) {
    if (
      error instanceof JsonRpcMethodError &&
      error.code === JSON_RPC_METHOD_NOT_FOUND
    ) {
      await sendRequest("session/set_config_option", {
        sessionId,
        configId: "model",
        value: model,
      });
    } else {
      throw error;
    }
  }

  if (permissions !== "dangerously-skip") {
    await sendRequest("session/set_mode", {
      sessionId,
      modeId: permissions,
    });
  }
};

const resolveAgentQuestionDecision = async (
  options: RunAgyAcpTurnOptions,
  request: AgyAcpAgentQuestionRequest
): Promise<AgyAcpAgentQuestionDecision> => {
  if (options.onAskQuestion === undefined) {
    return {
      kind: "unattended-reject",
      message: "Agent asked a question during an unattended run.",
    };
  }

  try {
    return await options.onAskQuestion(request);
  } catch (error) {
    if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
      return { kind: "cancel" };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return {
      kind: "unattended-reject",
      message: detail,
    };
  }
};

const createAcpTwoStageTeardown = (
  proc: AgyAcpProcessHandle,
  gracePeriodMs: number,
  isClosed: () => boolean
) => {
  let termTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const clear = (): void => {
    if (termTimer !== null) {
      clearTimeout(termTimer);
      termTimer = null;
    }

    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const schedule = (): void => {
    if (isClosed() || termTimer !== null || killTimer !== null) {
      return;
    }

    termTimer = setTimeout(() => {
      termTimer = null;

      if (isClosed()) {
        return;
      }

      proc.killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;

        if (!isClosed()) {
          proc.killGroup("SIGKILL");
        }
      }, gracePeriodMs);
    }, gracePeriodMs);
  };

  const forceKill = (): void => {
    clear();

    if (!isClosed()) {
      proc.killGroup("SIGKILL");
    }
  };

  return { clear, schedule, forceKill };
};

const handleAcpPermissionRequest = (
  msg: JsonRpcMessage,
  deniedActions: AgyDeniedAction[],
  redactor: SecretRedactor,
  sendJsonRpc: (payload: JsonObject) => void
): void => {
  if (msg.id === undefined) {
    return;
  }

  const parsedParams = RequestPermissionParamsSchema.safeParse(
    msg.params ?? {}
  );

  const toolCall = parsedParams.success
    ? parsedParams.data.toolCall
    : undefined;

  const rawAction = toolCall?.name ?? toolCall?.kind ?? "unknown";
  const rawDisplayName = toolCall?.title ?? rawAction;

  deniedActions.push({
    action: redactor.redact(rawAction),
    display_name: redactor.redact(rawDisplayName),
  });

  const permissionOptions = parsedParams.success
    ? (parsedParams.data.options ?? [])
    : [];

  const rejectOption =
    permissionOptions.find((opt) => opt.kind === "reject_once")?.optionId ??
    "deny";

  sendJsonRpc({
    id: msg.id,
    result: {
      outcome: {
        outcome: "selected",
        optionId: rejectOption,
      },
    },
  });
};

const handleAcpSessionUpdate = (
  params: JsonObject,
  toolCallNames: Map<string, string>,
  allTextChunks: string[],
  contextSinceLastQuestion: string[]
): void => {
  const rawUpdate = params.update;
  const toolCallUpdate = ToolCallUpdateSchema.safeParse(rawUpdate);

  if (toolCallUpdate.success) {
    const { toolCallId, name } = toolCallUpdate.data;

    if (toolCallId !== undefined && name !== undefined) {
      toolCallNames.set(toolCallId, name);
    }

    return;
  }

  const chunkUpdate = AgentMessageChunkUpdateSchema.safeParse(rawUpdate);

  if (
    chunkUpdate.success &&
    chunkUpdate.data.content?.type === "text" &&
    chunkUpdate.data.content.text !== undefined
  ) {
    allTextChunks.push(chunkUpdate.data.content.text);
    contextSinceLastQuestion.push(chunkUpdate.data.content.text);
  }
};

export const runAgyAcpTurn = async (
  options: RunAgyAcpTurnOptions
): Promise<AgyAcpTurnResult> => {
  const redactor =
    options.redactor ?? createFallbackSecretRedactor(options.auth, options.env);

  const cancelGracePeriodMs =
    options.cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS;

  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return createEmptyFailure(
      "interrupted",
      "`agy` prompt turn was interrupted."
    );
  }

  const args = buildAgyAcpArgs(options.permissions);
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);

  const spawnAcpProcess =
    options.spawnAcpProcess ?? defaultAgyAcpProcessSpawner;

  let proc: AgyAcpProcessHandle;

  try {
    proc = spawnAcpProcess(args, { cwd: options.cwd, env });
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);

    return createEmptyFailure(
      "spawn-error",
      `Failed to execute \`agy acp\`: ${redactor.redact(rawDetail)}`
    );
  }

  let nextRequestId = 1;
  let sessionId: string | null = null;
  let stopReason: string | null = null;
  let acpCancelSent = false;
  let timedOut = false;
  let cancelledBySignal = false;
  let unattendedRejectionMessage: string | null = null;
  let spawnErrorMessage: string | null = null;
  let protocolErrorMessage: string | null = null;
  let roundCount = 0;
  let closed = false;

  const pending = new Map<number, PendingRpcRequest>();
  const toolCallNames = new Map<string, string>();
  const deniedActions: AgyDeniedAction[] = [];
  const allTextChunks: string[] = [];
  let contextSinceLastQuestion: string[] = [];
  const stderrChunks: string[] = [];

  const teardown = createAcpTwoStageTeardown(
    proc,
    cancelGracePeriodMs,
    () => closed
  );

  const listenerController = new AbortController();

  const rejectAllPending = (error: Error): void => {
    for (const waiter of pending.values()) {
      waiter.reject(error);
    }

    pending.clear();
  };

  const sendJsonRpc = (payload: JsonObject): void => {
    if (closed || !proc.stdin.writable) {
      return;
    }

    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    } catch {
      // Ignore write failures if child stdin closed concurrently.
    }
  };

  const sendRequest: SendAcpRequest = async (method, params) => {
    const id = nextRequestId;
    nextRequestId += 1;
    const { promise, resolve, reject } = Promise.withResolvers<JsonObject>();
    pending.set(id, { resolve, reject });
    sendJsonRpc({ id, method, params });

    return await promise;
  };

  const sendSessionCancel = (): void => {
    if (acpCancelSent || sessionId === null) {
      return;
    }

    acpCancelSent = true;
    sendJsonRpc({ method: "session/cancel", params: { sessionId } });
  };

  const timer = createPauseableTimer({
    timeoutMs: options.timeoutSeconds * 1000,
    clock: options.clock,
    onTimeout: () => {
      timedOut = true;
      sendSessionCancel();
      teardown.schedule();
    },
  });

  options.signal?.addEventListener(
    "abort",
    () => {
      cancelledBySignal = true;
      sendSessionCancel();
      teardown.schedule();
    },
    { once: true, signal: listenerController.signal }
  );
  options.forceKillSignal?.addEventListener(
    "abort",
    () => {
      cancelledBySignal = true;
      teardown.forceKill();
    },
    { once: true, signal: listenerController.signal }
  );

  const handleElicitationRequest = async (
    msg: JsonRpcMessage
  ): Promise<void> => {
    if (msg.id === undefined) {
      return;
    }

    const parsedParams = ElicitationCreateParamsSchema.safeParse(
      msg.params ?? {}
    );

    const params = parsedParams.success ? parsedParams.data : {};
    const toolCallId = params.toolCallId ?? null;

    const toolCallName =
      toolCallId === null ? undefined : toolCallNames.get(toolCallId);

    const questions = parseAskQuestionSchema(params.requestedSchema);
    const message = params.message ?? "The agent has a question.";

    if (
      !isAskQuestionElicitation({
        mode: params.mode,
        toolCallName,
        questions,
      })
    ) {
      options.onNonAskQuestionDeclined?.(
        redactor.redact(
          `Auto-declined non-ask_question elicitation: ${message}`
        )
      );
      sendJsonRpc({ id: msg.id, result: { action: "decline" } });

      return;
    }

    roundCount += 1;

    const precedingContext = redactor.redact(
      contextSinceLastQuestion.join("").trim()
    );

    contextSinceLastQuestion = [];
    timer.pause();

    const decision = await resolveAgentQuestionDecision(options, {
      id: msg.id,
      sessionId: params.sessionId ?? sessionId ?? "",
      toolCallId,
      message: redactor.redact(message),
      questions,
      precedingContext,
      round: roundCount,
    });

    if (
      decision.kind === "cancel" ||
      cancelledBySignal ||
      isAnySignalAborted(options.signal, options.forceKillSignal)
    ) {
      cancelledBySignal = true;
      sendSessionCancel();
      teardown.schedule();

      return;
    }

    if (decision.kind === "unattended-reject") {
      unattendedRejectionMessage = redactor.redact(decision.message);
      sendSessionCancel();
      teardown.schedule();

      return;
    }

    timer.start();
    sendJsonRpc({ id: msg.id, result: decision.response });
  };

  const settlePendingResponse = (msg: JsonRpcMessage): boolean => {
    const parsedId = NumberIdSchema.safeParse(msg.id);

    if (
      !parsedId.success ||
      msg.method !== undefined ||
      !pending.has(parsedId.data)
    ) {
      return false;
    }

    const waiter = pending.get(parsedId.data);
    pending.delete(parsedId.data);

    if (waiter !== undefined) {
      if (msg.error === undefined) {
        waiter.resolve(msg.result ?? {});
      } else {
        waiter.reject(
          new JsonRpcMethodError(
            msg.error.message ?? JSON.stringify(msg.error),
            msg.error.code ?? null
          )
        );
      }
    }

    return true;
  };

  const handleIncomingLine = (line: string): void => {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      return;
    }

    let rawParsed: unknown;

    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    const validated = JsonRpcMessageSchema.safeParse(rawParsed);

    if (!validated.success) {
      return;
    }

    const msg = validated.data;

    if (settlePendingResponse(msg)) {
      return;
    }

    if (msg.method === "session/update" && msg.params !== undefined) {
      handleAcpSessionUpdate(
        msg.params,
        toolCallNames,
        allTextChunks,
        contextSinceLastQuestion
      );

      return;
    }

    if (msg.method === "session/request_permission") {
      handleAcpPermissionRequest(msg, deniedActions, redactor, sendJsonRpc);

      return;
    }

    if (msg.method === "elicitation/create") {
      void handleElicitationRequest(msg);
    }
  };

  let stdoutBuffer = "";
  proc.stdout.setEncoding("utf-8");
  proc.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";

    for (const line of lines) {
      handleIncomingLine(line);
    }
  });

  proc.stderr.setEncoding("utf-8");
  proc.stderr.on("data", (chunk: string) => {
    stderrChunks.push(chunk);
  });

  const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>();

  proc.onError((spawnFailure: Error) => {
    closed = true;
    teardown.clear();
    spawnErrorMessage = spawnFailure.message;
    rejectAllPending(spawnFailure);
    resolveExit({ code: null, signal: null });
  });

  proc.onClose((code: number | null, signal: NodeJS.Signals | null) => {
    closed = true;

    if (stdoutBuffer.trim().length > 0) {
      handleIncomingLine(stdoutBuffer);
      stdoutBuffer = "";
    }

    if (
      (cancelledBySignal || timedOut || unattendedRejectionMessage !== null) &&
      proc.isGroupAlive()
    ) {
      proc.killGroup("SIGKILL");
    }

    teardown.clear();
    rejectAllPending(
      new Error(`\`agy acp\` exited prematurely (code ${String(code)})`)
    );
    resolveExit({ code, signal });
  });

  try {
    sessionId = await establishAcpSession(sendRequest, options);
    await options.onSessionEstablished?.(sessionId);
    await applyAcpModelAndMode(
      sendRequest,
      sessionId,
      options.model,
      options.permissions
    );

    const guardedPrompt = guardAcpPromptLeadingSlash(options.promptText);

    timer.start();

    const promptResponse = await sendRequest("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: guardedPrompt }],
    });

    stopReason = parseStringField(promptResponse, "stopReason");
  } catch (error) {
    if (spawnErrorMessage === null) {
      protocolErrorMessage =
        error instanceof Error ? error.message : String(error);
    }
  } finally {
    listenerController.abort();
  }

  const timing = timer.stop();

  if (!closed) {
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-ended stdin stream.
    }

    teardown.schedule();
  }

  const exitOutcome = await exitPromise;
  teardown.clear();

  if (proc.isGroupAlive()) {
    proc.killGroup("SIGKILL");
  }

  return classifyAgyAcpTurnResult({
    options,
    redactor,
    sessionId,
    stopReason,
    exitCode: exitOutcome.code,
    cancelledBySignal,
    unattendedRejectionMessage,
    timedOut,
    spawnErrorMessage,
    protocolErrorMessage,
    deniedActions,
    allTextChunks,
    stderrChunks,
    activeExecutionMs: timing.activeMs,
    humanWaitMs: timing.pausedMs,
  });
};
