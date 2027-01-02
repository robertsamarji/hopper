import { formatDeniedActionsSummary } from "./agy-turn-transport.ts";
import type {
  CapturedText,
  RunAgentQuestionAnswer,
  RunAgentQuestionRound,
  RunCommandAttempt,
  RunCommandOutcome,
  RunCommandStepDetail,
  RunCommandTransition,
  RunFailure,
  RunHeader,
  RunOutcomeHandler,
  RunOutcomeHandlerNextAction,
  RunPromptFailure,
  RunPromptSource,
  RunPromptStepDetail,
  RunPromptSummarization,
  RunStatus,
  RunStep,
  RunStepStatus,
  RunWithSteps,
} from "./run-store.ts";

const LINE_SPLIT_PATTERN = /\r?\n/u;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

const RUNS_TABLE_HEADERS = [
  "STATUS",
  "RUN ID",
  "FLOW",
  "REPO",
  "ISSUE",
  "PIPELINE",
  "DURATION",
  "STARTED",
  "TITLE",
] as const;

const ANSI_RESET = "\u001B[0m";

const STATUS_ANSI_CODES: Record<RunStatus, string> = {
  succeeded: "\u001B[32m",
  failed: "\u001B[31m",
  interrupted: "\u001B[33m",
  running: "\u001B[36m",
};

export type DurationStyle = "standard" | "compact";

export type DurationNullLabel = "-" | "running";

export interface DurationFormatOptions {
  style?: DurationStyle;
  nullLabel?: DurationNullLabel;
}

export interface AnsiColorOptions {
  stdoutIsTTY: boolean;
  env: NodeJS.ProcessEnv;
}

export interface FormatRunShowOptions {
  useColor: boolean;
}

export interface FormatAgentQuestionRoundsOptions {
  indent?: string;
  formatDuration?: (durationMs: number) => string;
}

export interface PresentedCapturedText {
  nodeId: string;
  captured: CapturedText;
  mode: "head" | "tail";
  lineCount: number;
  truncationBanner: string | null;
}

export interface PresentedPromptFailure {
  nodeId: string;
  kind: RunPromptFailure["kind"];
  message: string;
  details: string[];
  stdout: PresentedCapturedText | null;
  stderr: PresentedCapturedText | null;
  raw: RunPromptFailure;
}

export type PresentedAgentQuestionsSeverity = "normal" | "warning" | "error";

export interface PresentedAgentQuestions {
  nodeId: string;
  rounds: readonly RunAgentQuestionRound[];
  roundCount: number;
  questionCount: number;
  severity: PresentedAgentQuestionsSeverity;
  autoExpand: boolean;
}

export type PresentedPromptSummarization =
  | {
      status: "running";
      nodeId: string;
      model: string;
    }
  | {
      status: "succeeded";
      nodeId: string;
      model: string;
      numTurns: number | null;
      durationSeconds: number | null;
      summary: PresentedCapturedText;
      stderr: PresentedCapturedText | null;
    }
  | {
      status: "failed" | "interrupted";
      nodeId: string;
      model: string;
      failure: PresentedPromptFailure;
    };

export type PresentedPromptResponse =
  | {
      kind: "captured";
      nodeId: string;
      content: PresentedCapturedText;
      mainTurnPreserved: boolean;
    }
  | {
      kind: "in-progress";
      nodeId: string;
    };

export interface PresentedPromptMetadataEntry {
  key: "model" | "permissions" | "prompt" | "conversation" | "preamble";
  label: string;
  shortKey: string;
  value: string;
}

export interface PresentedPromptStepDetail {
  stepType: "prompt";
  model: string;
  permissions: string;
  promptSource: RunPromptSource;
  promptSourceLabel: string;
  slashCommands: string[];
  conversationId: string | null;
  includedPreamble: boolean | null;
  activeExecutionMs: number | null;
  humanWaitMs: number;
  metadata: PresentedPromptMetadataEntry[];
  agentQuestions: PresentedAgentQuestions | null;
  summarization: PresentedPromptSummarization | null;
  response: PresentedPromptResponse | null;
  stderr: PresentedCapturedText | null;
  failure: PresentedPromptFailure | null;
}

export type PresentedCommandStreams =
  | {
      kind: "running";
      nodeId: string;
    }
  | {
      kind: "empty";
      nodeId: string;
    }
  | {
      kind: "captured";
      stdout: PresentedCapturedText | null;
      stderr: PresentedCapturedText | null;
    };

export type PresentedOutcomeHandler =
  | {
      handlerAction: "command";
      nodeId: string;
      branch: RunOutcomeHandler["branch"];
      command: string;
      status: RunStatus;
      outcomeBadge: string;
      durationMs: number | null;
      streams: PresentedCommandStreams;
      nextAction: string | null;
    }
  | {
      handlerAction: "prompt";
      nodeId: string;
      branch: RunOutcomeHandler["branch"];
      status: RunStepStatus;
      model: string;
      permissions: string;
      promptSource: RunPromptSource;
      promptSourceLabel: string;
      slashCommands: string[];
      conversationId: string | null;
      durationMs: number | null;
      activeExecutionMs: number | null;
      humanWaitMs: number;
      agentQuestions: PresentedAgentQuestions | null;
      response: PresentedCapturedText | null;
      stderr: PresentedCapturedText | null;
      failure: PresentedPromptFailure | null;
      nextAction: string | null;
    };

export interface PresentedCommandAttempt {
  nodeId: string;
  attempt: number;
  maxAttempts: number;
  command: string;
  status: RunStatus;
  outcomeBadge: string;
  durationMs: number | null;
  streams: PresentedCommandStreams;
  outcomeHandler: PresentedOutcomeHandler | null;
}

export interface PresentedCommandTransition {
  nodeId: string;
  label: string;
  raw: RunCommandTransition;
}

export interface PresentedCommandStepDetail {
  stepType: "command";
  maxRetries: number;
  attempts: PresentedCommandAttempt[];
  transition: PresentedCommandTransition | null;
}

export type PresentedStepDetail =
  | PresentedPromptStepDetail
  | PresentedCommandStepDetail;

export interface PresentedRunStep {
  nodeId: string;
  sequence: number;
  stepName: string;
  visit: number;
  visitLabel: string;
  status: RunStepStatus;
  durationMs: number | null;
  detail: PresentedStepDetail;
}

export interface PresentedRunHeader {
  id: string;
  status: RunStatus;
  repo: string;
  issue: RunHeader["issue"];
  pipelineName: string;
  conversation: RunHeader["conversation"];
  sharedConversationId: string | null;
  resumedFromRunId: string | null;
  resumedFromStep: string | null;
  workspaceMode: RunHeader["workspaceMode"];
  worktreePath: string | null;
  baseBranch: string | null;
  projectRoot: string;
  trigger: RunHeader["trigger"];
  flowId: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  humanWaitMs: number;
  failure: RunFailure | null;
}

export interface PresentedRunDetail {
  header: PresentedRunHeader;
  steps: PresentedRunStep[];
}

export const shouldUseAnsiColor = ({
  stdoutIsTTY,
  env,
}: AnsiColorOptions): boolean => stdoutIsTTY && env.NO_COLOR === undefined;

const pad2 = (value: number): string => String(value).padStart(2, "0");

export const formatDurationMs = (
  durationMs: number,
  style: DurationStyle = "standard"
): string => {
  const safeMs = Math.max(0, durationMs);

  if (safeMs < MS_PER_SECOND) {
    return `${Math.round(safeMs)}ms`;
  }

  if (style === "compact") {
    const totalSeconds = Math.round(safeMs / MS_PER_SECOND);

    if (totalSeconds < SECONDS_PER_MINUTE) {
      return `${totalSeconds}s`;
    }

    const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
    const seconds = totalSeconds % SECONDS_PER_MINUTE;

    return `${minutes}m${pad2(seconds)}s`;
  }

  const totalSeconds = safeMs / MS_PER_SECOND;

  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds.toFixed(1)}s`;
  }

  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const remainingSeconds = Math.round(totalSeconds % SECONDS_PER_MINUTE);

  if (remainingSeconds === SECONDS_PER_MINUTE) {
    return `${minutes + 1}m 0s`;
  }

  return `${minutes}m ${remainingSeconds}s`;
};

export const formatOptionalDurationMs = (
  durationMs: number | null,
  options: DurationFormatOptions = {}
): string => {
  const style = options.style ?? "standard";
  const nullLabel = options.nullLabel ?? "-";

  if (durationMs === null) {
    return nullLabel;
  }

  return formatDurationMs(durationMs, style);
};

export const formatDurationWithWait = (
  durationMs: number | null,
  humanWaitMs: number,
  options: DurationFormatOptions = {}
): string => {
  const style = options.style ?? "standard";
  const wall = formatOptionalDurationMs(durationMs, options);

  if (humanWaitMs > 0) {
    return `${wall} (${formatDurationMs(humanWaitMs, style)} wait)`;
  }

  return wall;
};

export const formatDurationWithActiveWait = (
  durationMs: number | null,
  activeExecutionMs: number | null,
  humanWaitMs: number,
  options: DurationFormatOptions = {}
): string => {
  const style = options.style ?? "standard";
  const wall = formatOptionalDurationMs(durationMs, options);

  if (humanWaitMs > 0) {
    return `${wall} (${formatOptionalDurationMs(activeExecutionMs, options)} active, ${formatDurationMs(humanWaitMs, style)} wait)`;
  }

  return wall;
};

export const formatLocalTimestamp = (isoTimestamp: string): string => {
  const date = new Date(isoTimestamp);

  if (Number.isNaN(date.getTime())) {
    return isoTimestamp;
  }

  const year = String(date.getFullYear());
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());

  return `${year}-${month}-${day} ${hours}:${minutes}`;
};

export const hasCapturedContent = (
  captured: CapturedText | null
): captured is CapturedText =>
  captured !== null && (captured.text.length > 0 || captured.truncated);

export const formatTruncationBanner = (
  captured: CapturedText,
  mode: "head" | "tail"
): string => {
  if (mode === "head") {
    return `[truncated: showing first 64 KiB; ${captured.omittedChars} chars omitted from end]`;
  }

  return `[truncated: showing last 64 KiB; ${captured.omittedChars} chars omitted from start]`;
};

export const formatPromptSource = (source: RunPromptSource): string =>
  source.source === "inline" ? "inline" : `file:${source.path}`;

export const formatRunResumedFromLine = (
  run: Pick<RunHeader, "resumedFromRunId" | "resumedFromStep">
): string | null => {
  if (run.resumedFromRunId === null) {
    return null;
  }

  const stepSuffix =
    run.resumedFromStep === null ? "" : ` (step: ${run.resumedFromStep})`;

  return `Resumed from: ${run.resumedFromRunId}${stepSuffix}`;
};

export const formatRunWorktreeLine = (
  run: Pick<RunHeader, "worktreePath">
): string | null =>
  run.worktreePath === null ? null : `Worktree: ${run.worktreePath}`;

export const formatCommandOutcomeBadge = (
  outcome: RunCommandOutcome
): string => {
  switch (outcome.status) {
    case "running": {
      return "running";
    }

    case "succeeded": {
      return "exit=0";
    }

    case "failed": {
      if (outcome.signal !== null) {
        return outcome.exitCode === null
          ? `signal=${outcome.signal}`
          : `signal=${outcome.signal}, exit=${outcome.exitCode}`;
      }

      return `exit=${outcome.exitCode ?? 1}`;
    }

    case "timed_out": {
      return `timeout (${outcome.timeoutSeconds}s)`;
    }

    case "interrupted": {
      return "interrupted";
    }

    case "error": {
      return `error (${outcome.errorMessage})`;
    }

    default: {
      return "error";
    }
  }
};

export const commandOutcomeToRunStatus = (
  outcome: RunCommandOutcome
): RunStatus => {
  switch (outcome.status) {
    case "running": {
      return "running";
    }

    case "succeeded": {
      return "succeeded";
    }

    case "interrupted": {
      return "interrupted";
    }

    case "failed":
    case "timed_out":
    case "error": {
      return "failed";
    }

    default: {
      return "failed";
    }
  }
};

export const formatNextAction = (
  action: RunOutcomeHandlerNextAction
): string => {
  switch (action.action) {
    case "continue": {
      return "continue";
    }

    case "retry": {
      return "retry";
    }

    case "jump": {
      return `jump -> ${action.target}`;
    }

    case "stop": {
      return `stop (${action.outcome})`;
    }

    default: {
      return "continue";
    }
  }
};

export const formatCommandTransition = (
  transition: RunCommandTransition
): string => {
  switch (transition.action) {
    case "continue": {
      return `continue (${transition.branch})`;
    }

    case "stop": {
      return `stop (${transition.outcome}, ${transition.branch})`;
    }

    case "jump": {
      return `jump -> ${transition.target} (${transition.branch}, maxJumps=${transition.maxJumps})`;
    }

    case "retry-exhausted": {
      return `retry-exhausted (maxRetries=${transition.maxRetries})`;
    }

    case "outcome-handler-failed": {
      return `outcome-handler-failed (${transition.branch} · ${transition.handlerAction})`;
    }

    case "jump-limit-exceeded": {
      return `jump-limit-exceeded -> ${transition.target} (${transition.branch}, maxJumps=${transition.maxJumps})`;
    }

    case "invalid-jump-target": {
      return `invalid-jump-target -> ${transition.target} (${transition.branch})`;
    }

    case "interrupted": {
      return "interrupted";
    }

    default: {
      return "unknown";
    }
  }
};

export const formatPromptFailureDetails = (
  failure: RunPromptFailure
): string[] => {
  const metaParts: string[] = [];

  if (failure.exitCode !== null) {
    metaParts.push(`exit=${failure.exitCode}`);
  }

  if (failure.status !== null) {
    metaParts.push(`status=${failure.status}`);
  }

  if (failure.finishedReason !== null) {
    metaParts.push(`reason=${failure.finishedReason}`);
  }

  if (failure.agyError !== null) {
    const detail =
      failure.agyError.short_error ??
      failure.agyError.reason ??
      failure.agyError.status;

    if (detail !== undefined && detail.length > 0) {
      metaParts.push(`agy=${detail}`);
    }
  }

  if (failure.deniedActions.length > 0) {
    metaParts.push(
      `denied=${formatDeniedActionsSummary(failure.deniedActions)}`
    );
  }

  return metaParts;
};

export const formatAgentQuestionAnswer = (
  answer: RunAgentQuestionAnswer
): string => {
  if (answer.status === "skipped") {
    return "(skipped)";
  }

  if (answer.status === "unanswered") {
    return "(unanswered)";
  }

  const parts = [...answer.selectedOptions];

  if (answer.otherText !== null && answer.otherText.length > 0) {
    parts.push(`Other: ${answer.otherText}`);
  }

  return parts.length > 0 ? parts.join(", ") : "(none)";
};

const appendCapturedBlock = (
  lines: string[],
  label: string,
  captured: CapturedText,
  mode: "head" | "tail",
  indent: string
): void => {
  lines.push(`${indent}${label}`);

  const bodyIndent = `${indent}  `;

  if (captured.truncated && mode === "tail") {
    lines.push(`${bodyIndent}${formatTruncationBanner(captured, "tail")}`);
  }

  if (captured.text.length === 0) {
    lines.push(`${bodyIndent}(no output)`);
  } else {
    for (const textLine of captured.text.split(LINE_SPLIT_PATTERN)) {
      lines.push(`${bodyIndent}${textLine}`);
    }
  }

  if (captured.truncated && mode === "head") {
    lines.push(`${bodyIndent}${formatTruncationBanner(captured, "head")}`);
  }
};

export const formatAgentQuestionRoundsLines = (
  rounds: readonly RunAgentQuestionRound[],
  options: FormatAgentQuestionRoundsOptions = {}
): string[] => {
  const indent = options.indent ?? "";
  const formatWaitDuration = options.formatDuration ?? formatDurationMs;
  const lines: string[] = [];
  const roundBodyIndent = `${indent}  `;
  const questionBodyIndent = `${roundBodyIndent}  `;

  for (const round of rounds) {
    const waitSuffix =
      "waitMs" in round && round.waitMs > 0
        ? `, ${formatWaitDuration(round.waitMs)} wait`
        : "";

    lines.push(
      `${indent}Round ${round.round} (${round.outcome}${waitSuffix}):`
    );

    if (hasCapturedContent(round.precedingContext)) {
      appendCapturedBlock(
        lines,
        "Context:",
        round.precedingContext,
        "tail",
        roundBodyIndent
      );
    }

    for (const [index, question] of round.questions.entries()) {
      const modeLabel =
        question.selectionMode === "single" ? "single-select" : "multi-select";

      lines.push(
        `${roundBodyIndent}Q${index + 1} (${modeLabel}): ${question.prompt}`
      );

      const displayOptions = question.allowOther
        ? [...question.options, "Other (free text)"]
        : question.options;

      if (displayOptions.length > 0) {
        lines.push(
          `${questionBodyIndent}Options: ${displayOptions.join(", ")}`
        );
      }

      lines.push(
        `${questionBodyIndent}Answer: ${formatAgentQuestionAnswer(question.answer)}`
      );
    }
  }

  return lines;
};

const countTextLines = (text: string): number => {
  if (text.length === 0) {
    return 0;
  }

  let count = 1;

  for (const ch of text) {
    if (ch === "\n") {
      count += 1;
    }
  }

  return count;
};

const presentCapturedText = (
  nodeId: string,
  captured: CapturedText,
  mode: "head" | "tail"
): PresentedCapturedText => ({
  nodeId,
  captured,
  mode,
  lineCount: countTextLines(captured.text),
  truncationBanner: captured.truncated
    ? formatTruncationBanner(captured, mode)
    : null,
});

const presentPromptFailure = (
  nodeId: string,
  failure: RunPromptFailure
): PresentedPromptFailure => ({
  nodeId,
  kind: failure.kind,
  message: failure.message,
  details: formatPromptFailureDetails(failure),
  stdout: hasCapturedContent(failure.stdout)
    ? presentCapturedText(`${nodeId}:stdout`, failure.stdout, "tail")
    : null,
  stderr: hasCapturedContent(failure.stderr)
    ? presentCapturedText(`${nodeId}:stderr`, failure.stderr, "tail")
    : null,
  raw: failure,
});

const resolveAgentQuestionsSeverity = (
  rounds: readonly RunAgentQuestionRound[]
): PresentedAgentQuestionsSeverity => {
  if (rounds.some((round) => round.outcome === "unattended-rejected")) {
    return "error";
  }

  if (
    rounds.some(
      (round) => round.outcome === "interrupted" || round.outcome === "waiting"
    )
  ) {
    return "warning";
  }

  return "normal";
};

const shouldAutoExpandAgentQuestions = (
  status: RunStepStatus,
  failure: RunPromptFailure | null,
  rounds: readonly RunAgentQuestionRound[]
): boolean => {
  if (rounds.length === 0) {
    return false;
  }

  if (failure?.kind === "unattended-agent-question") {
    return true;
  }

  return (
    status === "interrupted" &&
    rounds.some(
      (round) => round.outcome === "waiting" || round.outcome === "interrupted"
    )
  );
};

const presentAgentQuestions = (
  parentId: string,
  status: RunStepStatus,
  failure: RunPromptFailure | null,
  rounds: readonly RunAgentQuestionRound[]
): PresentedAgentQuestions | null => {
  if (rounds.length === 0) {
    return null;
  }

  let questionCount = 0;

  for (const round of rounds) {
    questionCount += round.questions.length;
  }

  return {
    nodeId: `${parentId}:questions`,
    rounds,
    roundCount: rounds.length,
    questionCount,
    severity: resolveAgentQuestionsSeverity(rounds),
    autoExpand: shouldAutoExpandAgentQuestions(status, failure, rounds),
  };
};

const presentPromptSummarization = (
  parentId: string,
  summarization: RunPromptSummarization
): PresentedPromptSummarization => {
  if (summarization.status === "running") {
    return {
      status: "running",
      nodeId: `${parentId}:summarization`,
      model: summarization.model,
    };
  }

  if (summarization.status === "succeeded") {
    return {
      status: "succeeded",
      nodeId: `${parentId}:summary`,
      model: summarization.model,
      numTurns: summarization.numTurns,
      durationSeconds: summarization.durationSeconds,
      summary: presentCapturedText(
        `${parentId}:summary`,
        summarization.summary,
        "head"
      ),
      stderr: hasCapturedContent(summarization.stderr)
        ? presentCapturedText(
            `${parentId}:summarization-stderr`,
            summarization.stderr,
            "tail"
          )
        : null,
    };
  }

  const nodeId = `${parentId}:summarization`;

  return {
    status: summarization.status,
    nodeId,
    model: summarization.model,
    failure: presentPromptFailure(nodeId, summarization.failure),
  };
};

const presentPromptStepDetail = (
  parentId: string,
  step: RunStep,
  detail: RunPromptStepDetail,
  runConversation: RunHeader["conversation"]
): PresentedPromptStepDetail => {
  const promptSourceLabel = formatPromptSource(detail.promptSource);

  const metadata: PresentedPromptMetadataEntry[] = [
    { key: "model", label: "Model", shortKey: "model", value: detail.model },
    {
      key: "permissions",
      label: "Permissions",
      shortKey: "perms",
      value: detail.permissions,
    },
    {
      key: "prompt",
      label: "Prompt",
      shortKey: "source",
      value: promptSourceLabel,
    },
  ];

  const isIsolatedOverride =
    runConversation === "shared" && detail.conversation === "isolated";

  if (detail.conversationId !== null) {
    metadata.push({
      key: "conversation",
      label: "Conversation",
      shortKey: "conv",
      value: isIsolatedOverride
        ? `${detail.conversationId} (isolated)`
        : detail.conversationId,
    });
  } else if (isIsolatedOverride) {
    metadata.push({
      key: "conversation",
      label: "Conversation",
      shortKey: "conv",
      value: "(isolated)",
    });
  }

  if (detail.includedPreamble !== null) {
    metadata.push({
      key: "preamble",
      label: "Preamble",
      shortKey: "preamble",
      value: detail.includedPreamble ? "yes" : "no",
    });
  }

  const summarization =
    detail.summarization === null
      ? null
      : presentPromptSummarization(parentId, detail.summarization);

  const mainTurnPreserved =
    detail.summarization !== null &&
    (detail.summarization.status === "failed" ||
      detail.summarization.status === "interrupted");

  let response: PresentedPromptResponse | null = null;

  if (detail.response !== null) {
    response = {
      kind: "captured",
      nodeId: `${parentId}:response`,
      content: presentCapturedText(
        `${parentId}:response`,
        detail.response,
        "head"
      ),
      mainTurnPreserved,
    };
  } else if (step.status === "running") {
    response = {
      kind: "in-progress",
      nodeId: `${parentId}:in-progress`,
    };
  }

  return {
    stepType: "prompt",
    model: detail.model,
    permissions: detail.permissions,
    promptSource: detail.promptSource,
    promptSourceLabel,
    slashCommands: [...detail.slashCommands],
    conversationId: detail.conversationId,
    includedPreamble: detail.includedPreamble,
    activeExecutionMs: detail.activeExecutionMs,
    humanWaitMs: detail.humanWaitMs,
    metadata,
    agentQuestions: presentAgentQuestions(
      parentId,
      step.status,
      detail.failure,
      detail.agentQuestions
    ),
    summarization,
    response,
    stderr: hasCapturedContent(detail.stderr)
      ? presentCapturedText(`${parentId}:stderr`, detail.stderr, "tail")
      : null,
    failure:
      detail.failure === null
        ? null
        : presentPromptFailure(`${parentId}:failure`, detail.failure),
  };
};

const presentCommandStreams = (
  parentId: string,
  outcome: RunCommandOutcome
): PresentedCommandStreams => {
  if (outcome.status === "running") {
    return {
      kind: "running",
      nodeId: `${parentId}:running`,
    };
  }

  const hasStdout = hasCapturedContent(outcome.stdout);
  const hasStderr = hasCapturedContent(outcome.stderr);

  if (!hasStdout && !hasStderr) {
    return {
      kind: "empty",
      nodeId: `${parentId}:no-output`,
    };
  }

  return {
    kind: "captured",
    stdout: hasStdout
      ? presentCapturedText(`${parentId}:stdout`, outcome.stdout, "tail")
      : null,
    stderr: hasStderr
      ? presentCapturedText(`${parentId}:stderr`, outcome.stderr, "tail")
      : null,
  };
};

const presentOutcomeHandler = (
  parentId: string,
  handler: RunOutcomeHandler
): PresentedOutcomeHandler => {
  const nodeId = `${parentId}:handler`;

  const nextAction =
    handler.nextAction === null ? null : formatNextAction(handler.nextAction);

  if (handler.handlerAction === "command") {
    return {
      handlerAction: "command",
      nodeId,
      branch: handler.branch,
      command: handler.command,
      status: commandOutcomeToRunStatus(handler.outcome),
      outcomeBadge: formatCommandOutcomeBadge(handler.outcome),
      durationMs: handler.durationMs,
      streams: presentCommandStreams(nodeId, handler.outcome),
      nextAction,
    };
  }

  return {
    handlerAction: "prompt",
    nodeId,
    branch: handler.branch,
    status: handler.status,
    model: handler.model,
    permissions: handler.permissions,
    promptSource: handler.promptSource,
    promptSourceLabel: formatPromptSource(handler.promptSource),
    slashCommands: [...handler.slashCommands],
    conversationId: handler.conversationId,
    durationMs: handler.durationMs,
    activeExecutionMs: handler.activeExecutionMs,
    humanWaitMs: handler.humanWaitMs,
    agentQuestions: presentAgentQuestions(
      nodeId,
      handler.status,
      handler.failure,
      handler.agentQuestions
    ),
    response:
      handler.response === null
        ? null
        : presentCapturedText(`${nodeId}:response`, handler.response, "head"),
    stderr: hasCapturedContent(handler.stderr)
      ? presentCapturedText(`${nodeId}:stderr`, handler.stderr, "tail")
      : null,
    failure:
      handler.failure === null
        ? null
        : presentPromptFailure(`${nodeId}:failure`, handler.failure),
    nextAction,
  };
};

const presentCommandAttempt = (
  stepNodeId: string,
  attempt: RunCommandAttempt
): PresentedCommandAttempt => {
  const nodeId = `${stepNodeId}:att:${attempt.attempt}`;

  return {
    nodeId,
    attempt: attempt.attempt,
    maxAttempts: attempt.maxAttempts,
    command: attempt.command,
    status: commandOutcomeToRunStatus(attempt.outcome),
    outcomeBadge: formatCommandOutcomeBadge(attempt.outcome),
    durationMs: attempt.durationMs,
    streams: presentCommandStreams(nodeId, attempt.outcome),
    outcomeHandler:
      attempt.outcomeHandler === null
        ? null
        : presentOutcomeHandler(nodeId, attempt.outcomeHandler),
  };
};

const presentCommandStepDetail = (
  stepNodeId: string,
  detail: RunCommandStepDetail
): PresentedCommandStepDetail => ({
  stepType: "command",
  maxRetries: detail.maxRetries,
  attempts: detail.attempts.map((attempt) =>
    presentCommandAttempt(stepNodeId, attempt)
  ),
  transition:
    detail.transition === null
      ? null
      : {
          nodeId: `${stepNodeId}:transition`,
          label: formatCommandTransition(detail.transition),
          raw: detail.transition,
        },
});

const presentRunStep = (
  step: RunStep,
  runConversation: RunHeader["conversation"]
): PresentedRunStep => {
  const nodeId = `step:${step.sequence}`;

  const visitLabel =
    step.visit > 1
      ? `Step: ${step.stepName} (visit #${step.visit} via jump)`
      : `Step: ${step.stepName}`;

  const detail: PresentedStepDetail =
    step.detail.stepType === "prompt"
      ? presentPromptStepDetail(nodeId, step, step.detail, runConversation)
      : presentCommandStepDetail(nodeId, step.detail);

  return {
    nodeId,
    sequence: step.sequence,
    stepName: step.stepName,
    visit: step.visit,
    visitLabel,
    status: step.status,
    durationMs: step.durationMs,
    detail,
  };
};

export const presentRunDetail = (run: RunWithSteps): PresentedRunDetail => ({
  header: {
    id: run.id,
    status: run.status,
    repo: run.repo,
    issue: run.issue,
    pipelineName: run.pipelineName,
    conversation: run.conversation,
    sharedConversationId: run.sharedConversationId,
    resumedFromRunId: run.resumedFromRunId,
    resumedFromStep: run.resumedFromStep,
    workspaceMode: run.workspaceMode,
    worktreePath: run.worktreePath,
    baseBranch: run.baseBranch,
    projectRoot: run.projectRoot,
    trigger: run.trigger,
    flowId: run.flowId,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    humanWaitMs: run.humanWaitMs,
    failure: run.failure,
  },
  steps: run.steps.map((step) => presentRunStep(step, run.conversation)),
});

const colorizeStatus = (status: RunStatus, useColor: boolean): string => {
  if (!useColor) {
    return status;
  }

  return `${STATUS_ANSI_CODES[status]}${status}${ANSI_RESET}`;
};

const buildRunsTableRow = (run: RunHeader): readonly string[] => [
  run.status,
  run.id,
  run.flowId ?? "-",
  run.repo,
  `#${run.issue.number}`,
  run.pipelineName,
  formatOptionalDurationMs(run.durationMs),
  formatLocalTimestamp(run.startedAt),
  run.issue.title,
];

export const formatRunsTable = (runs: readonly RunHeader[]): string => {
  const rows: (readonly string[])[] = [
    RUNS_TABLE_HEADERS,
    ...runs.map(buildRunsTableRow),
  ];

  const columnCount = RUNS_TABLE_HEADERS.length;
  const widths: number[] = Array.from({ length: columnCount }, () => 0);

  for (const row of rows) {
    for (let col = 0; col < columnCount; col += 1) {
      const cell = row[col] ?? "";

      if (cell.length > (widths[col] ?? 0)) {
        widths[col] = cell.length;
      }
    }
  }

  const formattedLines: string[] = [];

  for (const row of rows) {
    const parts: string[] = [];

    for (let col = 0; col < columnCount; col += 1) {
      const cell = row[col] ?? "";
      const isLastColumn = col === columnCount - 1;

      parts.push(isLastColumn ? cell : cell.padEnd(widths[col] ?? cell.length));
    }

    formattedLines.push(parts.join("  "));
  }

  return formattedLines.join("\n");
};

const appendPresentedCapturedBlock = (
  lines: string[],
  label: string,
  block: PresentedCapturedText,
  indent: string
): void => {
  appendCapturedBlock(lines, label, block.captured, block.mode, indent);
};

const appendPresentedAgentQuestions = (
  lines: string[],
  agentQuestions: PresentedAgentQuestions,
  indent: string
): void => {
  lines.push(
    `${indent}Agent Questions:`,
    ...formatAgentQuestionRoundsLines(agentQuestions.rounds, {
      indent: `${indent}  `,
    })
  );
};

const appendPresentedPromptFailure = (
  lines: string[],
  label: string,
  failure: PresentedPromptFailure,
  indent: string
): void => {
  lines.push(`${indent}${label} (${failure.kind}): ${failure.message}`);

  if (failure.details.length > 0) {
    lines.push(`${indent}  Details: ${failure.details.join(" | ")}`);
  }

  if (failure.stdout !== null) {
    appendPresentedCapturedBlock(
      lines,
      "Stdout:",
      failure.stdout,
      `${indent}  `
    );
  }

  if (failure.stderr !== null) {
    appendPresentedCapturedBlock(
      lines,
      "Stderr:",
      failure.stderr,
      `${indent}  `
    );
  }
};

const appendPresentedPromptSummarization = (
  lines: string[],
  summarization: PresentedPromptSummarization,
  indent: string
): void => {
  if (summarization.status === "running") {
    lines.push(`${indent}Summarization (${summarization.model}): running`);

    return;
  }

  if (summarization.status === "succeeded") {
    const metaParts: string[] = [summarization.model];

    if (summarization.numTurns !== null) {
      metaParts.push(`${summarization.numTurns} turns`);
    }

    if (summarization.durationSeconds !== null) {
      metaParts.push(`${summarization.durationSeconds}s`);
    }

    appendPresentedCapturedBlock(
      lines,
      `Summary (${metaParts.join(", ")}):`,
      summarization.summary,
      indent
    );

    if (summarization.stderr !== null) {
      appendPresentedCapturedBlock(
        lines,
        "Summarization Stderr:",
        summarization.stderr,
        indent
      );
    }

    return;
  }

  const label =
    summarization.status === "interrupted"
      ? `Summarization interrupted (${summarization.model})`
      : `Summarization failed (${summarization.model})`;

  appendPresentedPromptFailure(lines, label, summarization.failure, indent);
};

const appendPresentedPromptStepDetail = (
  lines: string[],
  detail: PresentedPromptStepDetail,
  indent: string
): void => {
  const metaLine = detail.metadata
    .map((entry) => `${entry.label}: ${entry.value}`)
    .join(" | ");

  lines.push(`${indent}${metaLine}`);

  if (detail.slashCommands.length > 0) {
    lines.push(`${indent}Slash Commands: ${detail.slashCommands.join(", ")}`);
  }

  if (detail.agentQuestions !== null) {
    appendPresentedAgentQuestions(lines, detail.agentQuestions, indent);
  }

  if (detail.summarization !== null) {
    appendPresentedPromptSummarization(lines, detail.summarization, indent);
  }

  if (detail.response !== null && detail.response.kind === "captured") {
    const responseLabel = detail.response.mainTurnPreserved
      ? "Response (main turn preserved):"
      : "Response:";

    appendPresentedCapturedBlock(
      lines,
      responseLabel,
      detail.response.content,
      indent
    );
  }

  if (detail.stderr !== null) {
    appendPresentedCapturedBlock(lines, "Stderr:", detail.stderr, indent);
  }

  if (detail.failure !== null) {
    appendPresentedPromptFailure(lines, "Failure", detail.failure, indent);
  }
};

const appendPresentedCommandStreams = (
  lines: string[],
  streams: PresentedCommandStreams,
  indent: string
): void => {
  if (streams.kind === "running") {
    return;
  }

  if (streams.kind === "empty") {
    lines.push(`${indent}(no output)`);

    return;
  }

  if (streams.stdout !== null) {
    appendPresentedCapturedBlock(lines, "Stdout:", streams.stdout, indent);
  }

  if (streams.stderr !== null) {
    appendPresentedCapturedBlock(lines, "Stderr:", streams.stderr, indent);
  }
};

const appendPresentedOutcomeHandler = (
  lines: string[],
  handler: PresentedOutcomeHandler,
  indent: string,
  useColor: boolean
): void => {
  lines.push(
    `${indent}Outcome Handler (${handler.branch} · ${handler.handlerAction}):`
  );

  const innerIndent = `${indent}  `;

  if (handler.handlerAction === "command") {
    const duration = formatOptionalDurationMs(handler.durationMs);

    lines.push(
      `${innerIndent}$ ${handler.command}`,
      `${innerIndent}Outcome: ${handler.outcomeBadge} | Duration: ${duration}`
    );
    appendPresentedCommandStreams(lines, handler.streams, innerIndent);
  } else {
    const statusText = colorizeStatus(handler.status, useColor);

    const duration = formatDurationWithActiveWait(
      handler.durationMs,
      handler.activeExecutionMs,
      handler.humanWaitMs
    );

    lines.push(
      `${innerIndent}Status: ${statusText} | Model: ${handler.model} | Permissions: ${handler.permissions} | Prompt: ${handler.promptSourceLabel} | Duration: ${duration}`
    );

    if (handler.conversationId !== null) {
      lines.push(`${innerIndent}Conversation: ${handler.conversationId}`);
    }

    if (handler.slashCommands.length > 0) {
      lines.push(
        `${innerIndent}Slash Commands: ${handler.slashCommands.join(", ")}`
      );
    }

    if (handler.agentQuestions !== null) {
      appendPresentedAgentQuestions(lines, handler.agentQuestions, innerIndent);
    }

    if (handler.response !== null) {
      appendPresentedCapturedBlock(
        lines,
        "Response:",
        handler.response,
        innerIndent
      );
    }

    if (handler.stderr !== null) {
      appendPresentedCapturedBlock(
        lines,
        "Stderr:",
        handler.stderr,
        innerIndent
      );
    }

    if (handler.failure !== null) {
      appendPresentedPromptFailure(
        lines,
        "Failure",
        handler.failure,
        innerIndent
      );
    }
  }

  if (handler.nextAction !== null) {
    lines.push(`${innerIndent}Next: ${handler.nextAction}`);
  }
};

const appendPresentedCommandAttempt = (
  lines: string[],
  attempt: PresentedCommandAttempt,
  indent: string,
  useColor: boolean
): void => {
  lines.push(
    `${indent}Attempt ${attempt.attempt}/${attempt.maxAttempts}: $ ${attempt.command}`
  );

  const innerIndent = `${indent}  `;
  const duration = formatOptionalDurationMs(attempt.durationMs);

  lines.push(
    `${innerIndent}Outcome: ${attempt.outcomeBadge} | Duration: ${duration}`
  );
  appendPresentedCommandStreams(lines, attempt.streams, innerIndent);

  if (attempt.outcomeHandler !== null) {
    appendPresentedOutcomeHandler(
      lines,
      attempt.outcomeHandler,
      innerIndent,
      useColor
    );
  }
};

const appendPresentedCommandStepDetail = (
  lines: string[],
  detail: PresentedCommandStepDetail,
  indent: string,
  useColor: boolean
): void => {
  if (detail.attempts.length === 0) {
    lines.push(`${indent}(no attempts recorded)`);
  } else {
    for (const attempt of detail.attempts) {
      appendPresentedCommandAttempt(lines, attempt, indent, useColor);
    }
  }

  if (detail.transition !== null) {
    lines.push(`${indent}Transition: ${detail.transition.label}`);
  }
};

const appendPresentedRunHeader = (
  lines: string[],
  header: PresentedRunHeader,
  useColor: boolean
): void => {
  lines.push(
    `Run: ${header.id}`,
    `Status: ${colorizeStatus(header.status, useColor)}`,
    `Repo: ${header.repo}`,
    `Issue: #${header.issue.number} ${header.issue.title}`,
    `URL: ${header.issue.url}`
  );

  if (header.issue.parentNumber !== null) {
    lines.push(`Parent: #${header.issue.parentNumber}`);
  }

  if (header.issue.issueType !== null) {
    lines.push(`Type: ${header.issue.issueType}`);
  }

  if (header.issue.labels.length > 0) {
    lines.push(`Labels: ${header.issue.labels.join(", ")}`);
  }

  lines.push(`Pipeline: ${header.pipelineName} (${header.conversation})`);

  if (header.sharedConversationId !== null) {
    lines.push(`Shared Conversation: ${header.sharedConversationId}`);
  }

  const resumedFromLine = formatRunResumedFromLine(header);

  if (resumedFromLine !== null) {
    lines.push(resumedFromLine);
  }

  lines.push(`Project Root: ${header.projectRoot}`);

  const worktreeLine = formatRunWorktreeLine(header);

  if (worktreeLine !== null) {
    lines.push(worktreeLine);
  }

  lines.push(`Trigger: ${header.trigger}`);

  if (header.flowId !== null) {
    lines.push(`Flow ID: ${header.flowId}`);
  }

  lines.push(`Started: ${header.startedAt}`);

  if (header.finishedAt !== null) {
    lines.push(`Finished: ${header.finishedAt}`);
  }

  lines.push(
    `Duration: ${formatDurationWithWait(header.durationMs, header.humanWaitMs)}`
  );

  if (header.failure !== null) {
    const stepSuffix =
      header.failure.stepName === null
        ? ""
        : ` (step: ${header.failure.stepName})`;

    lines.push(
      `Failure: ${header.failure.kind}${stepSuffix}: ${header.failure.message}`
    );
  }
};

const appendPresentedRunStep = (
  lines: string[],
  step: PresentedRunStep,
  useColor: boolean
): void => {
  const stepDuration =
    step.detail.stepType === "prompt"
      ? formatDurationWithActiveWait(
          step.durationMs,
          step.detail.activeExecutionMs,
          step.detail.humanWaitMs
        )
      : formatOptionalDurationMs(step.durationMs);

  lines.push(
    step.visitLabel,
    `  Status: ${colorizeStatus(step.status, useColor)} | Type: ${step.detail.stepType} | Duration: ${stepDuration}`
  );

  if (step.detail.stepType === "prompt") {
    appendPresentedPromptStepDetail(lines, step.detail, "  ");
  } else {
    appendPresentedCommandStepDetail(lines, step.detail, "  ", useColor);
  }
};

export const formatRunShowDocument = (
  run: RunWithSteps,
  options: FormatRunShowOptions
): string => {
  const presented = presentRunDetail(run);
  const lines: string[] = [];

  appendPresentedRunHeader(lines, presented.header, options.useColor);

  if (presented.steps.length === 0) {
    lines.push("", "(no steps recorded)");

    return lines.join("\n");
  }

  for (const step of presented.steps) {
    lines.push("");
    appendPresentedRunStep(lines, step, options.useColor);
  }

  return lines.join("\n");
};
