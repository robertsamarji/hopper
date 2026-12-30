import { spawn } from "node:child_process";

import { z } from "zod";

import { buildGitHubChildEnv } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { PromptPermissions } from "./hopper-config-schema.ts";
import {
  DEFAULT_CANCEL_GRACE_PERIOD_MS,
  isAnySignalAborted,
  isProcessGroupAlive,
  killProcessGroup,
  runDetachedProcess,
} from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import type { SecretRedactor } from "./redaction.ts";
import { HOPPER_STEP_SUMMARIZATION_PROMPT } from "./run-context.ts";

const LINE_SPLIT_PATTERN = /\r?\n/u;
const AGY_ERROR_PREFIX = "AGY_ERROR:";
const QUESTION_KEY_PATTERN = /^q(?<index>[1-9]\d*)$/u;
const SOFT_QUOTA_BANNER_MAX_LENGTH = 400;
const SOFT_QUOTA_BANNER_MAX_LINES = 4;
const PARAGRAPH_BREAK_PATTERN = /\r?\n\s*\r?\n/u;
const CODE_FENCE_PATTERN = /```/u;

const SOFT_QUOTA_BANNER_PATTERN =
  /^⚠\uFE0F?\s+(?:(?:individual|model|organization|account|workspace|team|user|daily|monthly|api)\s+)?(?:quota\s+(?:reached|exceeded)|usage\s+limit\s+(?:reached|exceeded)|rate\s+limit\s+(?:reached|exceeded))\b/iu;

const ACP_PROTOCOL_VERSION = 1;

const ACP_CLIENT_INFO = {
  name: "hopper",
  version: "1.0.0",
} as const;

const JSON_RPC_METHOD_NOT_FOUND = -32_601;

const JsonStringSchema = z.string();
const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);
const NonEmptyStringSchema = z.string().trim().min(1);
const NumberIdSchema = z.number();

type JsonValue = z.infer<typeof JsonValueSchema>;

type JsonObject = z.infer<typeof JsonObjectSchema>;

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

const AgyDeniedActionSchema = z.looseObject({
  action: z.string().optional(),
  display_name: z.string().optional(),
});

export type AgyDeniedAction = z.infer<typeof AgyDeniedActionSchema>;

const AgyPrintJsonOutputSchema = z.object({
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

type AgyPrintJsonOutput = z.infer<typeof AgyPrintJsonOutputSchema>;

interface JsonRpcError {
  code?: number;
  message?: string;
}

interface JsonRpcMessage {
  id?: string | number;
  method?: string;
  params?: JsonObject;
  result?: JsonObject;
  error?: JsonRpcError;
}

const JsonRpcWireErrorSchema = z
  .looseObject({
    code: z.number().nullish(),
    message: z.string().nullish(),
  })
  .transform((wireError): JsonRpcError => {
    const normalized: JsonRpcError = {};

    if (wireError.code !== undefined && wireError.code !== null) {
      normalized.code = wireError.code;
    }

    if (wireError.message !== undefined && wireError.message !== null) {
      normalized.message = wireError.message;
    }

    return normalized;
  });

const JsonRpcWireMessageSchema = z
  .looseObject({
    jsonrpc: z.literal("2.0").optional(),
    id: z.union([z.string(), z.number()]).nullish(),
    method: z.string().optional(),
    params: JsonValueSchema.optional(),
    result: JsonValueSchema.optional(),
    error: JsonRpcWireErrorSchema.nullish(),
  })
  .transform((wire): JsonRpcMessage => {
    const normalized: JsonRpcMessage = {};

    if (wire.id !== undefined && wire.id !== null) {
      normalized.id = wire.id;
    }

    if (wire.method !== undefined) {
      normalized.method = wire.method;
    }

    const parsedParams = JsonObjectSchema.safeParse(wire.params);

    if (parsedParams.success) {
      normalized.params = parsedParams.data;
    }

    const parsedResult = JsonObjectSchema.safeParse(wire.result);

    if (parsedResult.success) {
      normalized.result = parsedResult.data;
    }

    if (wire.error !== undefined && wire.error !== null) {
      normalized.error = wire.error;
    }

    return normalized;
  });

const parseJsonRpcLine = (line: string): JsonRpcMessage | null => {
  const trimmed = line.trim();

  if (trimmed.length === 0) {
    return null;
  }

  let rawParsed: unknown;

  try {
    rawParsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const validated = JsonRpcWireMessageSchema.safeParse(rawParsed);

  return validated.success ? validated.data : null;
};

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
  toolCallId: z.unknown().optional(),
  name: z.unknown().optional(),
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

const AskQuestionOptionSchema = z.looseObject({
  const: z.string(),
  title: z.string(),
});

const SingleSelectPropertySchema = z.looseObject({
  type: z.literal("string"),
  title: z.string().optional(),
  oneOf: z.array(AskQuestionOptionSchema).min(1),
});

const MultiSelectPropertySchema = z.looseObject({
  type: z.literal("array"),
  title: z.string().optional(),
  items: z.looseObject({
    anyOf: z.array(AskQuestionOptionSchema).min(1),
  }),
});

const OtherPropertySchema = z.looseObject({
  type: z.literal("string"),
});

const RequestedSchemaObjectSchema = z.looseObject({
  type: z.literal("object").optional(),
  properties: z.record(z.string(), JsonValueSchema),
});

class JsonRpcMethodError extends Error {
  readonly code: number | null;

  constructor(message: string, code: number | null) {
    super(message);
    this.name = "JsonRpcMethodError";
    this.code = code;
  }
}

export interface AgyTurnClock {
  now: () => number;
  scheduleTimeout: (callback: () => void, delayMs: number) => () => void;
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

export interface AgyPrintProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
}

export type AgyPrintProcessResult =
  | {
      interrupted: false;
      exitCode: number;
      stdout: string;
      stderr: string;
    }
  | {
      interrupted: true;
      exitCode: number | null;
      stdout: string;
      stderr: string;
    };

export type AgyPrintProcessRunner = (
  args: string[],
  options: AgyPrintProcessOptions
) => Promise<AgyPrintProcessResult>;

export interface CreateAgyTurnTransportDeps {
  spawnAcpProcess?: AgyAcpProcessSpawner;
  runPrintProcess?: AgyPrintProcessRunner;
  clock?: AgyTurnClock;
}

export interface AgentQuestionOption {
  value: string;
  title: string;
}

export type AgentQuestionSelectionMode = "single" | "multi";

export interface AgentQuestion {
  index: number;
  prompt: string;
  selectionMode: AgentQuestionSelectionMode;
  options: AgentQuestionOption[];
  allowOther: boolean;
}

export type AgentQuestionAnswer =
  | {
      status: "answered";
      questionIndex: number;
      selectedValues: readonly string[];
      otherText: string | null;
    }
  | {
      status: "skipped";
      questionIndex: number;
    };

export interface AgyTurnAgentQuestionRequest {
  round: number;
  message: string;
  precedingContext: string;
  questions: AgentQuestion[];
  signal: AbortSignal;
}

export type AgyTurnAgentQuestionDecision =
  | {
      kind: "answer";
      answers: readonly AgentQuestionAnswer[];
    }
  | {
      kind: "unattended-reject";
      message: string;
    }
  | {
      kind: "cancel";
    };

interface AgyTurnBaseOptions {
  model: string;
  timeoutSeconds: number;
  cwd: string;
  auth: ResolvedGitHubAuth;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
  redactor?: SecretRedactor;
  onStderr?: (stderr: string) => void;
}

export interface AgyPromptTurnOptions extends AgyTurnBaseOptions {
  permissions: PromptPermissions;
  promptText: string;
  slashCommands?: readonly string[];
  addDirs?: readonly string[];
  conversationId?: string;
  onSessionEstablished?: (sessionId: string) => void | Promise<void>;
  onAgentQuestion?: (
    request: AgyTurnAgentQuestionRequest
  ) => Promise<AgyTurnAgentQuestionDecision>;
  onNonAskQuestionDeclined?: (warning: string) => void;
}

export interface AgySummarizeTurnOptions extends AgyTurnBaseOptions {
  conversationId: string;
}

export type AgyTurnFailureKind =
  | "spawn-error"
  | "malformed-json"
  | "agy-error"
  | "permission-denied"
  | "empty-response"
  | "interrupted"
  | "unattended-agent-question"
  | "timeout";

export interface AgyTurnFailure {
  ok: false;
  kind: AgyTurnFailureKind;
  message: string;
  exitCode: number | null;
  status: string | null;
  finishedReason: string | null;
  agyError: AgyStructuredError | null;
  deniedActions: AgyDeniedAction[];
  stdout: string;
  stderr: string;
  excerpt: string | null;
  activeExecutionMs: number;
  humanWaitMs: number;
}

export interface AgyPromptTurnSuccess {
  ok: true;
  conversationId: string;
  response: string;
  stderr: string;
  activeExecutionMs: number;
  humanWaitMs: number;
}

export type AgyPromptTurnResult = AgyPromptTurnSuccess | AgyTurnFailure;

export interface AgySummarizeTurnSuccess {
  ok: true;
  conversationId: string;
  summary: string;
  stderr: string;
  durationSeconds: number | null;
  numTurns: number | null;
}

export type AgySummarizeTurnResult = AgySummarizeTurnSuccess | AgyTurnFailure;

export interface AgyTurnTransport {
  promptTurn: (options: AgyPromptTurnOptions) => Promise<AgyPromptTurnResult>;
  summarizeTurn: (
    options: AgySummarizeTurnOptions
  ) => Promise<AgySummarizeTurnResult>;
}

const DEFAULT_CLOCK: AgyTurnClock = {
  now: () => Date.now(),
  scheduleTimeout: (callback, delayMs) => {
    const handle = globalThis.setTimeout(callback, delayMs);

    return () => {
      globalThis.clearTimeout(handle);
    };
  },
};

interface PauseableTimerElapsed {
  activeMs: number;
  pausedMs: number;
}

interface PauseableTimer {
  start: () => void;
  pause: () => void;
  stop: () => PauseableTimerElapsed;
}

const createPauseableTimer = (options: {
  timeoutMs: number;
  onTimeout: () => void;
  clock?: AgyTurnClock;
}): PauseableTimer => {
  const clock = options.clock ?? DEFAULT_CLOCK;
  let remainingMs = Math.max(0, options.timeoutMs);
  let activeStartedAt: number | null = null;
  let pausedStartedAt: number | null = null;
  let totalActiveMs = 0;
  let totalPausedMs = 0;
  let cancelScheduledTimer: (() => void) | null = null;
  let expired = false;
  let stopped = false;

  const clearScheduledTimer = (): void => {
    if (cancelScheduledTimer !== null) {
      cancelScheduledTimer();
      cancelScheduledTimer = null;
    }
  };

  const start = (): void => {
    if (stopped || expired || activeStartedAt !== null) {
      return;
    }

    const now = clock.now();

    if (pausedStartedAt !== null) {
      totalPausedMs += Math.max(0, now - pausedStartedAt);
      pausedStartedAt = null;
    }

    if (remainingMs <= 0) {
      expired = true;
      options.onTimeout();

      return;
    }

    activeStartedAt = now;
    cancelScheduledTimer = clock.scheduleTimeout(() => {
      cancelScheduledTimer = null;

      if (stopped || expired) {
        return;
      }

      const firedAt = clock.now();

      if (activeStartedAt !== null) {
        totalActiveMs += Math.max(0, firedAt - activeStartedAt);
        activeStartedAt = null;
      }

      remainingMs = 0;
      expired = true;
      options.onTimeout();
    }, remainingMs);
  };

  const pause = (): void => {
    if (stopped || expired || activeStartedAt === null) {
      return;
    }

    const now = clock.now();
    const elapsed = Math.max(0, now - activeStartedAt);
    totalActiveMs += elapsed;
    remainingMs = Math.max(0, remainingMs - elapsed);
    activeStartedAt = null;
    pausedStartedAt = now;
    clearScheduledTimer();
  };

  const stop = (): PauseableTimerElapsed => {
    if (stopped) {
      return {
        activeMs: Math.round(totalActiveMs),
        pausedMs: Math.round(totalPausedMs),
      };
    }

    stopped = true;
    clearScheduledTimer();
    const now = clock.now();

    if (activeStartedAt !== null) {
      const elapsed = Math.max(0, now - activeStartedAt);
      totalActiveMs += elapsed;
      remainingMs = Math.max(0, remainingMs - elapsed);
      activeStartedAt = null;
    }

    if (pausedStartedAt !== null) {
      totalPausedMs += Math.max(0, now - pausedStartedAt);
      pausedStartedAt = null;
    }

    return {
      activeMs: Math.round(totalActiveMs),
      pausedMs: Math.round(totalPausedMs),
    };
  };

  return { start, pause, stop };
};

const parseAgyErrorFromStderr = (stderr: string): AgyStructuredError | null => {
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

const GLOBAL_SKILL_READ_ACTIONS = new Set(["read_file", "read"]);

const GLOBAL_SKILL_PERMISSION_REMEDIATION_HINT =
  'For user-global skills under `.agents/skills/` or `.gemini/skills/`, install them under `~/.gemini/config/skills/` (the Antigravity-recommended shared path), add `read_file(<abs-path>)` to `permissions.allow` in `agy` `settings.json`, or switch the Step to `permissions: "auto"`.';

const BROWSER_PERMISSION_REMEDIATION_HINT =
  'For `/browser` verification, add `"execute_url(localhost)"` and `"execute_url(127.0.0.1)"` to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` (or switch the Step to `permissions: "dangerously-skip"`).';

const hasGlobalSkillReadDenial = (
  deniedActions: readonly AgyDeniedAction[]
): boolean =>
  deniedActions.some((entry) => {
    const action = entry.action?.trim().toLowerCase() ?? "";

    if (!GLOBAL_SKILL_READ_ACTIONS.has(action)) {
      return false;
    }

    const displayName = (entry.display_name ?? "").replaceAll("\\", "/");

    return (
      displayName.includes(".agents/skills/") ||
      displayName.includes(".gemini/skills/")
    );
  });

const hasBrowserPermissionDenial = (
  deniedActions: readonly AgyDeniedAction[]
): boolean =>
  deniedActions.some((entry) => {
    const action = entry.action?.trim().toLowerCase() ?? "";
    const displayName = entry.display_name?.trim().toLowerCase() ?? "";

    return (
      action === "execute_url" ||
      action.startsWith("mcp_chrome_devtools_") ||
      displayName.includes("execute_url") ||
      displayName.includes("mcp_chrome_devtools_")
    );
  });

const buildPermissionRemediationHint = (
  permissions: PromptPermissions,
  deniedActions: readonly AgyDeniedAction[]
): string => {
  if (permissions === "dangerously-skip") {
    return "Check explicit `permissions.deny` rules in `agy` settings as well as Workspace/Enterprise Admin Control ceilings (or permission requests offering no allow option).";
  }

  const hints = [
    permissions === "auto"
      ? 'Add `permissions.allow` rules in `agy` settings, verify whether your account supports `agy --mode auto` (Workspace/Enterprise accounts may fall back to `request-review`), or switch this step\'s `permissions` to `"dangerously-skip"`.'
      : 'Switch this step\'s `permissions` to `"auto"` (or `"dangerously-skip"`) in Hopper Config, or add `permissions.allow` rules in `agy` settings.',
  ];

  if (permissions !== "auto" && hasGlobalSkillReadDenial(deniedActions)) {
    hints.push(GLOBAL_SKILL_PERMISSION_REMEDIATION_HINT);
  }

  if (hasBrowserPermissionDenial(deniedActions)) {
    hints.push(BROWSER_PERMISSION_REMEDIATION_HINT);
  }

  return hints.join(" ");
};

const buildPermissionDeniedMessage = (
  permissions: PromptPermissions,
  deniedActions: readonly AgyDeniedAction[],
  redactor: SecretRedactor
): string => {
  const summary = formatDeniedActionsSummary(deniedActions);
  const hint = buildPermissionRemediationHint(permissions, deniedActions);

  return redactor.redact(
    `\`agy\` prompt turn denied actions under \`permissions: "${permissions}"\`: ${summary}. ${hint}`
  );
};

const computeFailureExcerpt = (input: {
  kind: AgyTurnFailureKind;
  agyError: AgyStructuredError | null;
  stdout: string;
  stderr: string;
  extractedResponse: string | null;
}): string | null => {
  if (input.kind === "permission-denied") {
    if (input.stderr.trim().length > 0) {
      return input.stderr;
    }

    if (
      input.extractedResponse !== null &&
      input.extractedResponse.trim().length > 0
    ) {
      return input.extractedResponse;
    }

    return null;
  }

  if (input.agyError !== null) {
    if (
      input.agyError.short_error !== undefined &&
      input.agyError.short_error.trim().length > 0
    ) {
      return input.agyError.short_error;
    }

    if (
      input.agyError.reason !== undefined &&
      input.agyError.reason.trim().length > 0
    ) {
      return input.agyError.reason;
    }
  }

  if (input.stderr.trim().length > 0) {
    return input.stderr;
  }

  if (input.stdout.trim().length > 0) {
    return input.stdout;
  }

  return null;
};

interface InternalParsedQuestion {
  index: number;
  key: string;
  otherKey: string | null;
  prompt: string;
  selectionMode: AgentQuestionSelectionMode;
  options: AgentQuestionOption[];
}

const resolveOtherKey = (
  properties: Record<string, JsonValue>,
  key: string
): string | null => {
  const candidateKey = `${key}_other`;

  if (!Object.hasOwn(properties, candidateKey)) {
    return null;
  }

  return OtherPropertySchema.safeParse(properties[candidateKey]).success
    ? candidateKey
    : null;
};

const buildInternalParsedQuestion = (input: {
  index: number;
  key: string;
  otherKey: string | null;
  title: string | undefined;
  selectionMode: AgentQuestionSelectionMode;
  rawOptions: readonly { const: string; title: string }[];
  redactor: SecretRedactor;
}): InternalParsedQuestion => ({
  index: input.index,
  key: input.key,
  otherKey: input.otherKey,
  prompt: input.redactor.redact(
    input.title !== undefined && input.title.length > 0
      ? input.title
      : `Question ${input.index}`
  ),
  selectionMode: input.selectionMode,
  options: input.rawOptions.map((option) => ({
    value: option.const,
    title: input.redactor.redact(option.title),
  })),
});

const parseAskQuestionSchema = (
  requestedSchema: JsonValue | undefined,
  redactor: SecretRedactor
): InternalParsedQuestion[] => {
  const parsedRoot = RequestedSchemaObjectSchema.safeParse(requestedSchema);

  if (!parsedRoot.success) {
    return [];
  }

  const { properties } = parsedRoot.data;
  const parsed: InternalParsedQuestion[] = [];

  for (const [key, propertyValue] of Object.entries(properties)) {
    const match = QUESTION_KEY_PATTERN.exec(key);

    if (match === null) {
      continue;
    }

    const index = Math.trunc(Number(match.groups?.index ?? "0"));
    const otherKey = resolveOtherKey(properties, key);
    const singleResult = SingleSelectPropertySchema.safeParse(propertyValue);

    if (singleResult.success) {
      parsed.push(
        buildInternalParsedQuestion({
          index,
          key,
          otherKey,
          title: singleResult.data.title,
          selectionMode: "single",
          rawOptions: singleResult.data.oneOf,
          redactor,
        })
      );

      continue;
    }

    const multiResult = MultiSelectPropertySchema.safeParse(propertyValue);

    if (multiResult.success) {
      parsed.push(
        buildInternalParsedQuestion({
          index,
          key,
          otherKey,
          title: multiResult.data.title,
          selectionMode: "multi",
          rawOptions: multiResult.data.items.anyOf,
          redactor,
        })
      );
    }
  }

  parsed.sort((left, right) => left.index - right.index);

  return parsed;
};

const toPublicAgentQuestions = (
  questions: readonly InternalParsedQuestion[]
): AgentQuestion[] =>
  questions.map((question) => ({
    index: question.index,
    prompt: question.prompt,
    selectionMode: question.selectionMode,
    options: question.options,
    allowOther: question.otherKey !== null,
  }));

const isAskQuestionElicitation = (input: {
  mode?: string;
  toolCallName?: string;
  questions: readonly InternalParsedQuestion[];
}): boolean => {
  if (input.mode !== "form" || input.questions.length === 0) {
    return false;
  }

  return (
    input.toolCallName === "ask_question" || input.toolCallName === undefined
  );
};

const encodeAskQuestionWireResponse = (
  answers: readonly AgentQuestionAnswer[],
  questionsByIndex: ReadonlyMap<number, InternalParsedQuestion>
): JsonObject => {
  const content: Record<string, string | string[]> = {};
  let answeredCount = 0;

  for (const entry of answers) {
    if (entry.status === "skipped") {
      continue;
    }

    const question = questionsByIndex.get(entry.questionIndex);

    if (question === undefined) {
      continue;
    }

    let entryWroteField = false;

    if (question.selectionMode === "single") {
      const [firstValue] = entry.selectedValues;

      if (firstValue !== undefined && firstValue.length > 0) {
        content[question.key] = firstValue;
        entryWroteField = true;
      }
    } else if (entry.selectedValues.length > 0) {
      content[question.key] = [...entry.selectedValues];
      entryWroteField = true;
    }

    if (
      question.otherKey !== null &&
      entry.otherText !== null &&
      entry.otherText.length > 0
    ) {
      content[question.otherKey] = entry.otherText;
      entryWroteField = true;
    }

    if (entryWroteField) {
      answeredCount += 1;
    }
  }

  if (answeredCount === 0) {
    return { action: "decline" };
  }

  return { action: "accept", content };
};

const buildAgyAcpArgs = (
  permissions: PromptPermissions,
  addDirs?: readonly string[]
): string[] => {
  const args =
    permissions === "dangerously-skip"
      ? ["agy", "acp", "--dangerously-skip-permissions"]
      : ["agy", "acp"];

  if (permissions === "auto") {
    for (const dir of addDirs ?? []) {
      args.push("--add-dir", dir);
    }
  }

  return args;
};

const HOPPER_TURN_SENTINEL = "<hopper-turn />";

const buildAcpPromptBlocks = (
  promptText: string,
  slashCommands?: readonly string[]
): JsonObject[] => {
  const headerText =
    slashCommands !== undefined && slashCommands.length > 0
      ? slashCommands.join(" ")
      : HOPPER_TURN_SENTINEL;

  return [
    { type: "text", text: headerText },
    { type: "text", text: promptText },
  ];
};

const defaultAgyAcpProcessSpawner: AgyAcpProcessSpawner = (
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

type SendAcpRequest = (
  method: string,
  params: JsonObject
) => Promise<JsonObject>;

interface PendingRpcRequest {
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
}

const parseStringField = (record: JsonObject, key: string): string | null => {
  const parsed = NonEmptyStringSchema.safeParse(record[key]);

  return parsed.success ? parsed.data : null;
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

const buildTurnErrorMessage = (input: {
  label: string;
  exitCode: number | null;
  statusDetail: string | null;
  reasonDetail: string | null;
  fallbackDetail: string | null;
  agyError: AgyStructuredError | null;
  deniedActions: readonly AgyDeniedAction[];
  redactedStderr: string;
  redactor: SecretRedactor;
}): string => {
  const details: string[] = [];

  if (input.exitCode !== null && input.exitCode !== 0) {
    details.push(`exited with code ${input.exitCode}`);
  }

  if (input.statusDetail !== null) {
    details.push(input.statusDetail);
  }

  if (input.reasonDetail !== null) {
    details.push(input.reasonDetail);
  }

  if (input.deniedActions.length > 0) {
    details.push(
      `denied_actions=${formatDeniedActionsSummary(input.deniedActions)}`
    );
  }

  if (input.agyError !== null) {
    details.push(`AGY_ERROR (${formatAgyErrorSummary(input.agyError)})`);
  } else if (
    input.fallbackDetail !== null &&
    input.fallbackDetail.trim().length > 0
  ) {
    details.push(input.redactor.redact(input.fallbackDetail.trim()));
  } else if (input.redactedStderr.trim().length > 0) {
    details.push(input.redactedStderr.trim());
  }

  if (details.length === 0) {
    return `${input.label} failed.`;
  }

  return input.redactor.redact(`${input.label} failed: ${details.join("; ")}.`);
};

interface FailurePayloadBase {
  exitCode: number | null;
  status: string | null;
  finishedReason: string | null;
  agyError: AgyStructuredError | null;
  deniedActions: AgyDeniedAction[];
  stdout: string;
  stderr: string;
  extractedResponse: string | null;
  activeExecutionMs: number;
  humanWaitMs: number;
}

const buildTurnFailure = (
  base: FailurePayloadBase,
  kind: AgyTurnFailureKind,
  message: string,
  excerptOverride?: string
): AgyTurnFailure => ({
  ok: false,
  kind,
  message,
  exitCode: base.exitCode,
  status: base.status,
  finishedReason: base.finishedReason,
  agyError: base.agyError,
  deniedActions: base.deniedActions,
  stdout: base.stdout,
  stderr: base.stderr,
  excerpt:
    excerptOverride ??
    computeFailureExcerpt({
      kind,
      agyError: base.agyError,
      stdout: base.stdout,
      stderr: base.stderr,
      extractedResponse: base.extractedResponse,
    }),
  activeExecutionMs: base.activeExecutionMs,
  humanWaitMs: base.humanWaitMs,
});

const createEmptyFailure = (
  kind: AgyTurnFailureKind,
  message: string
): AgyTurnFailure =>
  buildTurnFailure(
    {
      exitCode: null,
      status: null,
      finishedReason: null,
      agyError: null,
      deniedActions: [],
      stdout: "",
      stderr: "",
      extractedResponse: null,
      activeExecutionMs: 0,
      humanWaitMs: 0,
    },
    kind,
    message
  );

const establishAcpSession = async (
  sendRequest: SendAcpRequest,
  options: AgyPromptTurnOptions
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
  options: AgyPromptTurnOptions,
  request: AgyTurnAgentQuestionRequest
): Promise<AgyTurnAgentQuestionDecision> => {
  if (options.onAgentQuestion === undefined) {
    return {
      kind: "unattended-reject",
      message: "Agent asked a question during an unattended run.",
    };
  }

  try {
    return await options.onAgentQuestion(request);
  } catch (error) {
    if (
      request.signal.aborted ||
      isAnySignalAborted(options.signal, options.forceKillSignal)
    ) {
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
  let forceKilled = false;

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
    if (forceKilled || isClosed() || termTimer !== null || killTimer !== null) {
      return;
    }

    termTimer = setTimeout(() => {
      termTimer = null;

      if (forceKilled || isClosed()) {
        return;
      }

      proc.killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;

        if (!forceKilled && !isClosed()) {
          proc.killGroup("SIGKILL");
        }
      }, gracePeriodMs);
    }, gracePeriodMs);
  };

  const forceKill = (): void => {
    if (forceKilled) {
      return;
    }

    forceKilled = true;
    clear();

    if (!isClosed()) {
      proc.killGroup("SIGKILL");
    }
  };

  return { clear, schedule, forceKill };
};

const findPermissionOptionId = (
  options: readonly z.infer<typeof PermissionOptionSchema>[],
  kind: "allow_once" | "allow_always" | "reject_once"
): string | null => {
  const match = options.find(
    (opt) =>
      opt.kind === kind &&
      opt.optionId !== undefined &&
      opt.optionId.trim().length > 0
  );

  return match?.optionId ?? null;
};

const findAutoApproveOptionId = (
  options: readonly z.infer<typeof PermissionOptionSchema>[]
): string | null =>
  findPermissionOptionId(options, "allow_once") ??
  findPermissionOptionId(options, "allow_always");

const handleAcpPermissionRequest = (
  msg: JsonRpcMessage,
  permissions: PromptPermissions,
  deniedActions: AgyDeniedAction[],
  redactor: SecretRedactor,
  sendJsonRpc: (payload: JsonObject) => void
): void => {
  if (msg.id === undefined) {
    return;
  }

  const requestId = msg.id;

  const sendPermissionSelection = (optionId: string): void => {
    sendJsonRpc({
      id: requestId,
      result: {
        outcome: {
          outcome: "selected",
          optionId,
        },
      },
    });
  };

  const parsedParams = RequestPermissionParamsSchema.safeParse(
    msg.params ?? {}
  );

  const permissionOptions = parsedParams.success
    ? (parsedParams.data.options ?? [])
    : [];

  if (permissions === "dangerously-skip") {
    const approveOptionId = findAutoApproveOptionId(permissionOptions);

    if (approveOptionId !== null) {
      sendPermissionSelection(approveOptionId);

      return;
    }
  }

  const toolCall = parsedParams.success
    ? parsedParams.data.toolCall
    : undefined;

  const rawAction = toolCall?.name ?? toolCall?.kind ?? "unknown";
  const rawDisplayName = toolCall?.title ?? rawAction;

  deniedActions.push({
    action: redactor.redact(rawAction),
    display_name: redactor.redact(rawDisplayName),
  });

  const rejectOption =
    findPermissionOptionId(permissionOptions, "reject_once") ?? "deny";

  sendPermissionSelection(rejectOption);
};

const isAgySoftQuotaWarningBanner = (trimmedResponse: string): boolean => {
  if (
    trimmedResponse.length === 0 ||
    trimmedResponse.length > SOFT_QUOTA_BANNER_MAX_LENGTH
  ) {
    return false;
  }

  if (
    PARAGRAPH_BREAK_PATTERN.test(trimmedResponse) ||
    CODE_FENCE_PATTERN.test(trimmedResponse)
  ) {
    return false;
  }

  if (
    trimmedResponse.split(LINE_SPLIT_PATTERN).length >
    SOFT_QUOTA_BANNER_MAX_LINES
  ) {
    return false;
  }

  return SOFT_QUOTA_BANNER_PATTERN.test(trimmedResponse);
};

const handleAcpSessionUpdate = (
  params: JsonObject,
  state: Pick<
    AcpSessionState,
    | "toolCallCount"
    | "toolCallNames"
    | "allTextChunks"
    | "contextSinceLastQuestion"
  >
): void => {
  const rawUpdate = params.update;
  const toolCallUpdate = ToolCallUpdateSchema.safeParse(rawUpdate);

  if (toolCallUpdate.success) {
    state.toolCallCount += 1;
    const { toolCallId, name } = toolCallUpdate.data;
    const parsedToolCallId = JsonStringSchema.safeParse(toolCallId);
    const parsedName = JsonStringSchema.safeParse(name);

    if (parsedToolCallId.success && parsedName.success) {
      state.toolCallNames.set(parsedToolCallId.data, parsedName.data);
    }

    return;
  }

  const chunkUpdate = AgentMessageChunkUpdateSchema.safeParse(rawUpdate);

  if (
    chunkUpdate.success &&
    chunkUpdate.data.content?.type === "text" &&
    chunkUpdate.data.content.text !== undefined
  ) {
    state.allTextChunks.push(chunkUpdate.data.content.text);
    state.contextSinceLastQuestion.push(chunkUpdate.data.content.text);
  }
};

const resolveAcpSessionOrError = (input: {
  failureBase: FailurePayloadBase;
  sessionId: string | null;
  protocolErrorMessage: string | null;
  toolCallCount: number;
  redactor: SecretRedactor;
}):
  | { ok: true; sessionId: string }
  | { ok: false; failure: AgyTurnFailure } => {
  const {
    exitCode,
    finishedReason: stopReason,
    agyError,
    deniedActions,
    stdout: redactedResponse,
    stderr: redactedStderr,
  } = input.failureBase;

  const hasMissingStopReason = stopReason === null;

  const hasNonEndTurnStop = stopReason !== null && stopReason !== "end_turn";

  const hasNonZeroExit = exitCode !== null && exitCode !== 0;

  if (
    input.protocolErrorMessage !== null ||
    hasNonZeroExit ||
    hasNonEndTurnStop ||
    hasMissingStopReason ||
    input.sessionId === null ||
    agyError !== null
  ) {
    let reasonDetail: string | null = null;

    if (hasNonEndTurnStop) {
      reasonDetail = `stopReason=${stopReason}`;
    } else if (
      hasMissingStopReason &&
      input.protocolErrorMessage === null &&
      !hasNonZeroExit &&
      input.sessionId !== null &&
      agyError === null
    ) {
      reasonDetail = "missing stopReason";
    }

    return {
      ok: false,
      failure: buildTurnFailure(
        input.failureBase,
        "agy-error",
        buildTurnErrorMessage({
          label: "`agy acp` prompt turn",
          exitCode,
          statusDetail: null,
          reasonDetail,
          fallbackDetail: input.protocolErrorMessage,
          agyError,
          deniedActions,
          redactedStderr,
          redactor: input.redactor,
        })
      ),
    };
  }

  if (
    input.toolCallCount === 0 &&
    isAgySoftQuotaWarningBanner(redactedResponse)
  ) {
    return {
      ok: false,
      failure: buildTurnFailure(
        input.failureBase,
        "agy-error",
        `\`agy acp\` prompt turn failed: ${redactedResponse}`,
        redactedResponse
      ),
    };
  }

  return { ok: true, sessionId: input.sessionId };
};

const classifyAcpTurnResult = (input: {
  options: AgyPromptTurnOptions;
  redactor: SecretRedactor;
  sessionId: string | null;
  stopReason: string | null;
  exitCode: number | null;
  cancelledBySignal: boolean;
  unattendedRejectionMessage: string | null;
  timedOut: boolean;
  spawnErrorMessage: string | null;
  protocolErrorMessage: string | null;
  toolCallCount: number;
  deniedActions: AgyDeniedAction[];
  allTextChunks: readonly string[];
  stderrChunks: readonly string[];
  activeExecutionMs: number;
  humanWaitMs: number;
}): AgyPromptTurnResult => {
  const redactedResponse = input.redactor.redact(
    input.allTextChunks.join("").trim()
  );

  const redactedStderr = input.redactor.redact(input.stderrChunks.join(""));
  const agyError = parseAgyErrorFromStderr(redactedStderr);

  const failureBase: FailurePayloadBase = {
    exitCode: input.exitCode,
    status: null,
    finishedReason: input.stopReason,
    agyError,
    deniedActions: input.deniedActions,
    stdout: redactedResponse,
    stderr: redactedStderr,
    extractedResponse: redactedResponse.length > 0 ? redactedResponse : null,
    activeExecutionMs: input.activeExecutionMs,
    humanWaitMs: input.humanWaitMs,
  };

  if (
    input.cancelledBySignal ||
    isAnySignalAborted(input.options.signal, input.options.forceKillSignal)
  ) {
    return buildTurnFailure(
      failureBase,
      "interrupted",
      "`agy` prompt turn was interrupted."
    );
  }

  if (input.unattendedRejectionMessage !== null) {
    return buildTurnFailure(
      failureBase,
      "unattended-agent-question",
      input.unattendedRejectionMessage
    );
  }

  if (input.timedOut) {
    return buildTurnFailure(
      failureBase,
      "timeout",
      `\`agy\` prompt turn timed out after ${input.options.timeoutSeconds}s of active execution.`
    );
  }

  if (input.spawnErrorMessage !== null) {
    return buildTurnFailure(
      failureBase,
      "spawn-error",
      `Failed to execute \`agy acp\`: ${input.redactor.redact(input.spawnErrorMessage)}`
    );
  }

  const sessionOrError = resolveAcpSessionOrError({
    failureBase,
    sessionId: input.sessionId,
    protocolErrorMessage: input.protocolErrorMessage,
    toolCallCount: input.toolCallCount,
    redactor: input.redactor,
  });

  if (!sessionOrError.ok) {
    return sessionOrError.failure;
  }

  if (input.deniedActions.length > 0) {
    return buildTurnFailure(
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
    conversationId: sessionOrError.sessionId,
    response: redactedResponse,
    stderr: redactedStderr,
    activeExecutionMs: input.activeExecutionMs,
    humanWaitMs: input.humanWaitMs,
  };
};

interface AcpSessionState {
  sessionId: string | null;
  stopReason: string | null;
  acpCancelSent: boolean;
  timedOut: boolean;
  cancelledBySignal: boolean;
  unattendedRejectionMessage: string | null;
  spawnErrorMessage: string | null;
  protocolErrorMessage: string | null;
  roundCount: number;
  toolCallCount: number;
  closed: boolean;
  promptRequestId: number | null;
  promptSettled: boolean;
  activeQuestionPromise: Promise<void> | null;
  contextSinceLastQuestion: string[];
  readonly pending: Map<number, PendingRpcRequest>;
  readonly toolCallNames: Map<string, string>;
  readonly deniedActions: AgyDeniedAction[];
  readonly allTextChunks: string[];
  readonly stderrChunks: string[];
}

const createInitialAcpSessionState = (): AcpSessionState => ({
  sessionId: null,
  stopReason: null,
  acpCancelSent: false,
  timedOut: false,
  cancelledBySignal: false,
  unattendedRejectionMessage: null,
  spawnErrorMessage: null,
  protocolErrorMessage: null,
  roundCount: 0,
  toolCallCount: 0,
  closed: false,
  promptRequestId: null,
  promptSettled: false,
  activeQuestionPromise: null,
  contextSinceLastQuestion: [],
  pending: new Map<number, PendingRpcRequest>(),
  toolCallNames: new Map<string, string>(),
  deniedActions: [],
  allTextChunks: [],
  stderrChunks: [],
});

const combineQuestionSignal = (
  turnSignal: AbortSignal,
  externalSignal?: AbortSignal,
  forceKillSignal?: AbortSignal
): AbortSignal => {
  const signals: AbortSignal[] = [turnSignal];

  if (externalSignal !== undefined) {
    signals.push(externalSignal);
  }

  if (forceKillSignal !== undefined) {
    signals.push(forceKillSignal);
  }

  return signals.length === 1 ? turnSignal : AbortSignal.any(signals);
};

const isTurnTearingDown = (
  state: AcpSessionState,
  turnSignal: AbortSignal,
  options: AgyPromptTurnOptions
): boolean =>
  state.closed ||
  state.promptSettled ||
  turnSignal.aborted ||
  state.cancelledBySignal ||
  state.timedOut ||
  state.unattendedRejectionMessage !== null ||
  isAnySignalAborted(options.signal, options.forceKillSignal);

const createAcpElicitationHandler =
  (ctx: {
    options: AgyPromptTurnOptions;
    state: AcpSessionState;
    redactor: SecretRedactor;
    timer: PauseableTimer;
    turnSignal: AbortSignal;
    questionSignal: AbortSignal;
    sendJsonRpc: (payload: JsonObject) => void;
    sendSessionCancel: () => void;
    scheduleTeardown: () => void;
  }) =>
  async (msg: JsonRpcMessage): Promise<void> => {
    if (
      msg.id === undefined ||
      isTurnTearingDown(ctx.state, ctx.turnSignal, ctx.options)
    ) {
      return;
    }

    const requestId = msg.id;

    const parsedParams = ElicitationCreateParamsSchema.safeParse(
      msg.params ?? {}
    );

    const params = parsedParams.success ? parsedParams.data : {};
    const toolCallId = params.toolCallId ?? null;

    const toolCallName =
      toolCallId === null ? undefined : ctx.state.toolCallNames.get(toolCallId);

    const internalQuestions = parseAskQuestionSchema(
      params.requestedSchema,
      ctx.redactor
    );

    const message = params.message ?? "The agent has a question.";

    if (
      !isAskQuestionElicitation({
        mode: params.mode,
        toolCallName,
        questions: internalQuestions,
      })
    ) {
      if (ctx.state.activeQuestionPromise === null) {
        ctx.options.onNonAskQuestionDeclined?.(
          ctx.redactor.redact(
            `Auto-declined non-ask_question elicitation: ${message}`
          )
        );
      }

      ctx.sendJsonRpc({ id: msg.id, result: { action: "decline" } });

      return;
    }

    if (ctx.state.activeQuestionPromise !== null) {
      ctx.sendJsonRpc({ id: msg.id, result: { action: "decline" } });

      return;
    }

    const runQuestion = async (): Promise<void> => {
      ctx.state.roundCount += 1;

      const precedingContext = ctx.redactor.redact(
        ctx.state.contextSinceLastQuestion.join("").trim()
      );

      ctx.state.contextSinceLastQuestion = [];
      ctx.timer.pause();

      const decision = await resolveAgentQuestionDecision(ctx.options, {
        round: ctx.state.roundCount,
        message: ctx.redactor.redact(message),
        precedingContext,
        questions: toPublicAgentQuestions(internalQuestions),
        signal: ctx.questionSignal,
      });

      const externalAborted = isAnySignalAborted(
        ctx.options.signal,
        ctx.options.forceKillSignal
      );

      const turnEndedWithoutExternalCancel =
        (ctx.turnSignal.aborted || ctx.state.closed) &&
        !externalAborted &&
        !ctx.state.cancelledBySignal;

      if (turnEndedWithoutExternalCancel) {
        return;
      }

      if (
        decision.kind === "cancel" ||
        ctx.state.cancelledBySignal ||
        externalAborted
      ) {
        ctx.state.cancelledBySignal = true;
        ctx.sendSessionCancel();
        ctx.scheduleTeardown();

        return;
      }

      if (decision.kind === "unattended-reject") {
        ctx.state.unattendedRejectionMessage = ctx.redactor.redact(
          decision.message
        );
        ctx.sendSessionCancel();
        ctx.scheduleTeardown();

        return;
      }

      const questionsByIndex = new Map<number, InternalParsedQuestion>();

      for (const question of internalQuestions) {
        questionsByIndex.set(question.index, question);
      }

      ctx.timer.start();
      ctx.sendJsonRpc({
        id: requestId,
        result: encodeAskQuestionWireResponse(
          decision.answers,
          questionsByIndex
        ),
      });
    };

    const questionPromise = runQuestion().finally(() => {
      if (ctx.state.activeQuestionPromise === questionPromise) {
        ctx.state.activeQuestionPromise = null;
      }
    });

    ctx.state.activeQuestionPromise = questionPromise;
    await questionPromise;
  };

const settleAcpPendingResponse = (
  state: AcpSessionState,
  msg: JsonRpcMessage
): boolean => {
  const parsedId = NumberIdSchema.safeParse(msg.id);

  if (
    !parsedId.success ||
    msg.method !== undefined ||
    !state.pending.has(parsedId.data)
  ) {
    return false;
  }

  if (parsedId.data === state.promptRequestId) {
    state.promptSettled = true;
  }

  const waiter = state.pending.get(parsedId.data);
  state.pending.delete(parsedId.data);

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

const createAcpLineDispatcher =
  (ctx: {
    permissions: PromptPermissions;
    state: AcpSessionState;
    redactor: SecretRedactor;
    sendJsonRpc: (payload: JsonObject) => void;
    onElicitation: (msg: JsonRpcMessage) => Promise<void>;
  }) =>
  (line: string): void => {
    const msg = parseJsonRpcLine(line);

    if (msg === null) {
      return;
    }

    if (settleAcpPendingResponse(ctx.state, msg)) {
      return;
    }

    if (msg.method === "session/update") {
      if (msg.params !== undefined) {
        handleAcpSessionUpdate(msg.params, ctx.state);
      }

      return;
    }

    if (msg.method === "session/request_permission") {
      handleAcpPermissionRequest(
        msg,
        ctx.permissions,
        ctx.state.deniedActions,
        ctx.redactor,
        ctx.sendJsonRpc
      );

      return;
    }

    if (msg.method === "elicitation/create") {
      void ctx.onElicitation(msg);

      return;
    }

    if (msg.method !== undefined && msg.id !== undefined) {
      ctx.sendJsonRpc({
        id: msg.id,
        error: {
          code: JSON_RPC_METHOD_NOT_FOUND,
          message: `Method not found: ${msg.method}`,
        },
      });
    }
  };

const recordPrematurePromptEndIfQuestionActive = (
  state: AcpSessionState
): void => {
  if (
    state.activeQuestionPromise === null ||
    state.protocolErrorMessage !== null ||
    state.cancelledBySignal ||
    state.timedOut ||
    state.unattendedRejectionMessage !== null
  ) {
    return;
  }

  state.protocolErrorMessage =
    "`agy acp` ended the prompt turn while an Agent Question was still awaiting a response";
};

const runAcpPromptTurn = async (
  options: AgyPromptTurnOptions,
  deps: {
    spawnAcpProcess: AgyAcpProcessSpawner;
    clock?: AgyTurnClock;
  }
): Promise<AgyPromptTurnResult> => {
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

  const args = buildAgyAcpArgs(options.permissions, options.addDirs);
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);

  let proc: AgyAcpProcessHandle;

  try {
    proc = deps.spawnAcpProcess(args, { cwd: options.cwd, env });
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);

    return createEmptyFailure(
      "spawn-error",
      `Failed to execute \`agy acp\`: ${redactor.redact(rawDetail)}`
    );
  }

  const state = createInitialAcpSessionState();
  let nextRequestId = 1;

  const teardown = createAcpTwoStageTeardown(
    proc,
    cancelGracePeriodMs,
    () => state.closed
  );

  const listenerController = new AbortController();
  const turnAbortController = new AbortController();

  const questionSignal = combineQuestionSignal(
    turnAbortController.signal,
    options.signal,
    options.forceKillSignal
  );

  const rejectAllPending = (error: Error): void => {
    for (const waiter of state.pending.values()) {
      waiter.reject(error);
    }

    state.pending.clear();
  };

  const sendJsonRpc = (payload: JsonObject): void => {
    if (state.closed || !proc.stdin.writable) {
      return;
    }

    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    } catch {
      // Ignore write failures if child stdin closed concurrently.
    }
  };

  const isTurnAborted = (): boolean =>
    state.timedOut ||
    state.cancelledBySignal ||
    isAnySignalAborted(options.signal, options.forceKillSignal);

  const closeProcessStdin = (): void => {
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-ended stdin stream.
    }
  };

  const sendRequest: SendAcpRequest = async (method, params) => {
    if (state.closed || isTurnAborted()) {
      throw new Error(
        `Cannot send ACP request \`${method}\` after turn termination.`
      );
    }

    const id = nextRequestId;
    nextRequestId += 1;

    if (method === "session/prompt") {
      state.promptRequestId = id;
    }

    const { promise, resolve, reject } = Promise.withResolvers<JsonObject>();
    state.pending.set(id, { resolve, reject });
    sendJsonRpc({ id, method, params });

    return await promise;
  };

  const sendSessionCancel = (): void => {
    if (state.acpCancelSent || state.sessionId === null) {
      return;
    }

    state.acpCancelSent = true;
    sendJsonRpc({
      method: "session/cancel",
      params: { sessionId: state.sessionId },
    });
  };

  const cancelOrCloseTurn = (): void => {
    if (state.sessionId === null) {
      closeProcessStdin();
    } else {
      sendSessionCancel();
    }

    teardown.schedule();
  };

  const timer = createPauseableTimer({
    timeoutMs: options.timeoutSeconds * 1000,
    clock: deps.clock,
    onTimeout: () => {
      state.timedOut = true;
      cancelOrCloseTurn();
    },
  });

  const handleIncomingLine = createAcpLineDispatcher({
    permissions: options.permissions,
    state,
    redactor,
    sendJsonRpc,
    onElicitation: createAcpElicitationHandler({
      options,
      state,
      redactor,
      timer,
      turnSignal: turnAbortController.signal,
      questionSignal,
      sendJsonRpc,
      sendSessionCancel,
      scheduleTeardown: teardown.schedule,
    }),
  });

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
    state.stderrChunks.push(chunk);
  });

  const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>();

  proc.onError((spawnFailure: Error) => {
    state.closed = true;
    timer.stop();
    turnAbortController.abort();
    teardown.clear();
    state.spawnErrorMessage = spawnFailure.message;
    rejectAllPending(spawnFailure);
    resolveExit({ code: null, signal: null });
  });

  proc.onClose((code: number | null, signal: NodeJS.Signals | null) => {
    state.closed = true;
    timer.stop();
    turnAbortController.abort();

    if (stdoutBuffer.trim().length > 0) {
      handleIncomingLine(stdoutBuffer);
      stdoutBuffer = "";
    }

    if (
      (state.cancelledBySignal ||
        state.timedOut ||
        state.unattendedRejectionMessage !== null) &&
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

  const runTurnPhases = async (): Promise<void> => {
    timer.start();

    if (isTurnAborted()) {
      return;
    }

    const establishedSessionId = await establishAcpSession(
      sendRequest,
      options
    );

    if (isTurnAborted()) {
      return;
    }

    state.sessionId = establishedSessionId;
    await options.onSessionEstablished?.(state.sessionId);

    if (isTurnAborted()) {
      return;
    }

    await applyAcpModelAndMode(
      sendRequest,
      state.sessionId,
      options.model,
      options.permissions
    );

    if (isTurnAborted()) {
      return;
    }

    const promptResponse = await sendRequest("session/prompt", {
      sessionId: state.sessionId,
      prompt: buildAcpPromptBlocks(options.promptText, options.slashCommands),
    });

    state.stopReason = parseStringField(promptResponse, "stopReason");
    recordPrematurePromptEndIfQuestionActive(state);
  };

  const triggerForceKill = (): void => {
    state.cancelledBySignal = true;
    teardown.forceKill();
  };

  const attachTurnSignalListeners = (): void => {
    options.signal?.addEventListener(
      "abort",
      () => {
        state.cancelledBySignal = true;
        cancelOrCloseTurn();
      },
      { once: true, signal: listenerController.signal }
    );
    options.forceKillSignal?.addEventListener("abort", triggerForceKill, {
      once: true,
      signal: listenerController.signal,
    });

    if (options.forceKillSignal?.aborted === true) {
      triggerForceKill();
    } else if (options.signal?.aborted === true) {
      state.cancelledBySignal = true;
      teardown.schedule();
    }
  };

  const beginPostRpcShutdown = (): void => {
    if (state.closed) {
      return;
    }

    closeProcessStdin();

    if (options.forceKillSignal?.aborted === true) {
      triggerForceKill();
    } else {
      teardown.schedule();
    }
  };

  let exitOutcome: { code: number | null; signal: NodeJS.Signals | null };
  let timing: { activeMs: number; pausedMs: number };

  try {
    attachTurnSignalListeners();

    if (!state.cancelledBySignal) {
      try {
        await runTurnPhases();
      } catch (error) {
        if (state.spawnErrorMessage === null) {
          state.protocolErrorMessage =
            error instanceof Error ? error.message : String(error);
        }
      } finally {
        turnAbortController.abort();
      }
    }

    timing = timer.stop();
    beginPostRpcShutdown();
    exitOutcome = await exitPromise;
  } finally {
    listenerController.abort();
    turnAbortController.abort();
    teardown.clear();
  }

  if (proc.isGroupAlive()) {
    proc.killGroup("SIGKILL");
  }

  if (state.activeQuestionPromise !== null) {
    await state.activeQuestionPromise;
  }

  return classifyAcpTurnResult({
    options,
    redactor,
    sessionId: state.sessionId,
    stopReason: state.stopReason,
    exitCode: exitOutcome.code,
    cancelledBySignal: state.cancelledBySignal,
    unattendedRejectionMessage: state.unattendedRejectionMessage,
    timedOut: state.timedOut,
    spawnErrorMessage: state.spawnErrorMessage,
    protocolErrorMessage: state.protocolErrorMessage,
    toolCallCount: state.toolCallCount,
    deniedActions: state.deniedActions,
    allTextChunks: state.allTextChunks,
    stderrChunks: state.stderrChunks,
    activeExecutionMs: timing.activeMs,
    humanWaitMs: timing.pausedMs,
  });
};

const buildIsolatedSummarizeArgs = (
  options: Pick<
    AgySummarizeTurnOptions,
    "model" | "timeoutSeconds" | "conversationId"
  >
): string[] => [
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
  "--mode",
  "auto",
  "--conversation",
  options.conversationId,
];

const defaultAgyPrintProcessRunner: AgyPrintProcessRunner = async (
  args,
  { cwd, env, stdin, signal, forceKillSignal, cancelGracePeriodMs }
): Promise<AgyPrintProcessResult> => {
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

  if (result.status === "signaled" || result.status === "timed_out") {
    return {
      interrupted: false,
      exitCode: 1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  return {
    interrupted: false,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

const tryParsePrintJsonOutput = (
  stdout: string
): { ok: true; data: AgyPrintJsonOutput } | { ok: false; reason: string } => {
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

  const validated = AgyPrintJsonOutputSchema.safeParse(parsedJson);

  if (!validated.success) {
    return {
      ok: false,
      reason: "`agy` JSON output did not match the expected result schema.",
    };
  }

  return { ok: true, data: validated.data };
};

const redactJsonValue = (
  value: JsonValue,
  redactor: SecretRedactor
): JsonValue => {
  const stringResult = JsonStringSchema.safeParse(value);

  if (stringResult.success) {
    return redactor.redact(stringResult.data);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, redactor));
  }

  const objectResult = JsonObjectSchema.safeParse(value);

  if (objectResult.success) {
    const redacted: JsonObject = {};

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

const evaluateParsedSummarizeOutput = (input: {
  exitCode: number;
  output: AgyPrintJsonOutput;
  agyError: AgyStructuredError | null;
  redactedStdout: string;
  redactedStderr: string;
  redactor: SecretRedactor;
}): AgySummarizeTurnResult => {
  const deniedActions = input.output.denied_actions.map((entry) =>
    redactDeniedAction(entry, input.redactor)
  );

  const extractedResponse =
    input.output.response === undefined
      ? null
      : input.redactor.redact(input.output.response);

  const failureBase: FailurePayloadBase = {
    exitCode: input.exitCode,
    status: input.output.status,
    finishedReason: input.output.finished_reason ?? null,
    agyError: input.agyError,
    deniedActions,
    stdout: input.redactedStdout,
    stderr: input.redactedStderr,
    extractedResponse,
    activeExecutionMs: 0,
    humanWaitMs: 0,
  };

  const isSuccess =
    input.exitCode === 0 &&
    input.output.status === "SUCCESS" &&
    input.output.finished_reason === undefined;

  if (!isSuccess) {
    return buildTurnFailure(
      failureBase,
      "agy-error",
      buildTurnErrorMessage({
        label: "`agy` summarization turn",
        exitCode: input.exitCode,
        statusDetail:
          input.output.status === "SUCCESS"
            ? null
            : `status=${input.output.status}`,
        reasonDetail:
          input.output.finished_reason === undefined
            ? null
            : `finished_reason=${input.output.finished_reason}`,
        fallbackDetail: input.output.error ?? null,
        agyError: input.agyError,
        deniedActions,
        redactedStderr: input.redactedStderr,
        redactor: input.redactor,
      })
    );
  }

  if (deniedActions.length > 0) {
    return buildTurnFailure(
      {
        ...failureBase,
        exitCode: 0,
        finishedReason: null,
      },
      "permission-denied",
      buildPermissionDeniedMessage("auto", deniedActions, input.redactor)
    );
  }

  const conversationId = input.output.conversation_id?.trim() ?? "";

  if (conversationId.length === 0) {
    return buildTurnFailure(
      {
        ...failureBase,
        finishedReason: null,
        deniedActions: [],
      },
      "malformed-json",
      "`agy` JSON output succeeded without a valid `conversation_id`."
    );
  }

  const trimmedSummary = (extractedResponse ?? "").trim();

  if (trimmedSummary.length === 0) {
    return buildTurnFailure(
      {
        ...failureBase,
        exitCode: 0,
        status: "SUCCESS",
        finishedReason: null,
        deniedActions: [],
      },
      "empty-response",
      "`agy` summarization turn succeeded with an empty response."
    );
  }

  return {
    ok: true,
    conversationId,
    summary: trimmedSummary,
    stderr: input.redactedStderr,
    durationSeconds: input.output.duration_seconds ?? null,
    numTurns: input.output.num_turns ?? null,
  };
};

const runIsolatedSummarizeTurn = async (
  options: AgySummarizeTurnOptions,
  deps: {
    runPrintProcess: AgyPrintProcessRunner;
  }
): Promise<AgySummarizeTurnResult> => {
  const redactor =
    options.redactor ?? createFallbackSecretRedactor(options.auth, options.env);

  const cancelGracePeriodMs =
    options.cancelGracePeriodMs ?? DEFAULT_CANCEL_GRACE_PERIOD_MS;

  if (isAnySignalAborted(options.signal, options.forceKillSignal)) {
    return createEmptyFailure(
      "interrupted",
      "`agy` summarization turn was interrupted."
    );
  }

  const args = buildIsolatedSummarizeArgs(options);
  const env = buildGitHubChildEnv(options.auth, options.env ?? process.env);

  let processResult: AgyPrintProcessResult;

  try {
    processResult = await deps.runPrintProcess(args, {
      cwd: options.cwd,
      env,
      stdin: HOPPER_STEP_SUMMARIZATION_PROMPT,
      signal: options.signal,
      forceKillSignal: options.forceKillSignal,
      cancelGracePeriodMs,
    });
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);

    return createEmptyFailure(
      "spawn-error",
      `Failed to execute \`agy\`: ${redactor.redact(rawDetail)}`
    );
  }

  const redactedStderr = redactor.redact(processResult.stderr);
  const redactedStdout = redactor.redact(processResult.stdout);
  const agyError = parseAgyErrorFromStderr(redactedStderr);

  const baseFailure: FailurePayloadBase = {
    exitCode: processResult.exitCode,
    status: null,
    finishedReason: null,
    agyError,
    deniedActions: [],
    stdout: redactedStdout,
    stderr: redactedStderr,
    extractedResponse: null,
    activeExecutionMs: 0,
    humanWaitMs: 0,
  };

  if (
    processResult.interrupted ||
    isAnySignalAborted(options.signal, options.forceKillSignal)
  ) {
    return buildTurnFailure(
      baseFailure,
      "interrupted",
      "`agy` summarization turn was interrupted."
    );
  }

  const { exitCode } = processResult;
  const parsedOutput = tryParsePrintJsonOutput(processResult.stdout);

  if (exitCode === 0 && redactedStderr.trim().length > 0) {
    options.onStderr?.(redactedStderr);
  }

  if (!parsedOutput.ok) {
    if (exitCode !== 0) {
      return buildTurnFailure(
        { ...baseFailure, exitCode },
        "agy-error",
        buildTurnErrorMessage({
          label: "`agy` summarization turn",
          exitCode,
          statusDetail: null,
          reasonDetail: null,
          fallbackDetail: null,
          agyError,
          deniedActions: [],
          redactedStderr,
          redactor,
        })
      );
    }

    return buildTurnFailure(
      { ...baseFailure, exitCode },
      "malformed-json",
      agyError === null
        ? parsedOutput.reason
        : redactor.redact(
            `${parsedOutput.reason} AGY_ERROR (${formatAgyErrorSummary(agyError)}).`
          )
    );
  }

  return evaluateParsedSummarizeOutput({
    exitCode,
    output: parsedOutput.data,
    agyError,
    redactedStdout,
    redactedStderr,
    redactor,
  });
};

export const createAgyTurnTransport = (
  deps: CreateAgyTurnTransportDeps = {}
): AgyTurnTransport => {
  const spawnAcpProcess = deps.spawnAcpProcess ?? defaultAgyAcpProcessSpawner;
  const runPrintProcess = deps.runPrintProcess ?? defaultAgyPrintProcessRunner;

  return {
    promptTurn: async (options) =>
      await runAcpPromptTurn(options, {
        spawnAcpProcess,
        clock: deps.clock,
      }),
    summarizeTurn: async (options) =>
      await runIsolatedSummarizeTurn(options, {
        runPrintProcess,
      }),
  };
};
