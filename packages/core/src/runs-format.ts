import { formatDeniedActionsSummary } from "./agy-turn-transport.ts";
import type {
  CapturedText,
  RunAgentQuestionAnswer,
  RunAgentQuestionRound,
  RunCommandAttempt,
  RunCommandOutcome,
  RunCommandStepDetail,
  RunCommandTransition,
  RunHeader,
  RunOutcomeHandler,
  RunOutcomeHandlerNextAction,
  RunPromptFailure,
  RunPromptSource,
  RunPromptStepDetail,
  RunPromptSummarization,
  RunStatus,
  RunStep,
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

export interface AnsiColorOptions {
  stdoutIsTTY: boolean;
  env: NodeJS.ProcessEnv;
}

export interface FormatRunShowOptions {
  useColor: boolean;
}

export const shouldUseAnsiColor = ({
  stdoutIsTTY,
  env,
}: AnsiColorOptions): boolean => stdoutIsTTY && env.NO_COLOR === undefined;

const pad2 = (value: number): string => String(value).padStart(2, "0");

export const formatDurationMs = (durationMs: number): string => {
  const safeMs = Math.max(0, durationMs);

  if (safeMs < MS_PER_SECOND) {
    return `${Math.round(safeMs)}ms`;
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

const formatOptionalDuration = (durationMs: number | null): string =>
  durationMs === null ? "-" : formatDurationMs(durationMs);

const formatRunDurationWithWait = (
  durationMs: number | null,
  humanWaitMs: number
): string => {
  const wall = formatOptionalDuration(durationMs);

  if (humanWaitMs > 0) {
    return `${wall} (${formatDurationMs(humanWaitMs)} wait)`;
  }

  return wall;
};

const formatPromptDurationWithBreakdown = (
  durationMs: number | null,
  activeExecutionMs: number | null,
  humanWaitMs: number
): string => {
  const wall = formatOptionalDuration(durationMs);

  if (humanWaitMs > 0) {
    return `${wall} (${formatOptionalDuration(activeExecutionMs)} active, ${formatDurationMs(humanWaitMs)} wait)`;
  }

  return wall;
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

export interface FormatAgentQuestionRoundsOptions {
  indent?: string;
  formatDuration?: (durationMs: number) => string;
}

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

const appendAgentQuestions = (
  lines: string[],
  rounds: readonly RunAgentQuestionRound[],
  indent: string
): void => {
  if (rounds.length === 0) {
    return;
  }

  lines.push(
    `${indent}Agent Questions:`,
    ...formatAgentQuestionRoundsLines(rounds, { indent: `${indent}  ` })
  );
};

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
  formatOptionalDuration(run.durationMs),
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

const hasCapturedContent = (
  captured: CapturedText | null
): captured is CapturedText =>
  captured !== null && (captured.text.length > 0 || captured.truncated);

const formatTruncationBanner = (
  captured: CapturedText,
  mode: "head" | "tail"
): string => {
  if (mode === "head") {
    return `[truncated: showing first 64 KiB; ${captured.omittedChars} chars omitted from end]`;
  }

  return `[truncated: showing last 64 KiB; ${captured.omittedChars} chars omitted from start]`;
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

const formatPromptSource = (source: RunPromptSource): string =>
  source.source === "inline" ? "inline" : `file:${source.path}`;

const appendPromptFailure = (
  lines: string[],
  label: string,
  failure: RunPromptFailure,
  indent: string
): void => {
  lines.push(`${indent}${label} (${failure.kind}): ${failure.message}`);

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

  if (metaParts.length > 0) {
    lines.push(`${indent}  Details: ${metaParts.join(" | ")}`);
  }

  if (hasCapturedContent(failure.stdout)) {
    appendCapturedBlock(
      lines,
      "Stdout:",
      failure.stdout,
      "tail",
      `${indent}  `
    );
  }

  if (hasCapturedContent(failure.stderr)) {
    appendCapturedBlock(
      lines,
      "Stderr:",
      failure.stderr,
      "tail",
      `${indent}  `
    );
  }
};

const appendPromptSummarization = (
  lines: string[],
  summarization: RunPromptSummarization,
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

    appendCapturedBlock(
      lines,
      `Summary (${metaParts.join(", ")}):`,
      summarization.summary,
      "head",
      indent
    );

    if (hasCapturedContent(summarization.stderr)) {
      appendCapturedBlock(
        lines,
        "Summarization Stderr:",
        summarization.stderr,
        "tail",
        indent
      );
    }

    return;
  }

  const label =
    summarization.status === "interrupted"
      ? `Summarization interrupted (${summarization.model})`
      : `Summarization failed (${summarization.model})`;

  appendPromptFailure(lines, label, summarization.failure, indent);
};

const appendPromptStepDetail = (
  lines: string[],
  detail: RunPromptStepDetail,
  indent: string
): void => {
  const metaParts: string[] = [
    `Model: ${detail.model}`,
    `Permissions: ${detail.permissions}`,
    `Prompt: ${formatPromptSource(detail.promptSource)}`,
  ];

  if (detail.conversationId !== null) {
    metaParts.push(`Conversation: ${detail.conversationId}`);
  }

  if (detail.includedPreamble !== null) {
    metaParts.push(`Preamble: ${detail.includedPreamble ? "yes" : "no"}`);
  }

  lines.push(`${indent}${metaParts.join(" | ")}`);

  appendAgentQuestions(lines, detail.agentQuestions, indent);

  if (detail.summarization !== null) {
    appendPromptSummarization(lines, detail.summarization, indent);
  }

  const mainTurnPreserved =
    detail.summarization !== null &&
    (detail.summarization.status === "failed" ||
      detail.summarization.status === "interrupted");

  if (detail.response !== null) {
    const responseLabel = mainTurnPreserved
      ? "Response (main turn preserved):"
      : "Response:";

    appendCapturedBlock(lines, responseLabel, detail.response, "head", indent);
  }

  if (hasCapturedContent(detail.stderr)) {
    appendCapturedBlock(lines, "Stderr:", detail.stderr, "tail", indent);
  }

  if (detail.failure !== null) {
    appendPromptFailure(lines, "Failure", detail.failure, indent);
  }
};

const formatCommandOutcomeBadge = (outcome: RunCommandOutcome): string => {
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

const appendCommandStreams = (
  lines: string[],
  outcome: RunCommandOutcome,
  indent: string
): void => {
  if (outcome.status === "running") {
    return;
  }

  const hasStdout = hasCapturedContent(outcome.stdout);
  const hasStderr = hasCapturedContent(outcome.stderr);

  if (!hasStdout && !hasStderr) {
    lines.push(`${indent}(no output)`);

    return;
  }

  if (hasStdout) {
    appendCapturedBlock(lines, "Stdout:", outcome.stdout, "tail", indent);
  }

  if (hasStderr) {
    appendCapturedBlock(lines, "Stderr:", outcome.stderr, "tail", indent);
  }
};

const formatNextAction = (action: RunOutcomeHandlerNextAction): string => {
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

const appendOutcomeHandler = (
  lines: string[],
  handler: RunOutcomeHandler,
  indent: string,
  useColor: boolean
): void => {
  lines.push(
    `${indent}Outcome Handler (${handler.branch} · ${handler.handlerAction}):`
  );

  const innerIndent = `${indent}  `;

  if (handler.handlerAction === "command") {
    const badge = formatCommandOutcomeBadge(handler.outcome);
    const duration = formatOptionalDuration(handler.durationMs);

    lines.push(
      `${innerIndent}$ ${handler.command}`,
      `${innerIndent}Outcome: ${badge} | Duration: ${duration}`
    );
    appendCommandStreams(lines, handler.outcome, innerIndent);
  } else {
    const statusText = colorizeStatus(handler.status, useColor);

    const duration = formatPromptDurationWithBreakdown(
      handler.durationMs,
      handler.activeExecutionMs,
      handler.humanWaitMs
    );

    lines.push(
      `${innerIndent}Status: ${statusText} | Model: ${handler.model} | Permissions: ${handler.permissions} | Prompt: ${formatPromptSource(handler.promptSource)} | Duration: ${duration}`
    );

    if (handler.conversationId !== null) {
      lines.push(`${innerIndent}Conversation: ${handler.conversationId}`);
    }

    appendAgentQuestions(lines, handler.agentQuestions, innerIndent);

    if (handler.response !== null) {
      appendCapturedBlock(
        lines,
        "Response:",
        handler.response,
        "head",
        innerIndent
      );
    }

    if (hasCapturedContent(handler.stderr)) {
      appendCapturedBlock(
        lines,
        "Stderr:",
        handler.stderr,
        "tail",
        innerIndent
      );
    }

    if (handler.failure !== null) {
      appendPromptFailure(lines, "Failure", handler.failure, innerIndent);
    }
  }

  if (handler.nextAction !== null) {
    lines.push(`${innerIndent}Next: ${formatNextAction(handler.nextAction)}`);
  }
};

const formatCommandTransition = (transition: RunCommandTransition): string => {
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

const appendCommandAttempt = (
  lines: string[],
  attempt: RunCommandAttempt,
  indent: string,
  useColor: boolean
): void => {
  lines.push(
    `${indent}Attempt ${attempt.attempt}/${attempt.maxAttempts}: $ ${attempt.command}`
  );

  const innerIndent = `${indent}  `;
  const badge = formatCommandOutcomeBadge(attempt.outcome);
  const duration = formatOptionalDuration(attempt.durationMs);

  lines.push(`${innerIndent}Outcome: ${badge} | Duration: ${duration}`);
  appendCommandStreams(lines, attempt.outcome, innerIndent);

  if (attempt.outcomeHandler !== null) {
    appendOutcomeHandler(lines, attempt.outcomeHandler, innerIndent, useColor);
  }
};

const appendCommandStepDetail = (
  lines: string[],
  detail: RunCommandStepDetail,
  indent: string,
  useColor: boolean
): void => {
  if (detail.attempts.length === 0) {
    lines.push(`${indent}(no attempts recorded)`);
  } else {
    for (const attempt of detail.attempts) {
      appendCommandAttempt(lines, attempt, indent, useColor);
    }
  }

  if (detail.transition !== null) {
    lines.push(
      `${indent}Transition: ${formatCommandTransition(detail.transition)}`
    );
  }
};

const appendRunHeader = (
  lines: string[],
  run: RunWithSteps,
  useColor: boolean
): void => {
  lines.push(
    `Run: ${run.id}`,
    `Status: ${colorizeStatus(run.status, useColor)}`,
    `Repo: ${run.repo}`,
    `Issue: #${run.issue.number} ${run.issue.title}`,
    `URL: ${run.issue.url}`
  );

  if (run.issue.parentNumber !== null) {
    lines.push(`Parent: #${run.issue.parentNumber}`);
  }

  if (run.issue.issueType !== null) {
    lines.push(`Type: ${run.issue.issueType}`);
  }

  if (run.issue.labels.length > 0) {
    lines.push(`Labels: ${run.issue.labels.join(", ")}`);
  }

  lines.push(`Pipeline: ${run.pipelineName} (${run.conversation})`);

  if (run.sharedConversationId !== null) {
    lines.push(`Shared Conversation: ${run.sharedConversationId}`);
  }

  lines.push(`Project Root: ${run.projectRoot}`, `Trigger: ${run.trigger}`);

  if (run.flowId !== null) {
    lines.push(`Flow ID: ${run.flowId}`);
  }

  lines.push(`Started: ${run.startedAt}`);

  if (run.finishedAt !== null) {
    lines.push(`Finished: ${run.finishedAt}`);
  }

  lines.push(
    `Duration: ${formatRunDurationWithWait(run.durationMs, run.humanWaitMs)}`
  );

  if (run.failure !== null) {
    const stepSuffix =
      run.failure.stepName === null ? "" : ` (step: ${run.failure.stepName})`;

    lines.push(
      `Failure: ${run.failure.kind}${stepSuffix}: ${run.failure.message}`
    );
  }
};

const appendRunStep = (
  lines: string[],
  step: RunStep,
  useColor: boolean
): void => {
  const heading =
    step.visit > 1
      ? `Step: ${step.stepName} (visit #${step.visit} via jump)`
      : `Step: ${step.stepName}`;

  const stepDuration =
    step.detail.stepType === "prompt"
      ? formatPromptDurationWithBreakdown(
          step.durationMs,
          step.detail.activeExecutionMs,
          step.detail.humanWaitMs
        )
      : formatOptionalDuration(step.durationMs);

  lines.push(
    heading,
    `  Status: ${colorizeStatus(step.status, useColor)} | Type: ${step.stepType} | Duration: ${stepDuration}`
  );

  if (step.detail.stepType === "prompt") {
    appendPromptStepDetail(lines, step.detail, "  ");
  } else {
    appendCommandStepDetail(lines, step.detail, "  ", useColor);
  }
};

export const formatRunShowDocument = (
  run: RunWithSteps,
  options: FormatRunShowOptions
): string => {
  const lines: string[] = [];

  appendRunHeader(lines, run, options.useColor);

  if (run.steps.length === 0) {
    lines.push("", "(no steps recorded)");

    return lines.join("\n");
  }

  for (const step of run.steps) {
    lines.push("");
    appendRunStep(lines, step, options.useColor);
  }

  return lines.join("\n");
};
