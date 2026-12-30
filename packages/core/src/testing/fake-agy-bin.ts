import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

import { z } from "zod";

const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

type JsonValue = z.infer<typeof JsonValueSchema>;

type JsonObject = z.infer<typeof JsonObjectSchema>;

const FakePermissionRequestScriptSchema = z.looseObject({
  id: z.string().optional(),
  toolCallId: z.string().optional(),
  name: z.string().optional(),
  kind: z.string().optional(),
  title: z.string().optional(),
  options: z
    .array(
      z.object({
        optionId: z.string(),
        kind: z.string(),
      })
    )
    .optional(),
});

const FakeBaseElicitationScriptSchema = z.looseObject({
  id: z.string().optional(),
  toolCallId: z.string().optional(),
  toolCallName: z.string().optional(),
  mode: z.string().optional(),
  message: z.string().optional(),
  requestedSchema: JsonObjectSchema.optional(),
});

const FakeOverlappingElicitationScriptSchema =
  FakeBaseElicitationScriptSchema.extend({
    delayMs: z.number().optional(),
  });

const FakeElicitationScriptSchema = FakeBaseElicitationScriptSchema.extend({
  chunksBefore: z.array(z.string()).optional(),
  chunksAfter: z.array(z.string()).optional(),
  crashAfterMs: z.number().optional(),
  crashExitCode: z.number().optional(),
  crashStderr: z.string().optional(),
  endTurnAfterMs: z.number().optional(),
  endTurnStopReason: z.string().optional(),
  overlappingElicitations: z
    .array(FakeOverlappingElicitationScriptSchema)
    .optional(),
});

const FakeUnknownServerRequestScriptSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: JsonValueSchema.optional(),
  chunksBefore: z.array(z.string()).optional(),
  chunksAfter: z.array(z.string()).optional(),
});

const FakeAcpStartupMethodSchema = z.enum([
  "initialize",
  "session/new",
  "session/resume",
  "session/set_model",
  "session/set_config_option",
  "session/set_mode",
]);

const FakeToolCallScriptSchema = z.looseObject({
  toolCallId: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
});

const FakeAvailableCommandScriptSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
});

const FakeAcpTurnScriptSchema = z.looseObject({
  sessionId: z.string().optional(),
  stallOnMethod: FakeAcpStartupMethodSchema.optional(),
  rpcErrorOnMethod: z
    .object({
      method: FakeAcpStartupMethodSchema,
      code: z.number(),
      message: z.string(),
    })
    .optional(),
  availableCommandUpdates: z
    .array(z.array(FakeAvailableCommandScriptSchema))
    .optional(),
  availableCommandsDelayMs: z.number().optional(),
  resumeResetsModeToDefault: z.boolean().optional(),
  unsupportedSetModel: z.boolean().optional(),
  prePromptChunks: z.array(z.string()).optional(),
  toolCalls: z.array(FakeToolCallScriptSchema).optional(),
  permissionRequests: z.array(FakePermissionRequestScriptSchema).optional(),
  elicitations: z.array(FakeElicitationScriptSchema).optional(),
  unknownServerRequests: z
    .array(FakeUnknownServerRequestScriptSchema)
    .optional(),
  lateElicitationsAfterPromptEnd: z
    .array(FakeBaseElicitationScriptSchema)
    .optional(),
  finalChunks: z.array(z.string()).optional(),
  stderr: z.string().optional(),
  stopReason: z.string().optional(),
  omitStopReason: z.boolean().optional(),
  delayBeforeFinalMs: z.number().optional(),
  hangOnPrompt: z.boolean().optional(),
  hangOnExit: z.boolean().optional(),
  directSignalQuirk: z.boolean().optional(),
  ignoreCancelAndSignals: z.boolean().optional(),
  spawnGrandchild: z.boolean().optional(),
  exitCode: z.number().optional(),
  rpcErrorOnPrompt: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
});

const FakePrintTurnScriptSchema = z.looseObject({
  exitCode: z.number().optional(),
  conversationId: z.string().optional(),
  status: z.string().optional(),
  response: z.string().optional(),
  stderr: z.string().optional(),
  deniedActions: z
    .array(
      z.looseObject({
        action: z.string().optional(),
        display_name: z.string().optional(),
      })
    )
    .optional(),
});

const FakeAgyScenarioFileSchema = z.looseObject({
  authStatus: z
    .looseObject({
      exitCode: z.number(),
      stdout: z.string(),
      stderr: z.string(),
    })
    .optional(),
  modelsOutput: z
    .looseObject({
      exitCode: z.number(),
      stdout: z.string(),
      stderr: z.string(),
    })
    .optional(),
  versionOutput: z.string().optional(),
  acpTurns: z.array(FakeAcpTurnScriptSchema).optional(),
  printTurns: z.array(FakePrintTurnScriptSchema).optional(),
});

const FakeAgyStateFileSchema = z.looseObject({
  acpIndex: z.number(),
  printIndex: z.number(),
});

const InboundJsonRpcSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: JsonObjectSchema.optional(),
  result: JsonObjectSchema.optional(),
  error: JsonObjectSchema.optional(),
});

const NonEmptyStringSchema = z.string().min(1);

type FakeAcpTurnScript = z.infer<typeof FakeAcpTurnScriptSchema>;

type InboundJsonRpc = z.infer<typeof InboundJsonRpcSchema>;

const scenarioPath = process.env.HOPPER_FAKE_AGY_SCENARIO;
const transcriptPath = process.env.HOPPER_FAKE_AGY_TRANSCRIPT;
const statePath = process.env.HOPPER_FAKE_AGY_STATE;

if (
  scenarioPath === undefined ||
  transcriptPath === undefined ||
  statePath === undefined
) {
  process.stderr.write("Fake agy harness environment variables are missing.\n");
  process.exit(2);
}

const scenario = FakeAgyScenarioFileSchema.parse(
  JSON.parse(readFileSync(scenarioPath, "utf-8"))
);

const appendTranscript = (entry: JsonObject): void => {
  appendFileSync(transcriptPath, `${JSON.stringify(entry)}\n`, "utf-8");
};

const claimTurnIndex = (kind: "acp" | "print"): number => {
  let state = { acpIndex: 0, printIndex: 0 };

  try {
    state = FakeAgyStateFileSchema.parse(
      JSON.parse(readFileSync(statePath, "utf-8"))
    );
  } catch {
    // Initialize fresh state.
  }

  const index = kind === "acp" ? state.acpIndex : state.printIndex;

  if (kind === "acp") {
    state.acpIndex += 1;
  } else {
    state.printIndex += 1;
  }

  writeFileSync(statePath, JSON.stringify(state), "utf-8");

  return index;
};

const runSequential = async <T>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<void>
): Promise<void> => {
  const step = async (index: number): Promise<void> => {
    const item = items[index];

    if (item === undefined) {
      return;
    }

    await fn(item, index);
    await step(index + 1);
  };

  await step(0);
};

const args = process.argv.slice(2);

if (args[0] === "--version") {
  appendTranscript({ kind: "invocation", mode: "version", args });
  process.stdout.write(scenario.versionOutput ?? "agy 1.6.4\n");
  process.exit(0);
}

if (args[0] === "login" && args[1] === "--status") {
  appendTranscript({ kind: "invocation", mode: "auth", args });

  const auth = scenario.authStatus ?? {
    exitCode: 0,
    stdout: "Signed in as fake-user@example.com\n",
    stderr: "",
  };

  process.stdout.write(auth.stdout);
  process.stderr.write(auth.stderr);
  process.exit(auth.exitCode);
}

if (args[0] === "models") {
  appendTranscript({ kind: "invocation", mode: "models", args });

  const models = scenario.modelsOutput ?? {
    exitCode: 0,
    stdout:
      "gemini-4-hydrogen-low\tGemini 4 Hydrogen Low\nclaude-sonnet-4\tClaude Sonnet 4\n",
    stderr: "",
  };

  process.stdout.write(models.stdout);
  process.stderr.write(models.stderr);
  process.exit(models.exitCode);
}

const runPrintMode = async (): Promise<void> => {
  const turnIndex = claimTurnIndex("print");
  const script = scenario.printTurns?.[turnIndex] ?? {};
  const chunks: string[] = [];

  process.stdin.setEncoding("utf-8");

  for await (const chunk of process.stdin) {
    chunks.push(String(chunk));
  }

  const stdinText = chunks.join("");
  const conversationFlagIndex = args.indexOf("--conversation");

  const flagConversationId =
    conversationFlagIndex === -1 ? undefined : args[conversationFlagIndex + 1];

  appendTranscript({
    kind: "invocation",
    mode: "print",
    turnIndex,
    args,
    cwd: process.cwd(),
    stdin: stdinText,
  });

  if (script.stderr !== undefined && script.stderr.length > 0) {
    process.stderr.write(script.stderr);
  }

  const payload = {
    conversation_id:
      script.conversationId ??
      flagConversationId ??
      `print-conv-${turnIndex + 1}`,
    status: script.status ?? "SUCCESS",
    response: script.response ?? "Summarized step output.",
    denied_actions: script.deniedActions ?? [],
  };

  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(script.exitCode ?? 0);
};

interface AcpServerState {
  turnIndex: number;
  script: FakeAcpTurnScript;
  activeSessionId: string;
  activePromptId: string | number | null;
  cancelled: boolean;
  cancelResolvers: (() => void)[];
  pendingClientResponses: Map<string, (result: JsonObject) => void>;
  sendMessage: (payload: JsonObject) => void;
  finishPrompt: (stopReason: string | null) => void;
  emitChunk: (text: string) => void;
  sendServerRequest: (
    id: string | number,
    method: string,
    params?: JsonValue
  ) => Promise<JsonObject | null>;
}

const waitForCancelSignal = async (state: AcpServerState): Promise<void> => {
  if (state.cancelled) {
    return;
  }

  const { promise, resolve } = Promise.withResolvers<undefined>();
  state.cancelResolvers.push(() => {
    resolve(undefined);
  });

  await promise;
};

const runUnknownServerRequests = async (
  state: AcpServerState,
  nextSeq: () => number
): Promise<void> => {
  await runSequential(state.script.unknownServerRequests ?? [], async (req) => {
    if (state.cancelled) {
      return;
    }

    for (const chunk of req.chunksBefore ?? []) {
      state.emitChunk(chunk);
    }

    const reqId = req.id ?? `unknown-${nextSeq()}`;
    const reply = await state.sendServerRequest(reqId, req.method, req.params);

    if (state.cancelled || reply === null) {
      return;
    }

    for (const chunk of req.chunksAfter ?? []) {
      state.emitChunk(chunk);
    }
  });
};

const emitScriptedToolCalls = (state: AcpServerState): void => {
  for (const toolCall of state.script.toolCalls ?? []) {
    if (state.cancelled) {
      return;
    }

    const update: JsonObject = {
      sessionUpdate: "tool_call",
      status: toolCall.status ?? "completed",
    };

    if (toolCall.toolCallId !== undefined) {
      update.toolCallId = toolCall.toolCallId;
    }

    if (toolCall.name !== undefined) {
      update.name = toolCall.name;
    }

    state.sendMessage({
      method: "session/update",
      params: {
        sessionId: state.activeSessionId,
        update,
      },
    });
  }
};

const resolveScriptedStopReason = (script: FakeAcpTurnScript): string | null =>
  script.omitStopReason === true ? null : (script.stopReason ?? "end_turn");

const executePromptScript = async (
  state: AcpServerState,
  promptId: string | number
): Promise<void> => {
  state.activePromptId = promptId;

  for (const chunk of state.script.prePromptChunks ?? []) {
    if (state.cancelled) {
      break;
    }

    state.emitChunk(chunk);
  }

  if (state.script.rpcErrorOnPrompt !== undefined) {
    state.activePromptId = null;
    state.sendMessage({
      id: promptId,
      error: state.script.rpcErrorOnPrompt,
    });

    return;
  }

  let serverRequestSeq = 1;
  let endedPrematurely = false;

  const sendElicitationRequest = async (
    elicitation: z.infer<typeof FakeBaseElicitationScriptSchema>
  ): Promise<JsonObject | null> => {
    const toolCallId = elicitation.toolCallId ?? `call_${serverRequestSeq}`;
    const toolCallName = elicitation.toolCallName ?? "ask_question";

    state.sendMessage({
      method: "session/update",
      params: {
        sessionId: state.activeSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          name: toolCallName,
          status: "in_progress",
        },
      },
    });

    const reqId = elicitation.id ?? String(serverRequestSeq);
    serverRequestSeq += 1;

    return await state.sendServerRequest(reqId, "elicitation/create", {
      sessionId: state.activeSessionId,
      toolCallId,
      mode: elicitation.mode ?? "form",
      message: elicitation.message ?? "The agent has a question.",
      requestedSchema: elicitation.requestedSchema ?? {},
    });
  };

  await runSequential(state.script.permissionRequests ?? [], async (perm) => {
    if (state.cancelled) {
      return;
    }

    const reqId = perm.id ?? `perm-${serverRequestSeq}`;
    serverRequestSeq += 1;

    await state.sendServerRequest(reqId, "session/request_permission", {
      sessionId: state.activeSessionId,
      toolCall: {
        toolCallId: perm.toolCallId ?? `tc-${serverRequestSeq}`,
        name: perm.name ?? "command",
        kind: perm.kind ?? "execute",
        title: perm.title ?? "Bash",
      },
      options: perm.options ?? [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
    });
  });

  await runSequential(state.script.elicitations ?? [], async (elicitation) => {
    if (state.cancelled || endedPrematurely) {
      return;
    }

    for (const chunk of elicitation.chunksBefore ?? []) {
      state.emitChunk(chunk);
    }

    const replyPromise = sendElicitationRequest(elicitation);

    const overlappingPromises = (elicitation.overlappingElicitations ?? []).map(
      async (overlap) => {
        if (overlap.delayMs !== undefined && overlap.delayMs > 0) {
          await Bun.sleep(overlap.delayMs);
        }

        if (state.cancelled || endedPrematurely) {
          return;
        }

        await sendElicitationRequest(overlap);
      }
    );

    if (elicitation.crashAfterMs !== undefined) {
      if (elicitation.crashAfterMs > 0) {
        await Bun.sleep(elicitation.crashAfterMs);
      }

      if (
        elicitation.crashStderr !== undefined &&
        elicitation.crashStderr.length > 0
      ) {
        process.stderr.write(elicitation.crashStderr);
      }

      process.exit(elicitation.crashExitCode ?? 1);
    }

    if (elicitation.endTurnAfterMs !== undefined) {
      if (elicitation.endTurnAfterMs > 0) {
        await Bun.sleep(elicitation.endTurnAfterMs);
      }

      endedPrematurely = true;
      state.finishPrompt(elicitation.endTurnStopReason ?? "end_turn");

      return;
    }

    const reply = await replyPromise;
    await Promise.all(overlappingPromises);

    if (state.cancelled || reply === null) {
      return;
    }

    for (const chunk of elicitation.chunksAfter ?? []) {
      state.emitChunk(chunk);
    }
  });

  if (endedPrematurely) {
    return;
  }

  await runUnknownServerRequests(state, () => {
    const seq = serverRequestSeq;
    serverRequestSeq += 1;

    return seq;
  });

  if (state.script.delayBeforeFinalMs !== undefined && !state.cancelled) {
    await Promise.race([
      Bun.sleep(state.script.delayBeforeFinalMs),
      waitForCancelSignal(state),
    ]);
  }

  if (state.script.hangOnPrompt === true && !state.cancelled) {
    await waitForCancelSignal(state);
  }

  if (state.cancelled) {
    if (state.script.ignoreCancelAndSignals !== true) {
      state.finishPrompt(
        state.script.directSignalQuirk === true ? "end_turn" : "cancelled"
      );
    }

    return;
  }

  emitScriptedToolCalls(state);

  for (const chunk of state.script.finalChunks ?? []) {
    state.emitChunk(chunk);
  }

  state.finishPrompt(resolveScriptedStopReason(state.script));

  for (const late of state.script.lateElicitationsAfterPromptEnd ?? []) {
    void sendElicitationRequest(late);
  }
};

const emitAvailableCommandUpdates = async (
  state: AcpServerState
): Promise<void> => {
  const updates = state.script.availableCommandUpdates;

  if (updates === undefined || updates.length === 0) {
    return;
  }

  const delayMs = state.script.availableCommandsDelayMs ?? 0;

  if (delayMs > 0) {
    await Bun.sleep(delayMs);
  }

  for (const commands of updates) {
    if (state.cancelled) {
      return;
    }

    state.sendMessage({
      method: "session/update",
      params: {
        sessionId: state.activeSessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: commands,
        },
      },
    });
  }
};

const handleSessionResumeRequest = (
  state: AcpServerState,
  id: string | number,
  params: JsonObject | undefined
): void => {
  const parsedSessionId = NonEmptyStringSchema.safeParse(params?.sessionId);

  if (parsedSessionId.success) {
    state.activeSessionId = parsedSessionId.data;
  }

  state.sendMessage({
    id,
    result: {
      sessionId: state.activeSessionId,
      modes: {
        currentModeId:
          state.script.resumeResetsModeToDefault === false ? "auto" : "default",
      },
    },
  });

  void emitAvailableCommandUpdates(state);
};

const handleSessionCancelNotification = (state: AcpServerState): void => {
  state.cancelled = true;

  if (state.script.ignoreCancelAndSignals === true) {
    return;
  }

  for (const resolve of state.cancelResolvers) {
    resolve();
  }

  state.cancelResolvers = [];
  state.finishPrompt(
    state.script.directSignalQuirk === true ? "end_turn" : "cancelled"
  );
};

const handleAcpClientMessage = (
  state: AcpServerState,
  msg: InboundJsonRpc
): void => {
  if (msg.method === undefined && msg.id !== undefined) {
    state.pendingClientResponses.get(String(msg.id))?.(
      msg.error ?? msg.result ?? {}
    );

    return;
  }

  if (msg.method === "session/cancel") {
    handleSessionCancelNotification(state);

    return;
  }

  if (msg.id === undefined || msg.method === undefined) {
    return;
  }

  if (state.script.stallOnMethod === msg.method) {
    return;
  }

  if (state.script.rpcErrorOnMethod?.method === msg.method) {
    state.sendMessage({
      id: msg.id,
      error: {
        code: state.script.rpcErrorOnMethod.code,
        message: state.script.rpcErrorOnMethod.message,
      },
    });

    return;
  }

  switch (msg.method) {
    case "initialize": {
      state.sendMessage({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "Fake Antigravity ACP Server", version: "1.6.4" },
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        },
      });
      break;
    }

    case "session/new": {
      state.sendMessage({
        id: msg.id,
        result: {
          sessionId: state.activeSessionId,
          modes: { currentModeId: "default" },
        },
      });
      void emitAvailableCommandUpdates(state);
      break;
    }

    case "session/resume": {
      handleSessionResumeRequest(state, msg.id, msg.params);
      break;
    }

    case "session/set_model": {
      state.sendMessage(
        state.script.unsupportedSetModel === true
          ? {
              id: msg.id,
              error: { code: -32_601, message: "Method not found" },
            }
          : { id: msg.id, result: {} }
      );
      break;
    }

    case "session/set_config_option":
    case "session/set_mode": {
      state.sendMessage({ id: msg.id, result: {} });
      break;
    }

    case "session/prompt": {
      void executePromptScript(state, msg.id);
      break;
    }

    default: {
      break;
    }
  }
};

const runAcpMode = (): void => {
  const turnIndex = claimTurnIndex("acp");
  const script: FakeAcpTurnScript = scenario.acpTurns?.[turnIndex] ?? {};

  let grandchildPid: number | null = null;

  if (script.spawnGrandchild === true) {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000);"],
      { stdio: "ignore" }
    );

    grandchildPid = child.pid ?? null;
  }

  appendTranscript({
    kind: "invocation",
    mode: "acp",
    turnIndex,
    args,
    cwd: process.cwd(),
    pid: process.pid,
    grandchildPid,
  });

  if (script.stderr !== undefined && script.stderr.length > 0) {
    process.stderr.write(script.stderr);
  }

  const sendMessage = (payload: JsonObject): void => {
    const message: JsonObject = { jsonrpc: "2.0", ...payload };
    appendTranscript({
      kind: "wire",
      turnIndex,
      direction: "out",
      message,
    });
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };

  const state: AcpServerState = {
    turnIndex,
    script,
    activeSessionId: script.sessionId ?? `fake-acp-session-${turnIndex + 1}`,
    activePromptId: null,
    cancelled: false,
    cancelResolvers: [],
    pendingClientResponses: new Map(),
    sendMessage,
    finishPrompt: (stopReason: string | null): void => {
      if (state.activePromptId === null) {
        return;
      }

      const promptId = state.activePromptId;
      state.activePromptId = null;
      sendMessage({
        id: promptId,
        result: stopReason === null ? {} : { stopReason },
      });
    },
    emitChunk: (text: string): void => {
      sendMessage({
        method: "session/update",
        params: {
          sessionId: state.activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      });
    },
    sendServerRequest: async (id, method, params) => {
      const { promise, resolve } = Promise.withResolvers<JsonObject | null>();
      const idKey = String(id);

      state.pendingClientResponses.set(idKey, (response) => {
        state.pendingClientResponses.delete(idKey);
        resolve(response);
      });

      state.cancelResolvers.push(() => {
        state.pendingClientResponses.delete(idKey);
        resolve(null);
      });

      const payload: JsonObject = { id, method };

      if (params !== undefined) {
        payload.params = params;
      }

      sendMessage(payload);

      return await promise;
    },
  };

  if (script.directSignalQuirk === true) {
    const handleQuirkSignal = (): void => {
      state.finishPrompt("end_turn");
      process.exit(0);
    };

    process.on("SIGINT", handleQuirkSignal);
    process.on("SIGTERM", handleQuirkSignal);
  } else if (
    script.ignoreCancelAndSignals === true ||
    script.hangOnExit === true
  ) {
    process.on("SIGINT", () => {
      // Intentionally ignore to exercise SIGKILL escalation.
    });
    process.on("SIGTERM", () => {
      // Intentionally ignore to exercise SIGKILL escalation.
    });
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  rl.on("line", (line) => {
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

    const parsed = InboundJsonRpcSchema.safeParse(rawParsed);

    if (!parsed.success) {
      return;
    }

    appendTranscript({
      kind: "wire",
      turnIndex,
      direction: "in",
      message: JsonObjectSchema.parse(rawParsed),
    });

    handleAcpClientMessage(state, parsed.data);
  });

  rl.on("close", () => {
    if (script.hangOnExit === true) {
      setInterval(() => {
        // Intentionally stay alive until SIGKILL to exercise post-RPC shutdown force-kill.
      }, 1000);

      return;
    }

    if (script.ignoreCancelAndSignals === true) {
      return;
    }

    process.exit(script.exitCode ?? 0);
  });
};

if (args[0] === "acp") {
  runAcpMode();
} else {
  await runPrintMode();
}
