import { spawn } from "node:child_process";

export interface AskQuestionOption {
  constValue: string;
  title: string;
}

export interface ParsedAskQuestion {
  index: number;
  key: string;
  otherKey: string | null;
  question: string;
  kind: "single" | "multi";
  options: AskQuestionOption[];
}

export interface ElicitationRequest {
  id: string | number;
  sessionId: string;
  toolCallId: string | null;
  isAskQuestion: boolean;
  message: string;
  questions: ParsedAskQuestion[];
  rawParams: Record<string, unknown>;
}

export type ElicitationReply =
  | { kind: "accept"; content: Record<string, string | string[]> }
  | { kind: "decline" }
  | { kind: "cancel-turn" };

export interface DeniedActionRecord {
  action: string;
  displayName: string;
}

export interface AcpTurnResult {
  status: "completed" | "cancelled" | "timed_out" | "error";
  sessionId: string | null;
  stopReason: string | null;
  responseText: string;
  activeExecutionMs: number;
  humanWaitMs: number;
  acpCancelSent: boolean;
  exitCode: number | null;
  deniedActions: DeniedActionRecord[];
  errorMessage: string | null;
}

export interface RunAcpTurnOptions {
  cwd: string;
  model: string;
  permissions: "plan" | "accept-edits" | "auto" | "dangerously-skip";
  promptText: string;
  timeoutSeconds: number;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  onAskQuestion: (
    request: ElicitationRequest,
    precedingContext: string,
    round: number
  ) => Promise<ElicitationReply>;
  onNonAskQuestionDeclined?: (message: string) => void;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

const QUESTION_KEY_PATTERN = /^q(\d+)$/u;

export const parseAskQuestionSchema = (
  requestedSchema: unknown
): ParsedAskQuestion[] => {
  if (typeof requestedSchema !== "object" || requestedSchema === null) {
    return [];
  }

  const properties = (requestedSchema as Record<string, unknown>).properties;

  if (typeof properties !== "object" || properties === null) {
    return [];
  }

  const propRecord = properties as Record<string, Record<string, unknown>>;
  const parsed: ParsedAskQuestion[] = [];

  for (const [key, schema] of Object.entries(propRecord)) {
    const match = QUESTION_KEY_PATTERN.exec(key);

    if (match === null) {
      continue;
    }

    const index = Number.parseInt(match[1] ?? "0", 10);
    const question =
      typeof schema.title === "string" && schema.title.length > 0
        ? schema.title
        : `Question ${index}`;
    const otherKey =
      Object.hasOwn(propRecord, `${key}_other`) ? `${key}_other` : null;

    if (schema.type === "array") {
      const items = schema.items as Record<string, unknown> | undefined;
      const rawOptions = Array.isArray(items?.anyOf) ? items.anyOf : [];
      const options: AskQuestionOption[] = rawOptions
        .filter(
          (entry): entry is { const: string; title: string } =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as Record<string, unknown>).const === "string" &&
            typeof (entry as Record<string, unknown>).title === "string"
        )
        .map((entry) => ({ constValue: entry.const, title: entry.title }));

      parsed.push({
        index,
        key,
        otherKey,
        question,
        kind: "multi",
        options,
      });
    } else if (schema.type === "string") {
      const rawOptions = Array.isArray(schema.oneOf) ? schema.oneOf : [];
      const options: AskQuestionOption[] = rawOptions
        .filter(
          (entry): entry is { const: string; title: string } =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as Record<string, unknown>).const === "string" &&
            typeof (entry as Record<string, unknown>).title === "string"
        )
        .map((entry) => ({ constValue: entry.const, title: entry.title }));

      parsed.push({
        index,
        key,
        otherKey,
        question,
        kind: "single",
        options,
      });
    }
  }

  parsed.sort((a, b) => a.index - b.index);

  return parsed;
};

export const createPauseableTimer = (
  timeoutMs: number,
  onTimeout: () => void
) => {
  let remainingMs = Math.max(0, timeoutMs);
  let activeStartedAt: number | null = null;
  let pausedStartedAt: number | null = null;
  let totalActiveMs = 0;
  let totalPausedMs = 0;
  let handle: ReturnType<typeof setTimeout> | null = null;
  let expired = false;

  const clearHandle = (): void => {
    if (handle !== null) {
      clearTimeout(handle);
      handle = null;
    }
  };

  const start = (): void => {
    if (expired || activeStartedAt !== null) {
      return;
    }

    const now = Date.now();

    if (pausedStartedAt !== null) {
      totalPausedMs += now - pausedStartedAt;
      pausedStartedAt = null;
    }

    activeStartedAt = now;

    if (remainingMs <= 0) {
      expired = true;
      onTimeout();

      return;
    }

    handle = setTimeout(() => {
      handle = null;
      const firedAt = Date.now();

      if (activeStartedAt !== null) {
        totalActiveMs += firedAt - activeStartedAt;
        activeStartedAt = null;
      }

      remainingMs = 0;
      expired = true;
      onTimeout();
    }, remainingMs);
  };

  const pause = (): void => {
    if (expired || activeStartedAt === null) {
      return;
    }

    const now = Date.now();
    const elapsed = now - activeStartedAt;
    totalActiveMs += elapsed;
    remainingMs = Math.max(0, remainingMs - elapsed);
    activeStartedAt = null;
    pausedStartedAt = now;
    clearHandle();
  };

  const stop = (): { activeMs: number; pausedMs: number } => {
    clearHandle();
    const now = Date.now();

    if (activeStartedAt !== null) {
      totalActiveMs += now - activeStartedAt;
      activeStartedAt = null;
    }

    if (pausedStartedAt !== null) {
      totalPausedMs += now - pausedStartedAt;
      pausedStartedAt = null;
    }

    return { activeMs: totalActiveMs, pausedMs: totalPausedMs };
  };

  return {
    start,
    pause,
    stop,
    getRemainingMs: (): number => {
      if (activeStartedAt === null) {
        return remainingMs;
      }

      return Math.max(0, remainingMs - (Date.now() - activeStartedAt));
    },
  };
};

export const runAgyAcpTurn = async (
  options: RunAcpTurnOptions
): Promise<AcpTurnResult> => {
  const args =
    options.permissions === "dangerously-skip"
      ? ["acp", "--dangerously-skip-permissions"]
      : ["acp"];

  const proc = spawn("agy", args, {
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let sessionId: string | null = null;
  let acpCancelSent = false;
  let timedOut = false;
  let cancelledBySignal = false;
  let roundCount = 0;

  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();

  const toolCallNames = new Map<string, string>();
  const deniedActions: DeniedActionRecord[] = [];
  const allTextChunks: string[] = [];
  let contextSinceLastQuestion: string[] = [];

  const send = (payload: Record<string, unknown>): void => {
    if (proc.stdin.destroyed || !proc.stdin.writable) {
      return;
    }

    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  };

  const request = (
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const id = nextId;
    nextId += 1;

    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  };

  const sendSessionCancel = (): void => {
    if (acpCancelSent || sessionId === null) {
      return;
    }

    acpCancelSent = true;
    send({ method: "session/cancel", params: { sessionId } });
  };

  const timer = createPauseableTimer(options.timeoutSeconds * 1000, () => {
    timedOut = true;
    sendSessionCancel();
  });

  const onAbort = (): void => {
    cancelledBySignal = true;
    sendSessionCancel();
  };

  const onForceKill = (): void => {
    cancelledBySignal = true;
    proc.kill("SIGKILL");
  };

  options.signal?.addEventListener("abort", onAbort, { once: true });
  options.forceKillSignal?.addEventListener("abort", onForceKill, {
    once: true,
  });

  let stdoutBuffer = "";

  const handleServerRequest = async (msg: JsonRpcMessage): Promise<void> => {
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const toolCall = (msg.params?.toolCall ?? {}) as Record<string, unknown>;
      const action =
        typeof toolCall.name === "string"
          ? toolCall.name
          : typeof toolCall.kind === "string"
            ? toolCall.kind
            : "unknown";
      const displayName =
        typeof toolCall.title === "string" ? toolCall.title : action;

      deniedActions.push({ action, displayName });

      const permOptions = Array.isArray(msg.params?.options)
        ? (msg.params.options as Array<{ optionId?: string; kind?: string }>)
        : [];
      const rejectOption =
        permOptions.find((opt) => opt.kind === "reject_once")?.optionId ??
        "deny";

      send({
        id: msg.id,
        result: { outcome: { outcome: "selected", optionId: rejectOption } },
      });

      return;
    }

    if (msg.method === "elicitation/create" && msg.id !== undefined) {
      const params = msg.params ?? {};
      const toolCallId =
        typeof params.toolCallId === "string" ? params.toolCallId : null;
      const toolName =
        toolCallId === null ? undefined : toolCallNames.get(toolCallId);
      const questions = parseAskQuestionSchema(params.requestedSchema);
      const isAskQuestion =
        toolName === "ask_question" ||
        (toolName === undefined && questions.length > 0);
      const message =
        typeof params.message === "string"
          ? params.message
          : "The agent has a question.";

      if (!isAskQuestion || questions.length === 0) {
        options.onNonAskQuestionDeclined?.(message);
        send({ id: msg.id, result: { action: "decline" } });

        return;
      }

      roundCount += 1;
      const precedingContext = contextSinceLastQuestion.join("").trim();
      contextSinceLastQuestion = [];

      timer.pause();
      let reply: ElicitationReply;

      try {
        reply = await options.onAskQuestion(
          {
            id: msg.id,
            sessionId:
              typeof params.sessionId === "string"
                ? params.sessionId
                : (sessionId ?? ""),
            toolCallId,
            isAskQuestion: true,
            message,
            questions,
            rawParams: params,
          },
          precedingContext,
          roundCount
        );
      } catch {
        reply = { kind: "cancel-turn" };
      }

      if (reply.kind === "cancel-turn" || options.signal?.aborted === true) {
        cancelledBySignal = true;
        sendSessionCancel();

        return;
      }

      timer.start();

      if (reply.kind === "decline") {
        send({ id: msg.id, result: { action: "decline" } });

        return;
      }

      send({
        id: msg.id,
        result: { action: "accept", content: reply.content },
      });
    }
  };

  proc.stdout.setEncoding("utf-8");
  proc.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();

      if (trimmed.length === 0) {
        continue;
      }

      let msg: JsonRpcMessage;

      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        continue;
      }

      if (
        msg.id !== undefined &&
        typeof msg.id === "number" &&
        pending.has(msg.id) &&
        msg.method === undefined
      ) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);

        if (waiter !== undefined) {
          if (msg.error !== undefined) {
            waiter.reject(
              new Error(msg.error.message ?? JSON.stringify(msg.error))
            );
          } else {
            waiter.resolve(msg.result ?? {});
          }
        }

        continue;
      }

      if (msg.method === "session/update" && msg.params !== undefined) {
        const update = msg.params.update as Record<string, unknown> | undefined;

        if (update?.sessionUpdate === "tool_call") {
          const callId = update.toolCallId;
          const name = update.name;

          if (typeof callId === "string" && typeof name === "string") {
            toolCallNames.set(callId, name);
          }
        } else if (update?.sessionUpdate === "agent_message_chunk") {
          const content = update.content as
            | { type?: string; text?: string }
            | undefined;

          if (content?.type === "text" && typeof content.text === "string") {
            allTextChunks.push(content.text);
            contextSinceLastQuestion.push(content.text);
          }
        }

        continue;
      }

      if (msg.method !== undefined && msg.id !== undefined) {
        void handleServerRequest(msg);
      }
    }
  });

  const stderrChunks: string[] = [];
  proc.stderr.setEncoding("utf-8");
  proc.stderr.on("data", (chunk: string) => {
    stderrChunks.push(chunk);
  });

  const exitPromise = new Promise<number | null>((resolve) => {
    proc.on("close", (code) => {
      for (const [, waiter] of pending) {
        waiter.reject(new Error(`agy acp exited prematurely (code ${code})`));
      }

      pending.clear();
      resolve(code);
    });
  });

  let stopReason: string | null = null;
  let errorMessage: string | null = null;

  try {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: "hopper-prototype", version: "0.0.1" },
    });

    const created = await request("session/new", {
      cwd: options.cwd,
      mcpServers: [],
    });
    sessionId =
      typeof created.sessionId === "string" ? created.sessionId : null;

    if (sessionId === null) {
      throw new Error("session/new did not return a sessionId.");
    }

    await request("session/set_model", {
      sessionId,
      modelId: options.model,
    });

    if (options.permissions !== "dangerously-skip") {
      await request("session/set_mode", {
        sessionId,
        modeId: options.permissions,
      });
    }

    const guardedPrompt =
      options.permissions !== "plan" && options.promptText.trimStart().startsWith("/")
        ? `<hopper-prompt>\n${options.promptText}\n</hopper-prompt>`
        : options.promptText;

    timer.start();
    const promptResponse = await request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: guardedPrompt }],
    });

    stopReason =
      typeof promptResponse.stopReason === "string"
        ? promptResponse.stopReason
        : null;
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    options.forceKillSignal?.removeEventListener("abort", onForceKill);
  }

  const timing = timer.stop();

  if (!proc.stdin.destroyed) {
    proc.stdin.end();
  }

  const exitCode = await Promise.race([
    exitPromise,
    new Promise<number | null>((resolve) => {
      setTimeout(() => {
        proc.kill("SIGTERM");
        setTimeout(() => {
          proc.kill("SIGKILL");
          resolve(null);
        }, 1500);
      }, 3000);
    }),
  ]);

  let status: AcpTurnResult["status"] = "completed";

  if (cancelledBySignal || options.signal?.aborted === true) {
    status = "cancelled";
  } else if (timedOut) {
    status = "timed_out";
  } else if (errorMessage !== null) {
    status = "error";
  } else if (stopReason === "cancelled") {
    status = "cancelled";
  }

  return {
    status,
    sessionId,
    stopReason,
    responseText: allTextChunks.join("").trim(),
    activeExecutionMs: timing.activeMs,
    humanWaitMs: timing.pausedMs,
    acpCancelSent,
    exitCode,
    deniedActions,
    errorMessage:
      errorMessage ??
      (status === "error" ? stderrChunks.join("").trim() || null : null),
  };
};
