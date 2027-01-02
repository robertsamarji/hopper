import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import {
  ContinueActionSchema,
  JumpActionSchema,
  PromptPermissionsSchema,
  RetryActionSchema,
  StopActionSchema,
} from "./hopper-config-schema.ts";
import { resolveStateDir } from "./runtime.ts";
import type { XdgPathOptions } from "./runtime.ts";

const RUN_STORE_FILENAME = "runs.db";
const RUN_STORE_DIR_MODE = 0o700;
const RUN_STORE_FILE_MODE = 0o600;
const RUN_STORE_BUSY_TIMEOUT_MS = 5000;
const CURRENT_SCHEMA_VERSION = 3;
const MAX_RUN_ID_COLLISION_RETRIES = 16;

const SqliteErrorCodeSchema = z.object({
  code: z.string(),
});

export const RUN_CAPTURE_MAX_CHARS = 65_536;

export const CapturedTextSchema = z.strictObject({
  text: z.string(),
  truncated: z.boolean(),
  omittedChars: z.number().int().nonnegative(),
});

export type CapturedText = z.infer<typeof CapturedTextSchema>;

export const truncateHead = (
  text: string,
  maxChars: number = RUN_CAPTURE_MAX_CHARS
): CapturedText => {
  if (text.length <= maxChars) {
    return {
      text,
      truncated: false,
      omittedChars: 0,
    };
  }

  return {
    text: text.slice(0, maxChars),
    truncated: true,
    omittedChars: text.length - maxChars,
  };
};

export const truncateTail = (
  text: string,
  maxChars: number = RUN_CAPTURE_MAX_CHARS
): CapturedText => {
  if (text.length <= maxChars) {
    return {
      text,
      truncated: false,
      omittedChars: 0,
    };
  }

  return {
    text: text.slice(text.length - maxChars),
    truncated: true,
    omittedChars: text.length - maxChars,
  };
};

export const RunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "interrupted",
]);

export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunStepStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "interrupted",
]);

export type RunStepStatus = z.infer<typeof RunStepStatusSchema>;

export const RunTriggerSchema = z.enum(["issue", "flow"]);

export type RunTrigger = z.infer<typeof RunTriggerSchema>;

export const RunConversationModeSchema = z.enum(["isolated", "shared"]);

export type RunConversationMode = z.infer<typeof RunConversationModeSchema>;

export const RunWorkspaceModeSchema = z.enum(["worktree", "in-place"]);

export type RunWorkspaceMode = z.infer<typeof RunWorkspaceModeSchema>;

export const RunIssueSnapshotSchema = z.strictObject({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  labels: z.array(z.string()),
  issueType: z.string().nullable(),
  parentNumber: z.number().int().positive().nullable(),
});

export type RunIssueSnapshot = z.infer<typeof RunIssueSnapshotSchema>;

export const RunFailureSchema = z.strictObject({
  kind: z.string(),
  stepName: z.string().nullable(),
  message: z.string(),
});

export type RunFailure = z.infer<typeof RunFailureSchema>;

export const RunPromptSourceSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("inline") }),
  z.strictObject({ source: z.literal("file"), path: z.string() }),
]);

export type RunPromptSource = z.infer<typeof RunPromptSourceSchema>;

export const RunAgyStructuredErrorSchema = z.looseObject({
  short_error: z.string().optional(),
  status: z.string().optional(),
  reason: z.string().optional(),
  error_code: z.number().optional(),
  code_kind: z.string().optional(),
  retryable: z.boolean().optional(),
  error_id: z.string().optional(),
});

export const RunAgyDeniedActionSchema = z.looseObject({
  action: z.string().optional(),
  display_name: z.string().optional(),
});

export type RunAgyDeniedAction = z.infer<typeof RunAgyDeniedActionSchema>;

export const RunAgentQuestionSelectionModeSchema = z.enum(["single", "multi"]);

export type RunAgentQuestionSelectionMode = z.infer<
  typeof RunAgentQuestionSelectionModeSchema
>;

export const RunAgentQuestionAnsweredSchema = z.strictObject({
  status: z.literal("answered"),
  selectedOptions: z.array(z.string()),
  otherText: z.string().nullable(),
});

export const RunAgentQuestionSkippedSchema = z.strictObject({
  status: z.literal("skipped"),
});

export const RunAgentQuestionUnansweredSchema = z.strictObject({
  status: z.literal("unanswered"),
});

export const RunAgentQuestionAnswerSchema = z.discriminatedUnion("status", [
  RunAgentQuestionAnsweredSchema,
  RunAgentQuestionSkippedSchema,
  RunAgentQuestionUnansweredSchema,
]);

export type RunAgentQuestionAnswer = z.infer<
  typeof RunAgentQuestionAnswerSchema
>;

const RunAgentQuestionResolvedAnswerSchema = z.discriminatedUnion("status", [
  RunAgentQuestionAnsweredSchema,
  RunAgentQuestionSkippedSchema,
]);

const runAgentQuestionBaseFields = {
  prompt: z.string(),
  selectionMode: RunAgentQuestionSelectionModeSchema,
  options: z.array(z.string()),
  allowOther: z.boolean(),
};

export const RunAgentQuestionItemSchema = z.strictObject({
  ...runAgentQuestionBaseFields,
  answer: RunAgentQuestionAnswerSchema,
});

export type RunAgentQuestionItem = z.infer<typeof RunAgentQuestionItemSchema>;

const RunAgentQuestionUnansweredItemSchema = z.strictObject({
  ...runAgentQuestionBaseFields,
  answer: RunAgentQuestionUnansweredSchema,
});

const RunAgentQuestionSkippedItemSchema = z.strictObject({
  ...runAgentQuestionBaseFields,
  answer: RunAgentQuestionSkippedSchema,
});

const RunAgentQuestionAnsweredOrSkippedItemSchema = z.strictObject({
  ...runAgentQuestionBaseFields,
  answer: RunAgentQuestionResolvedAnswerSchema,
});

const runAgentQuestionRoundBaseFields = {
  round: z.number().int().positive(),
  askedAt: z.string(),
  precedingContext: CapturedTextSchema.nullable(),
};

export const RunAgentQuestionRoundSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    ...runAgentQuestionRoundBaseFields,
    outcome: z.literal("waiting"),
    questions: z.array(RunAgentQuestionUnansweredItemSchema),
  }),
  z.strictObject({
    ...runAgentQuestionRoundBaseFields,
    outcome: z.literal("answered"),
    resolvedAt: z.string(),
    waitMs: z.number().int().nonnegative(),
    questions: z.array(RunAgentQuestionAnsweredOrSkippedItemSchema),
  }),
  z.strictObject({
    ...runAgentQuestionRoundBaseFields,
    outcome: z.literal("declined"),
    resolvedAt: z.string(),
    waitMs: z.number().int().nonnegative(),
    questions: z.array(RunAgentQuestionSkippedItemSchema),
  }),
  z.strictObject({
    ...runAgentQuestionRoundBaseFields,
    outcome: z.literal("unattended-rejected"),
    resolvedAt: z.string(),
    questions: z.array(RunAgentQuestionUnansweredItemSchema),
  }),
  z.strictObject({
    ...runAgentQuestionRoundBaseFields,
    outcome: z.literal("interrupted"),
    resolvedAt: z.string(),
    waitMs: z.number().int().nonnegative(),
    questions: z.array(RunAgentQuestionUnansweredItemSchema),
  }),
]);

export type RunAgentQuestionRound = z.infer<typeof RunAgentQuestionRoundSchema>;

export const RunPromptFailureSchema = z.strictObject({
  kind: z.enum([
    "spawn-error",
    "malformed-json",
    "agy-error",
    "permission-denied",
    "empty-response",
    "interrupted",
    "unattended-agent-question",
    "timeout",
  ]),
  message: z.string(),
  exitCode: z.number().int().nullable(),
  status: z.string().nullable(),
  finishedReason: z.string().nullable(),
  agyError: RunAgyStructuredErrorSchema.nullable(),
  deniedActions: z.array(RunAgyDeniedActionSchema).default([]),
  stdout: CapturedTextSchema,
  stderr: CapturedTextSchema,
});

export type RunPromptFailure = z.infer<typeof RunPromptFailureSchema>;

export const RunPromptSummarizationSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("running"),
    model: z.string(),
    startedAt: z.string(),
  }),
  z.strictObject({
    status: z.literal("succeeded"),
    model: z.string(),
    startedAt: z.string(),
    finishedAt: z.string(),
    summary: CapturedTextSchema,
    stderr: CapturedTextSchema,
    durationSeconds: z.number().nullable(),
    numTurns: z.number().int().nullable(),
  }),
  z.strictObject({
    status: z.literal("failed"),
    model: z.string(),
    startedAt: z.string(),
    finishedAt: z.string(),
    failure: RunPromptFailureSchema,
  }),
  z.strictObject({
    status: z.literal("interrupted"),
    model: z.string(),
    startedAt: z.string(),
    finishedAt: z.string(),
    failure: RunPromptFailureSchema,
  }),
]);

export type RunPromptSummarization = z.infer<
  typeof RunPromptSummarizationSchema
>;

export const RunCommandOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("running"),
  }),
  z.strictObject({
    status: z.literal("succeeded"),
    exitCode: z.literal(0),
    stdout: CapturedTextSchema,
    stderr: CapturedTextSchema,
  }),
  z.strictObject({
    status: z.literal("failed"),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    stdout: CapturedTextSchema,
    stderr: CapturedTextSchema,
  }),
  z.strictObject({
    status: z.literal("timed_out"),
    timeoutSeconds: z.number(),
    stdout: CapturedTextSchema,
    stderr: CapturedTextSchema,
  }),
  z.strictObject({
    status: z.literal("interrupted"),
    stdout: CapturedTextSchema,
    stderr: CapturedTextSchema,
  }),
  z.strictObject({
    status: z.literal("error"),
    errorMessage: z.string(),
    stdout: CapturedTextSchema,
    stderr: CapturedTextSchema,
  }),
]);

export type RunCommandOutcome = z.infer<typeof RunCommandOutcomeSchema>;

export const RunOutcomeHandlerNextActionSchema = z.discriminatedUnion(
  "action",
  [ContinueActionSchema, RetryActionSchema, JumpActionSchema, StopActionSchema]
);

export type RunOutcomeHandlerNextAction = z.infer<
  typeof RunOutcomeHandlerNextActionSchema
>;

const OutcomeHandlerBranchSchema = z.enum(["onSuccess", "onFail"]);

export const RunOutcomeHandlerSchema = z
  .discriminatedUnion("handlerAction", [
    z.strictObject({
      handlerAction: z.literal("command"),
      branch: OutcomeHandlerBranchSchema,
      command: z.string(),
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      durationMs: z.number().int().nonnegative().nullable(),
      outcome: RunCommandOutcomeSchema,
      nextAction: RunOutcomeHandlerNextActionSchema.nullable(),
    }),
    z.strictObject({
      handlerAction: z.literal("prompt"),
      branch: OutcomeHandlerBranchSchema,
      model: z.string(),
      permissions: PromptPermissionsSchema,
      promptSource: RunPromptSourceSchema,
      slashCommands: z.array(z.string()).default([]),
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      durationMs: z.number().int().nonnegative().nullable(),
      status: RunStepStatusSchema,
      includedPreamble: z.boolean().nullable(),
      conversationId: z.string().nullable(),
      response: CapturedTextSchema.nullable(),
      stderr: CapturedTextSchema.nullable(),
      humanWaitMs: z.number().int().nonnegative(),
      activeExecutionMs: z.number().int().nonnegative().nullable(),
      agentQuestions: z.array(RunAgentQuestionRoundSchema),
      failure: RunPromptFailureSchema.nullable(),
      nextAction: RunOutcomeHandlerNextActionSchema.nullable(),
    }),
  ])
  .superRefine((handler, ctx) => {
    if (
      handler.handlerAction === "prompt" &&
      (handler.status === "running") !== (handler.activeExecutionMs === null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["activeExecutionMs"],
        message:
          "activeExecutionMs must be null if and only if status is 'running'.",
      });
    }
  });

export type RunOutcomeHandler = z.infer<typeof RunOutcomeHandlerSchema>;

export const RunCommandAttemptSchema = z.strictObject({
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  command: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  outcome: RunCommandOutcomeSchema,
  outcomeHandler: RunOutcomeHandlerSchema.nullable(),
});

export type RunCommandAttempt = z.infer<typeof RunCommandAttemptSchema>;

export const RunCommandTransitionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("continue"),
    branch: OutcomeHandlerBranchSchema,
  }),
  z.strictObject({
    action: z.literal("stop"),
    outcome: z.enum(["success", "fail"]),
    branch: OutcomeHandlerBranchSchema,
  }),
  z.strictObject({
    action: z.literal("jump"),
    target: z.string(),
    maxJumps: z.number().int().positive(),
    branch: OutcomeHandlerBranchSchema,
  }),
  z.strictObject({
    action: z.literal("retry-exhausted"),
    maxRetries: z.number().int().nonnegative(),
  }),
  z.strictObject({
    action: z.literal("outcome-handler-failed"),
    branch: OutcomeHandlerBranchSchema,
    handlerAction: z.enum(["command", "prompt"]),
  }),
  z.strictObject({
    action: z.literal("jump-limit-exceeded"),
    target: z.string(),
    maxJumps: z.number().int().positive(),
    branch: OutcomeHandlerBranchSchema,
  }),
  z.strictObject({
    action: z.literal("invalid-jump-target"),
    target: z.string(),
    branch: OutcomeHandlerBranchSchema,
  }),
  z.strictObject({
    action: z.literal("interrupted"),
  }),
]);

export type RunCommandTransition = z.infer<typeof RunCommandTransitionSchema>;

export const RunStepDetailSchema = z.discriminatedUnion("stepType", [
  z.strictObject({
    stepType: z.literal("prompt"),
    conversation: RunConversationModeSchema.optional(),
    model: z.string(),
    permissions: PromptPermissionsSchema,
    promptSource: RunPromptSourceSchema,
    slashCommands: z.array(z.string()).default([]),
    includedPreamble: z.boolean().nullable(),
    conversationId: z.string().nullable(),
    response: CapturedTextSchema.nullable(),
    stderr: CapturedTextSchema.nullable(),
    humanWaitMs: z.number().int().nonnegative(),
    activeExecutionMs: z.number().int().nonnegative().nullable(),
    agentQuestions: z.array(RunAgentQuestionRoundSchema),
    failure: RunPromptFailureSchema.nullable(),
    summarization: RunPromptSummarizationSchema.nullable(),
  }),
  z.strictObject({
    stepType: z.literal("command"),
    maxRetries: z.number().int().nonnegative(),
    attempts: z.array(RunCommandAttemptSchema),
    transition: RunCommandTransitionSchema.nullable(),
  }),
]);

export type RunStepDetail = z.infer<typeof RunStepDetailSchema>;

export type RunPromptStepDetail = Extract<
  RunStepDetail,
  { stepType: "prompt" }
>;

export type RunCommandStepDetail = Extract<
  RunStepDetail,
  { stepType: "command" }
>;

export interface RunStep {
  sequence: number;
  stepName: string;
  stepType: "prompt" | "command";
  visit: number;
  status: RunStepStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  detail: RunStepDetail;
}

export interface RunHeader {
  id: string;
  repo: string;
  repoKey: string;
  projectRoot: string;
  pipelineName: string;
  conversation: RunConversationMode;
  sharedConversationId: string | null;
  resumedFromRunId: string | null;
  resumedFromStep: string | null;
  workspaceMode: RunWorkspaceMode | null;
  worktreePath: string | null;
  baseBranch: string | null;
  trigger: RunTrigger;
  flowId: string | null;
  issue: RunIssueSnapshot;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  humanWaitMs: number;
  failure: RunFailure | null;
}

export interface RunWithSteps extends RunHeader {
  steps: RunStep[];
}

export type RunTriggerInput =
  | { trigger: "issue" }
  | { trigger: "flow"; flowId: string };

export type RunWorkspaceMetadataInput =
  | { workspaceMode: "in-place" }
  | { workspaceMode: "worktree"; worktreePath: string; baseBranch: string };

export type RunWorkspaceCreateInput =
  | { mode: "in-place" }
  | {
      mode: "worktree";
      attached?: { worktreePath: string; baseBranch: string };
    };

export interface RunResumedFromInput {
  runId: string;
  stepName: string;
}

export interface FindLatestRunForIssueInput {
  repo: string;
  issueNumber: number;
  statuses: readonly RunStatus[];
}

interface CreateRunBaseInput {
  repo: string;
  projectRoot: string;
  pipelineName: string;
  conversation: RunConversationMode;
  issue: RunIssueSnapshot;
  startedAt?: string;
  resumedFrom?: RunResumedFromInput;
  workspace?: RunWorkspaceCreateInput;
}

export type CreateRunInput = CreateRunBaseInput & RunTriggerInput;

export type UpsertRunStepInput = RunStep;

export type CompleteRunInput =
  | {
      status: "succeeded" | "interrupted";
      finishedAt: string;
      durationMs: number;
      humanWaitMs?: number;
    }
  | {
      status: "failed";
      finishedAt: string;
      durationMs: number;
      humanWaitMs?: number;
      failure: RunFailure;
    };

export interface ListRunsFilter {
  repo?: string;
  status?: RunStatus;
  issueNumber?: number;
  pipelineName?: string;
  flowId?: string;
  trigger?: RunTrigger;
  limit?: number;
}

export interface GetRunHeadersResult {
  found: RunHeader[];
  missingIds: string[];
}

export type DeleteRunsResult =
  | { deleted: true; deletedCount: number }
  | { deleted: false; missingIds: string[] };

export type RunStoreErrorReason =
  | "unsupported-schema-version"
  | "corrupt-database"
  | "io-error"
  | "invalid-record"
  | "run-not-found";

export class RunStoreError extends Error {
  readonly dbPath: string;
  readonly reason: RunStoreErrorReason;

  constructor(
    dbPath: string,
    reason: RunStoreErrorReason,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "RunStoreError";
    this.dbPath = dbPath;
    this.reason = reason;
  }
}

export interface CreateRunStoreOptions extends XdgPathOptions {
  dbPath?: string;
  now?: () => Date;
  generateRunId?: (startedAt: Date) => string;
}

export interface RunStore {
  readonly dbPath: string;
  createRun: (input: CreateRunInput) => RunHeader;
  setSharedConversationId: (runId: string, conversationId: string) => void;
  setWorkspaceMetadata: (
    runId: string,
    metadata: RunWorkspaceMetadataInput
  ) => void;
  setHumanWaitMs: (runId: string, humanWaitMs: number) => void;
  upsertRunStep: (runId: string, step: UpsertRunStepInput) => void;
  completeRun: (runId: string, input: CompleteRunInput) => void;
  listRuns: (filter?: ListRunsFilter) => RunHeader[];
  listRunsForFlow: (flowId: string) => RunHeader[];
  findLatestIncompleteFlowId: (repo: string) => string | null;
  findLatestRunForIssue: (
    input: FindLatestRunForIssueInput
  ) => RunHeader | null;
  getRun: (runId: string) => RunWithSteps | null;
  getRunLineage: (runId: string) => RunWithSteps[];
  getRunHeaders: (runIds: readonly string[]) => GetRunHeadersResult;
  deleteRuns: (runIds: readonly string[]) => DeleteRunsResult;
  close: () => void;
  [Symbol.dispose]: () => void;
}

interface RunRow {
  id: string;
  repo_key: string;
  repo: string;
  project_root: string;
  pipeline_name: string;
  conversation: string;
  shared_conversation_id: string | null;
  resumed_from_run_id: string | null;
  resumed_from_step: string | null;
  workspace_mode: string | null;
  worktree_path: string | null;
  base_branch: string | null;
  trigger: string;
  flow_id: string | null;
  issue_number: number;
  issue_title: string;
  issue_url: string;
  issue_labels_json: string;
  issue_type: string | null;
  issue_parent_number: number | null;
  status: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  human_wait_ms: number;
  failure_json: string | null;
}

interface RunStepRow {
  run_id: string;
  sequence: number;
  step_name: string;
  step_type: string;
  visit_number: number;
  status: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  detail_json: string;
}

const LabelsArraySchema = z.array(z.string());

const defaultNow = (): Date => new Date();

const pad2 = (value: number): string => String(value).padStart(2, "0");

const generateTimestampedHexId = (startedAt: Date): string => {
  const year = String(startedAt.getUTCFullYear());
  const month = pad2(startedAt.getUTCMonth() + 1);
  const day = pad2(startedAt.getUTCDate());
  const hours = pad2(startedAt.getUTCHours());
  const minutes = pad2(startedAt.getUTCMinutes());
  const seconds = pad2(startedAt.getUTCSeconds());
  const randomHex = crypto.randomBytes(3).toString("hex");

  return `${year}${month}${day}-${hours}${minutes}${seconds}-${randomHex}`;
};

const generateDefaultRunId = (startedAt: Date): string =>
  generateTimestampedHexId(startedAt);

export const generateFlowId = (startedAt: Date = defaultNow()): string =>
  `flow-${generateTimestampedHexId(startedAt)}`;

export const resolveRunStorePath = (options: XdgPathOptions = {}): string =>
  path.join(resolveStateDir(options), RUN_STORE_FILENAME);

const getSqliteErrorCode = (error: Error): string | null => {
  const parsed = SqliteErrorCodeSchema.safeParse(error);

  if (parsed.success) {
    return parsed.data.code;
  }

  return null;
};

const isCorruptDatabaseError = (error: Error): boolean => {
  const code = getSqliteErrorCode(error);

  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") {
    return true;
  }

  const message = error.message.toLowerCase();

  return (
    message.includes("not a database") ||
    message.includes("disk image is malformed") ||
    message.includes("sqlite_corrupt") ||
    message.includes("sqlite_notadb")
  );
};

const isPrimaryKeyCollisionError = (error: Error): boolean => {
  const code = getSqliteErrorCode(error);

  if (
    code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
    code === "SQLITE_CONSTRAINT_UNIQUE"
  ) {
    return true;
  }

  const message = error.message.toLowerCase();

  return (
    message.includes("unique constraint failed: runs.id") ||
    message.includes("primary key")
  );
};

const isForeignKeyError = (error: Error): boolean => {
  const code = getSqliteErrorCode(error);

  if (code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
    return true;
  }

  return error.message.toLowerCase().includes("foreign key constraint failed");
};

const wrapSqliteError = (
  dbPath: string,
  operation: string,
  error: Error
): RunStoreError => {
  if (error instanceof RunStoreError) {
    return error;
  }

  if (isCorruptDatabaseError(error)) {
    return new RunStoreError(
      dbPath,
      "corrupt-database",
      `Run Store at ${dbPath} is corrupted or not a valid SQLite database. Back up or remove the file before retrying.`,
      { cause: error }
    );
  }

  return new RunStoreError(
    dbPath,
    "io-error",
    `Run Store error during ${operation} at ${dbPath}: ${error.message}`,
    { cause: error }
  );
};

const dedupePreserveOrder = (ids: readonly string[]): string[] => {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }

  return unique;
};

const applyMigrationV1 = (db: Database): void => {
  db.run(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      repo_key TEXT NOT NULL,
      repo TEXT NOT NULL,
      project_root TEXT NOT NULL,
      pipeline_name TEXT NOT NULL,
      conversation TEXT NOT NULL CHECK (conversation IN ('isolated', 'shared')),
      shared_conversation_id TEXT,
      trigger TEXT NOT NULL CHECK (trigger IN ('issue', 'flow')),
      flow_id TEXT,
      issue_number INTEGER NOT NULL,
      issue_title TEXT NOT NULL,
      issue_url TEXT NOT NULL,
      issue_labels_json TEXT NOT NULL,
      issue_type TEXT,
      issue_parent_number INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      human_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (human_wait_ms >= 0),
      failure_json TEXT
    )
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_runs_repo_key_started_at
    ON runs (repo_key, started_at DESC, id DESC)
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_runs_flow_id
    ON runs (flow_id)
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS run_steps (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      step_name TEXT NOT NULL,
      step_type TEXT NOT NULL CHECK (step_type IN ('prompt', 'command')),
      visit_number INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      detail_json TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence)
    )
  `);

  db.run("PRAGMA user_version = 1");
};

interface TableColumnInfoRow {
  name: string;
}

interface LegacyRunStepMigrationRow {
  run_id: string;
  sequence: number;
  step_type: string;
  status: string;
  duration_ms: number | null;
  detail_json: string;
}

const LegacyV1PromptStepDetailSchema = z.strictObject({
  stepType: z.literal("prompt"),
  model: z.string(),
  permissions: PromptPermissionsSchema,
  promptSource: RunPromptSourceSchema,
  includedPreamble: z.boolean().nullable(),
  conversationId: z.string().nullable(),
  response: CapturedTextSchema.nullable(),
  stderr: CapturedTextSchema.nullable(),
  durationSeconds: z.number().nullable(),
  numTurns: z.number().int().nullable(),
  failure: RunPromptFailureSchema.nullable(),
  summarization: RunPromptSummarizationSchema.nullable(),
});

const LegacyV1PromptOutcomeHandlerSchema = z.strictObject({
  handlerAction: z.literal("prompt"),
  branch: OutcomeHandlerBranchSchema,
  model: z.string(),
  permissions: PromptPermissionsSchema,
  promptSource: RunPromptSourceSchema,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  status: RunStepStatusSchema,
  includedPreamble: z.boolean().nullable(),
  conversationId: z.string().nullable(),
  response: CapturedTextSchema.nullable(),
  stderr: CapturedTextSchema.nullable(),
  durationSeconds: z.number().nullable(),
  numTurns: z.number().int().nullable(),
  failure: RunPromptFailureSchema.nullable(),
  nextAction: RunOutcomeHandlerNextActionSchema.nullable(),
});

const LegacyV1CommandAttemptSchema = z.strictObject({
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().positive(),
  command: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  outcome: RunCommandOutcomeSchema,
  outcomeHandler: z
    .union([RunOutcomeHandlerSchema, LegacyV1PromptOutcomeHandlerSchema])
    .nullable(),
});

const LegacyV1CommandStepDetailSchema = z.strictObject({
  stepType: z.literal("command"),
  maxRetries: z.number().int().nonnegative(),
  attempts: z.array(LegacyV1CommandAttemptSchema),
  transition: RunCommandTransitionSchema.nullable(),
});

const hasTableColumn = (
  db: Database,
  tableName: string,
  columnName: string
): boolean => {
  const columns = db
    .query<TableColumnInfoRow, []>(`PRAGMA table_info(${tableName})`)
    .all();

  return columns.some((column) => column.name === columnName);
};

const toNonNegativeInt = (value: number | null): number => {
  if (value !== null && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }

  return 0;
};

const upgradeLegacyStepDetailJson = (
  row: LegacyRunStepMigrationRow
): string | null => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(row.detail_json);
  } catch {
    return null;
  }

  if (row.step_type === "prompt") {
    const legacyPrompt = LegacyV1PromptStepDetailSchema.safeParse(parsed);

    if (!legacyPrompt.success) {
      return null;
    }

    const {
      durationSeconds: _durationSeconds,
      numTurns: _numTurns,
      ...rest
    } = legacyPrompt.data;

    const upgraded: RunPromptStepDetail = {
      ...rest,
      slashCommands: [],
      humanWaitMs: 0,
      activeExecutionMs:
        row.status === "running" ? null : toNonNegativeInt(row.duration_ms),
      agentQuestions: [],
    };

    return JSON.stringify(upgraded);
  }

  if (row.step_type === "command") {
    const legacyCommand = LegacyV1CommandStepDetailSchema.safeParse(parsed);

    if (!legacyCommand.success) {
      return null;
    }

    let changed = false;
    const upgradedAttempts: RunCommandAttempt[] = [];

    for (const attempt of legacyCommand.data.attempts) {
      const handler = attempt.outcomeHandler;

      if (
        handler !== null &&
        handler.handlerAction === "prompt" &&
        "durationSeconds" in handler
      ) {
        changed = true;

        const {
          durationSeconds: _durationSeconds,
          numTurns: _numTurns,
          ...handlerRest
        } = handler;

        const upgradedHandler: RunOutcomeHandler = {
          ...handlerRest,
          slashCommands: [],
          humanWaitMs: 0,
          activeExecutionMs:
            handler.status === "running"
              ? null
              : toNonNegativeInt(handler.durationMs),
          agentQuestions: [],
        };

        upgradedAttempts.push({
          ...attempt,
          outcomeHandler: upgradedHandler,
        });
        continue;
      }

      upgradedAttempts.push({
        ...attempt,
        outcomeHandler: handler,
      });
    }

    if (!changed) {
      return null;
    }

    const upgraded: RunStepDetail = {
      stepType: "command",
      maxRetries: legacyCommand.data.maxRetries,
      attempts: upgradedAttempts,
      transition: legacyCommand.data.transition,
    };

    return JSON.stringify(upgraded);
  }

  return null;
};

const applyMigrationV2 = (db: Database): void => {
  if (!hasTableColumn(db, "runs", "human_wait_ms")) {
    db.run(
      "ALTER TABLE runs ADD COLUMN human_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (human_wait_ms >= 0)"
    );
  }

  const stepRows = db
    .query<LegacyRunStepMigrationRow, []>(
      "SELECT run_id, sequence, step_type, status, duration_ms, detail_json FROM run_steps"
    )
    .all();

  for (const row of stepRows) {
    const upgradedJson = upgradeLegacyStepDetailJson(row);

    if (upgradedJson !== null) {
      db.run(
        "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = ?",
        [upgradedJson, row.run_id, row.sequence]
      );
    }
  }

  db.run("PRAGMA user_version = 2");
};

const applyMigrationV3 = (db: Database): void => {
  if (!hasTableColumn(db, "runs", "resumed_from_run_id")) {
    db.run("ALTER TABLE runs ADD COLUMN resumed_from_run_id TEXT");
  }

  if (!hasTableColumn(db, "runs", "resumed_from_step")) {
    db.run("ALTER TABLE runs ADD COLUMN resumed_from_step TEXT");
  }

  if (!hasTableColumn(db, "runs", "workspace_mode")) {
    db.run(
      "ALTER TABLE runs ADD COLUMN workspace_mode TEXT CHECK (workspace_mode IS NULL OR workspace_mode IN ('worktree', 'in-place'))"
    );
  }

  if (!hasTableColumn(db, "runs", "worktree_path")) {
    db.run("ALTER TABLE runs ADD COLUMN worktree_path TEXT");
  }

  if (!hasTableColumn(db, "runs", "base_branch")) {
    db.run("ALTER TABLE runs ADD COLUMN base_branch TEXT");
  }

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_runs_resumed_from_run_id
    ON runs (resumed_from_run_id)
  `);

  db.run("PRAGMA user_version = 3");
};

const runMigrations = (db: Database, currentVersion: number): void => {
  if (currentVersion >= CURRENT_SCHEMA_VERSION) {
    return;
  }

  const migrate = db.transaction(() => {
    if (currentVersion < 1) {
      applyMigrationV1(db);
    }

    if (currentVersion < 2) {
      applyMigrationV2(db);
    }

    if (currentVersion < 3) {
      applyMigrationV3(db);
    }
  });

  migrate();
};

const parseJsonColumn = <T>(
  dbPath: string,
  columnLabel: string,
  rawJson: string,
  schema: z.ZodType<T>
): T => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new RunStoreError(
      dbPath,
      "invalid-record",
      `Run Store at ${dbPath} has malformed JSON in ${columnLabel}.`,
      { cause: error }
    );
  }

  const validated = schema.safeParse(parsed);

  if (!validated.success) {
    throw new RunStoreError(
      dbPath,
      "invalid-record",
      `Run Store at ${dbPath} has invalid record in ${columnLabel}: ${validated.error.message}`
    );
  }

  return validated.data;
};

const mapRunRow = (dbPath: string, row: RunRow): RunHeader => {
  const conversation = RunConversationModeSchema.safeParse(row.conversation);
  const trigger = RunTriggerSchema.safeParse(row.trigger);
  const status = RunStatusSchema.safeParse(row.status);

  let workspaceMode: RunWorkspaceMode | null = null;

  if (row.workspace_mode !== null) {
    const parsedWorkspaceMode = RunWorkspaceModeSchema.safeParse(
      row.workspace_mode
    );

    if (!parsedWorkspaceMode.success) {
      throw new RunStoreError(
        dbPath,
        "invalid-record",
        `Run Store at ${dbPath} contains invalid workspace_mode for run ${row.id}.`
      );
    }

    workspaceMode = parsedWorkspaceMode.data;
  }

  if (!conversation.success || !trigger.success || !status.success) {
    throw new RunStoreError(
      dbPath,
      "invalid-record",
      `Run Store at ${dbPath} contains invalid enum fields for run ${row.id}.`
    );
  }

  const labels = parseJsonColumn(
    dbPath,
    `runs(${row.id}).issue_labels_json`,
    row.issue_labels_json,
    LabelsArraySchema
  );

  const failure =
    row.failure_json === null
      ? null
      : parseJsonColumn(
          dbPath,
          `runs(${row.id}).failure_json`,
          row.failure_json,
          RunFailureSchema
        );

  return {
    id: row.id,
    repo: row.repo,
    repoKey: row.repo_key,
    projectRoot: row.project_root,
    pipelineName: row.pipeline_name,
    conversation: conversation.data,
    sharedConversationId: row.shared_conversation_id,
    resumedFromRunId: row.resumed_from_run_id,
    resumedFromStep: row.resumed_from_step,
    workspaceMode,
    worktreePath: row.worktree_path,
    baseBranch: row.base_branch,
    trigger: trigger.data,
    flowId: row.flow_id,
    issue: {
      number: row.issue_number,
      title: row.issue_title,
      url: row.issue_url,
      labels,
      issueType: row.issue_type,
      parentNumber: row.issue_parent_number,
    },
    status: status.data,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    humanWaitMs: row.human_wait_ms,
    failure,
  };
};

const mapRunStepRow = (dbPath: string, row: RunStepRow): RunStep => {
  const status = RunStepStatusSchema.safeParse(row.status);

  if (!status.success) {
    throw new RunStoreError(
      dbPath,
      "invalid-record",
      `Run Store at ${dbPath} contains invalid step status for run ${row.run_id} step #${row.sequence}.`
    );
  }

  const detail = parseJsonColumn(
    dbPath,
    `run_steps(${row.run_id}#${row.sequence}).detail_json`,
    row.detail_json,
    RunStepDetailSchema
  );

  if (detail.stepType !== row.step_type) {
    throw new RunStoreError(
      dbPath,
      "invalid-record",
      `Run Store at ${dbPath} has mismatched step_type for run ${row.run_id} step #${row.sequence}.`
    );
  }

  if (
    detail.stepType === "prompt" &&
    (status.data === "running") !== (detail.activeExecutionMs === null)
  ) {
    throw new RunStoreError(
      dbPath,
      "invalid-record",
      `Run Store at ${dbPath} has invalid activeExecutionMs for run ${row.run_id} step #${row.sequence} with status ${status.data}.`
    );
  }

  return {
    sequence: row.sequence,
    stepName: row.step_name,
    stepType: detail.stepType,
    visit: row.visit_number,
    status: status.data,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    detail,
  };
};

const readUserVersion = (db: Database, dbPath: string): number => {
  const row = db
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get();

  const version = row?.user_version ?? 0;

  if (version > CURRENT_SCHEMA_VERSION) {
    throw new RunStoreError(
      dbPath,
      "unsupported-schema-version",
      `Run Store at ${dbPath} uses schema version ${version}, which is newer than this Hopper version supports (version ${CURRENT_SCHEMA_VERSION}). Upgrade Hopper to read or modify this database.`
    );
  }

  return version;
};

const openAndConfigureDatabase = (
  dbPath: string,
  createIfMissing: boolean
): Database | null => {
  if (!createIfMissing && !existsSync(dbPath)) {
    return null;
  }

  let db: Database | null = null;

  try {
    if (createIfMissing) {
      const parentDir = path.dirname(dbPath);
      mkdirSync(parentDir, { recursive: true, mode: RUN_STORE_DIR_MODE });
      chmodSync(parentDir, RUN_STORE_DIR_MODE);
    }

    db = new Database(dbPath, {
      create: createIfMissing,
      readwrite: true,
    });

    db.run(`PRAGMA busy_timeout = ${RUN_STORE_BUSY_TIMEOUT_MS}`);

    const userVersion = readUserVersion(db, dbPath);

    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA synchronous = NORMAL");

    if (userVersion === 0) {
      db.run("PRAGMA auto_vacuum = INCREMENTAL");
    }

    db.run("PRAGMA journal_mode = WAL");

    if (userVersion < CURRENT_SCHEMA_VERSION) {
      runMigrations(db, userVersion);
    }

    if (createIfMissing) {
      chmodSync(dbPath, RUN_STORE_FILE_MODE);
    }

    return db;
  } catch (error) {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close errors during failure cleanup.
      }
    }

    throw wrapSqliteError(
      dbPath,
      "open",
      error instanceof Error ? error : new Error(String(error))
    );
  }
};

interface WorkspaceCreateColumns {
  workspaceMode: RunWorkspaceMode | null;
  worktreePath: string | null;
  baseBranch: string | null;
}

const extractWorkspaceCreateColumns = (
  workspace?: RunWorkspaceCreateInput
): WorkspaceCreateColumns => {
  if (workspace === undefined) {
    return { workspaceMode: null, worktreePath: null, baseBranch: null };
  }

  if (workspace.mode === "in-place") {
    return { workspaceMode: "in-place", worktreePath: null, baseBranch: null };
  }

  return {
    workspaceMode: "worktree",
    worktreePath: workspace.attached?.worktreePath ?? null,
    baseBranch: workspace.attached?.baseBranch ?? null,
  };
};

export const createRunStore = (
  options: CreateRunStoreOptions = {}
): RunStore => {
  const dbPath = options.dbPath ?? resolveRunStorePath(options);
  const now = options.now ?? defaultNow;
  const generateRunId = options.generateRunId ?? generateDefaultRunId;

  let cachedDb: Database | null = null;

  const close = (): void => {
    if (cachedDb !== null) {
      cachedDb.close();
      cachedDb = null;
    }
  };

  const getDbForWrite = (): Database => {
    if (cachedDb !== null) {
      return cachedDb;
    }

    const opened = openAndConfigureDatabase(dbPath, true);

    if (opened === null) {
      throw new RunStoreError(
        dbPath,
        "io-error",
        `Failed to open Run Store at ${dbPath}.`
      );
    }

    cachedDb = opened;

    return opened;
  };

  const getDbForReadOrDelete = (): Database | null => {
    if (cachedDb !== null) {
      return cachedDb;
    }

    const opened = openAndConfigureDatabase(dbPath, false);

    if (opened !== null) {
      cachedDb = opened;
    }

    return opened;
  };

  const createRun = (input: CreateRunInput): RunHeader => {
    const db = getDbForWrite();

    const startedDate =
      input.startedAt === undefined ? now() : new Date(input.startedAt);

    const startedAt = input.startedAt ?? startedDate.toISOString();
    const repoKey = input.repo.toLowerCase();
    const labelsJson = JSON.stringify(input.issue.labels);
    const flowId = input.trigger === "flow" ? input.flowId : null;
    const resumedFromRunId = input.resumedFrom?.runId ?? null;
    const resumedFromStep = input.resumedFrom?.stepName ?? null;

    const { workspaceMode, worktreePath, baseBranch } =
      extractWorkspaceCreateColumns(input.workspace);

    const insertSql = `
      INSERT INTO runs (
        id,
        repo_key,
        repo,
        project_root,
        pipeline_name,
        conversation,
        shared_conversation_id,
        resumed_from_run_id,
        resumed_from_step,
        workspace_mode,
        worktree_path,
        base_branch,
        trigger,
        flow_id,
        issue_number,
        issue_title,
        issue_url,
        issue_labels_json,
        issue_type,
        issue_parent_number,
        status,
        started_at,
        finished_at,
        duration_ms,
        human_wait_ms,
        failure_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    type InsertRunParams = [
      string,
      string,
      string,
      string,
      string,
      string,
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
      string,
      string | null,
      number,
      string,
      string,
      string,
      string | null,
      number | null,
      string,
      string,
      string | null,
      number | null,
      number,
      string | null,
    ];

    let insertStatement: ReturnType<typeof db.query<null, InsertRunParams>>;

    try {
      insertStatement = db.query<null, InsertRunParams>(insertSql);
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "createRun",
        error instanceof Error ? error : new Error(String(error))
      );
    }

    for (
      let attempt = 0;
      attempt < MAX_RUN_ID_COLLISION_RETRIES;
      attempt += 1
    ) {
      const id = generateRunId(startedDate);

      try {
        insertStatement.run(
          id,
          repoKey,
          input.repo,
          input.projectRoot,
          input.pipelineName,
          input.conversation,
          null,
          resumedFromRunId,
          resumedFromStep,
          workspaceMode,
          worktreePath,
          baseBranch,
          input.trigger,
          flowId,
          input.issue.number,
          input.issue.title,
          input.issue.url,
          labelsJson,
          input.issue.issueType,
          input.issue.parentNumber,
          "running",
          startedAt,
          null,
          null,
          0,
          null
        );

        return {
          id,
          repo: input.repo,
          repoKey,
          projectRoot: input.projectRoot,
          pipelineName: input.pipelineName,
          conversation: input.conversation,
          sharedConversationId: null,
          resumedFromRunId,
          resumedFromStep,
          workspaceMode,
          worktreePath,
          baseBranch,
          trigger: input.trigger,
          flowId,
          issue: {
            number: input.issue.number,
            title: input.issue.title,
            url: input.issue.url,
            labels: [...input.issue.labels],
            issueType: input.issue.issueType,
            parentNumber: input.issue.parentNumber,
          },
          status: "running",
          startedAt,
          finishedAt: null,
          durationMs: null,
          humanWaitMs: 0,
          failure: null,
        };
      } catch (error) {
        const normalizedError =
          error instanceof Error ? error : new Error(String(error));

        if (isPrimaryKeyCollisionError(normalizedError)) {
          continue;
        }

        throw wrapSqliteError(dbPath, "createRun", normalizedError);
      }
    }

    throw new RunStoreError(
      dbPath,
      "io-error",
      `Run Store at ${dbPath} failed to generate a unique Run ID after ${MAX_RUN_ID_COLLISION_RETRIES} attempts.`
    );
  };

  const setSharedConversationId = (
    runId: string,
    conversationId: string
  ): void => {
    const db = getDbForWrite();

    try {
      const result = db.run(
        "UPDATE runs SET shared_conversation_id = ? WHERE id = ?",
        [conversationId, runId]
      );

      if (result.changes === 0) {
        throw new RunStoreError(
          dbPath,
          "run-not-found",
          `Run ${runId} was not found in Run Store at ${dbPath}.`
        );
      }
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "setSharedConversationId",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const setWorkspaceMetadata = (
    runId: string,
    metadata: RunWorkspaceMetadataInput
  ): void => {
    const db = getDbForWrite();

    const worktreePath =
      metadata.workspaceMode === "worktree" ? metadata.worktreePath : null;

    const baseBranch =
      metadata.workspaceMode === "worktree" ? metadata.baseBranch : null;

    try {
      const result = db.run(
        "UPDATE runs SET workspace_mode = ?, worktree_path = ?, base_branch = ? WHERE id = ?",
        [metadata.workspaceMode, worktreePath, baseBranch, runId]
      );

      if (result.changes === 0) {
        throw new RunStoreError(
          dbPath,
          "run-not-found",
          `Run ${runId} was not found in Run Store at ${dbPath}.`
        );
      }
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "setWorkspaceMetadata",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const setHumanWaitMs = (runId: string, humanWaitMs: number): void => {
    const db = getDbForWrite();

    try {
      const result = db.run("UPDATE runs SET human_wait_ms = ? WHERE id = ?", [
        humanWaitMs,
        runId,
      ]);

      if (result.changes === 0) {
        throw new RunStoreError(
          dbPath,
          "run-not-found",
          `Run ${runId} was not found in Run Store at ${dbPath}.`
        );
      }
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "setHumanWaitMs",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const upsertRunStep = (runId: string, step: UpsertRunStepInput): void => {
    const db = getDbForWrite();
    const detailJson = JSON.stringify(step.detail);

    try {
      db.run(
        `
        INSERT INTO run_steps (
          run_id,
          sequence,
          step_name,
          step_type,
          visit_number,
          status,
          started_at,
          finished_at,
          duration_ms,
          detail_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id, sequence) DO UPDATE SET
          step_name = excluded.step_name,
          step_type = excluded.step_type,
          visit_number = excluded.visit_number,
          status = excluded.status,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at,
          duration_ms = excluded.duration_ms,
          detail_json = excluded.detail_json
        `,
        [
          runId,
          step.sequence,
          step.stepName,
          step.stepType,
          step.visit,
          step.status,
          step.startedAt,
          step.finishedAt,
          step.durationMs,
          detailJson,
        ]
      );
    } catch (error) {
      const normalizedError =
        error instanceof Error ? error : new Error(String(error));

      if (isForeignKeyError(normalizedError)) {
        throw new RunStoreError(
          dbPath,
          "run-not-found",
          `Run ${runId} was not found in Run Store at ${dbPath}.`,
          { cause: normalizedError }
        );
      }

      throw wrapSqliteError(dbPath, "upsertRunStep", normalizedError);
    }
  };

  const completeRun = (runId: string, input: CompleteRunInput): void => {
    const db = getDbForWrite();

    const failureJson =
      input.status === "failed" ? JSON.stringify(input.failure) : null;

    try {
      const result =
        input.humanWaitMs === undefined
          ? db.run(
              `
              UPDATE runs
              SET status = ?, finished_at = ?, duration_ms = ?, failure_json = ?
              WHERE id = ?
              `,
              [
                input.status,
                input.finishedAt,
                input.durationMs,
                failureJson,
                runId,
              ]
            )
          : db.run(
              `
              UPDATE runs
              SET status = ?, finished_at = ?, duration_ms = ?, human_wait_ms = ?, failure_json = ?
              WHERE id = ?
              `,
              [
                input.status,
                input.finishedAt,
                input.durationMs,
                input.humanWaitMs,
                failureJson,
                runId,
              ]
            );

      if (result.changes === 0) {
        throw new RunStoreError(
          dbPath,
          "run-not-found",
          `Run ${runId} was not found in Run Store at ${dbPath}.`
        );
      }
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "completeRun",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const listRuns = (filter: ListRunsFilter = {}): RunHeader[] => {
    const db = getDbForReadOrDelete();

    if (db === null) {
      return [];
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filter.repo !== undefined) {
      conditions.push("repo_key = ?");
      params.push(filter.repo.toLowerCase());
    }

    if (filter.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }

    if (filter.issueNumber !== undefined) {
      conditions.push("issue_number = ?");
      params.push(filter.issueNumber);
    }

    if (filter.pipelineName !== undefined) {
      conditions.push("pipeline_name = ?");
      params.push(filter.pipelineName);
    }

    if (filter.flowId !== undefined) {
      conditions.push("flow_id = ?");
      params.push(filter.flowId);
    }

    if (filter.trigger !== undefined) {
      conditions.push("trigger = ?");
      params.push(filter.trigger);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    let limitClause = "";

    if (filter.limit !== undefined) {
      limitClause = "LIMIT ?";
      params.push(filter.limit);
    }

    const sql = `
      SELECT *
      FROM runs
      ${whereClause}
      ORDER BY started_at DESC, id DESC
      ${limitClause}
    `;

    try {
      const rows = db.query<RunRow, (string | number)[]>(sql).all(...params);

      return rows.map((row) => mapRunRow(dbPath, row));
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "listRuns",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const listRunsForFlow = (flowId: string): RunHeader[] => {
    const db = getDbForReadOrDelete();

    if (db === null) {
      return [];
    }

    try {
      const rows = db
        .query<RunRow, [string]>(
          `
          SELECT *
          FROM runs
          WHERE flow_id = ?
          ORDER BY started_at ASC, id ASC
          `
        )
        .all(flowId);

      return rows.map((row) => mapRunRow(dbPath, row));
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "listRunsForFlow",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const findLatestIncompleteFlowId = (repo: string): string | null => {
    const db = getDbForReadOrDelete();

    if (db === null) {
      return null;
    }

    interface FlowScanRow {
      id: string;
      flow_id: string;
      issue_number: number;
      status: string;
      started_at: string;
    }

    try {
      const rows = db
        .query<FlowScanRow, [string]>(
          `
          SELECT id, flow_id, issue_number, status, started_at
          FROM runs
          WHERE repo_key = ? AND flow_id IS NOT NULL
          ORDER BY started_at ASC, id ASC
          `
        )
        .all(repo.toLowerCase());

      interface FlowStateSummary {
        latestStatusByIssue: Map<number, string>;
        latestStartedAt: string;
        latestId: string;
      }

      const flows = new Map<string, FlowStateSummary>();

      for (const row of rows) {
        const existing = flows.get(row.flow_id);

        if (existing === undefined) {
          flows.set(row.flow_id, {
            latestStatusByIssue: new Map([[row.issue_number, row.status]]),
            latestStartedAt: row.started_at,
            latestId: row.id,
          });
        } else {
          existing.latestStatusByIssue.set(row.issue_number, row.status);
          existing.latestStartedAt = row.started_at;
          existing.latestId = row.id;
        }
      }

      let bestFlowId: string | null = null;
      let bestStartedAt = "";
      let bestId = "";

      for (const [flowId, summary] of flows.entries()) {
        let hasUnresolvedIssue = false;

        for (const status of summary.latestStatusByIssue.values()) {
          if (status === "failed" || status === "interrupted") {
            hasUnresolvedIssue = true;
            break;
          }
        }

        if (!hasUnresolvedIssue) {
          continue;
        }

        const isNewer =
          bestFlowId === null ||
          summary.latestStartedAt > bestStartedAt ||
          (summary.latestStartedAt === bestStartedAt &&
            summary.latestId > bestId);

        if (isNewer) {
          bestFlowId = flowId;
          bestStartedAt = summary.latestStartedAt;
          bestId = summary.latestId;
        }
      }

      return bestFlowId;
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "findLatestIncompleteFlowId",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const findLatestRunForIssue = (
    input: FindLatestRunForIssueInput
  ): RunHeader | null => {
    if (input.statuses.length === 0) {
      return null;
    }

    const db = getDbForReadOrDelete();

    if (db === null) {
      return null;
    }

    const placeholders = input.statuses.map(() => "?").join(", ");

    const sql = `
      SELECT *
      FROM runs
      WHERE repo_key = ? AND issue_number = ? AND status IN (${placeholders})
      ORDER BY started_at DESC, id DESC
      LIMIT 1
    `;

    try {
      const row = db
        .query<RunRow, (string | number)[]>(sql)
        .get(input.repo.toLowerCase(), input.issueNumber, ...input.statuses);

      return row === null ? null : mapRunRow(dbPath, row);
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "findLatestRunForIssue",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const getRun = (runId: string): RunWithSteps | null => {
    const db = getDbForReadOrDelete();

    if (db === null) {
      return null;
    }

    try {
      const runRow = db
        .query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?")
        .get(runId);

      if (runRow === null) {
        return null;
      }

      const header = mapRunRow(dbPath, runRow);

      const stepRows = db
        .query<RunStepRow, [string]>(
          "SELECT * FROM run_steps WHERE run_id = ? ORDER BY sequence ASC"
        )
        .all(runId);

      return {
        ...header,
        steps: stepRows.map((row) => mapRunStepRow(dbPath, row)),
      };
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "getRun",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const getRunLineage = (runId: string): RunWithSteps[] => {
    const chain: RunWithSteps[] = [];
    const visited = new Set<string>();
    let currentId: string | null = runId;

    while (currentId !== null && !visited.has(currentId)) {
      visited.add(currentId);
      const run = getRun(currentId);

      if (run === null) {
        break;
      }

      chain.push(run);
      currentId = run.resumedFromRunId;
    }

    chain.reverse();

    return chain;
  };

  const getRunHeaders = (runIds: readonly string[]): GetRunHeadersResult => {
    const uniqueIds = dedupePreserveOrder(runIds);

    if (uniqueIds.length === 0) {
      return { found: [], missingIds: [] };
    }

    const db = getDbForReadOrDelete();

    if (db === null) {
      return { found: [], missingIds: uniqueIds };
    }

    const placeholders = uniqueIds.map(() => "?").join(", ");

    try {
      const rows = db
        .query<RunRow, string[]>(
          `SELECT * FROM runs WHERE id IN (${placeholders})`
        )
        .all(...uniqueIds);

      const byId = new Map<string, RunHeader>();

      for (const row of rows) {
        const mapped = mapRunRow(dbPath, row);
        byId.set(mapped.id, mapped);
      }

      const found: RunHeader[] = [];
      const missingIds: string[] = [];

      for (const id of uniqueIds) {
        const header = byId.get(id);

        if (header === undefined) {
          missingIds.push(id);
        } else {
          found.push(header);
        }
      }

      return { found, missingIds };
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "getRunHeaders",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  const deleteRuns = (runIds: readonly string[]): DeleteRunsResult => {
    const uniqueIds = dedupePreserveOrder(runIds);

    if (uniqueIds.length === 0) {
      return { deleted: true, deletedCount: 0 };
    }

    const db = getDbForReadOrDelete();

    if (db === null) {
      return { deleted: false, missingIds: uniqueIds };
    }

    const placeholders = uniqueIds.map(() => "?").join(", ");

    try {
      const performDelete = db.transaction((): DeleteRunsResult => {
        const existingRows = db
          .query<{ id: string }, string[]>(
            `SELECT id FROM runs WHERE id IN (${placeholders})`
          )
          .all(...uniqueIds);

        const existingSet = new Set(existingRows.map((row) => row.id));
        const missingIds = uniqueIds.filter((id) => !existingSet.has(id));

        if (missingIds.length > 0) {
          return { deleted: false, missingIds };
        }

        const result = db.run(
          `DELETE FROM runs WHERE id IN (${placeholders})`,
          uniqueIds
        );

        return { deleted: true, deletedCount: result.changes };
      });

      const outcome = performDelete();

      if (outcome.deleted && outcome.deletedCount > 0) {
        db.run("PRAGMA incremental_vacuum");
      }

      return outcome;
    } catch (error) {
      throw wrapSqliteError(
        dbPath,
        "deleteRuns",
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };

  return {
    get dbPath(): string {
      return dbPath;
    },
    createRun,
    setSharedConversationId,
    setWorkspaceMetadata,
    setHumanWaitMs,
    upsertRunStep,
    completeRun,
    listRuns,
    listRunsForFlow,
    findLatestIncompleteFlowId,
    findLatestRunForIssue,
    getRun,
    getRunLineage,
    getRunHeaders,
    deleteRuns,
    close,
    [Symbol.dispose]: close,
  };
};
