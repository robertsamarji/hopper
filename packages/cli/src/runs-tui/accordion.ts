import {
  formatAgentQuestionRoundsLines,
  formatDeniedActionsSummary,
} from "@hopper/core";
import type {
  CapturedText,
  RunAgentQuestionRound,
  RunCommandAttempt,
  RunCommandOutcome,
  RunCommandStepDetail,
  RunCommandTransition,
  RunOutcomeHandler,
  RunOutcomeHandlerNextAction,
  RunPromptFailure,
  RunPromptSource,
  RunPromptStepDetail,
  RunStep,
  RunWithSteps,
} from "@hopper/core";

import {
  formatRunDuration,
  formatRunDurationWithWait,
  PALETTE,
  statusColor,
  statusGlyph,
  truncateLine,
  wrapTextLines,
} from "./layout.ts";

export interface AccordionRow {
  id: string;
  parentId: string | null;
  depth: number;
  collapsible: boolean;
  expanded: boolean;
  label: string;
  meta?: string;
  color: string;
  bodyText?: string;
  bodyColor?: string;
  truncationBanner?: string;
  truncationMode?: "head" | "tail";
}

export interface DetailDisplayLine {
  key: string;
  rowIndex: number;
  rowId: string;
  parentRowId: string | null;
  collapsible: boolean;
  expanded: boolean;
  kind: "header" | "banner" | "body";
  isRowHeader: boolean;
  text: string;
  color: string;
}

const hasCapturedContent = (
  captured: CapturedText | null
): captured is CapturedText =>
  captured !== null && (captured.text.length > 0 || captured.truncated);

const formatTruncationBanner = (
  captured: CapturedText,
  mode: "head" | "tail"
): string | undefined => {
  if (!captured.truncated) {
    return undefined;
  }

  if (mode === "head") {
    return `[truncated: showing first 64 KiB; ${captured.omittedChars} chars omitted from end]`;
  }

  return `[truncated: showing last 64 KiB; ${captured.omittedChars} chars omitted from start]`;
};

const stepNodeId = (step: RunStep): string => `step:${step.sequence}`;

const attemptNodeId = (step: RunStep, attemptNumber: number): string =>
  `${stepNodeId(step)}:att:${attemptNumber}`;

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

const formatPromptSource = (source: RunPromptSource): string =>
  source.source === "inline" ? "inline" : `file:${source.path}`;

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

const outcomeToRunStatus = (
  outcome: RunCommandOutcome
): "running" | "succeeded" | "failed" | "interrupted" => {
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

const formatPromptFailureBody = (failure: RunPromptFailure): string => {
  const lines: string[] = [`${failure.kind}: ${failure.message}`];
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
    lines.push(`details: ${metaParts.join(" | ")}`);
  }

  if (hasCapturedContent(failure.stdout)) {
    lines.push("--- stdout ---");
    const banner = formatTruncationBanner(failure.stdout, "tail");

    if (banner !== undefined) {
      lines.push(banner);
    }

    lines.push(failure.stdout.text);
  }

  if (hasCapturedContent(failure.stderr)) {
    lines.push("--- stderr ---");
    const banner = formatTruncationBanner(failure.stderr, "tail");

    if (banner !== undefined) {
      lines.push(banner);
    }

    lines.push(failure.stderr.text);
  }

  return lines.join("\n");
};

const formatAgentQuestionsBody = (
  rounds: readonly RunAgentQuestionRound[]
): string =>
  formatAgentQuestionRoundsLines(rounds, {
    formatDuration: formatRunDuration,
  }).join("\n");

const resolveAgentQuestionsColor = (
  rounds: readonly RunAgentQuestionRound[]
): string => {
  if (rounds.some((round) => round.outcome === "unattended-rejected")) {
    return PALETTE.failed;
  }

  if (
    rounds.some(
      (round) => round.outcome === "interrupted" || round.outcome === "waiting"
    )
  ) {
    return PALETTE.warning;
  }

  return PALETTE.accent;
};

const shouldAutoExpandAgentQuestions = (
  status: RunStep["status"],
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

const pushAgentQuestionsRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  depth: number,
  rounds: readonly RunAgentQuestionRound[]
): void => {
  if (rounds.length === 0) {
    return;
  }

  const questionsId = `${parentId}:questions`;
  const isOpen = expanded.has(questionsId);

  let questionCount = 0;

  for (const round of rounds) {
    questionCount += round.questions.length;
  }

  const roundWord = rounds.length === 1 ? "round" : "rounds";
  const questionWord = questionCount === 1 ? "question" : "questions";

  rows.push({
    id: questionsId,
    parentId,
    depth,
    collapsible: true,
    expanded: isOpen,
    label: `Agent Questions (${rounds.length} ${roundWord}, ${questionCount} ${questionWord})`,
    color: resolveAgentQuestionsColor(rounds),
    bodyText: isOpen ? formatAgentQuestionsBody(rounds) : undefined,
    bodyColor: PALETTE.text,
  });
};

const expandDefaultPromptStep = (
  expanded: Set<string>,
  id: string,
  step: RunStep,
  detail: RunPromptStepDetail
): void => {
  const sum = detail.summarization;

  if (
    shouldAutoExpandAgentQuestions(
      step.status,
      detail.failure,
      detail.agentQuestions
    )
  ) {
    expanded.add(`${id}:questions`);
  }

  if (
    sum !== null &&
    (sum.status === "failed" || sum.status === "interrupted")
  ) {
    expanded.add(`${id}:summarization`);

    if (detail.response !== null) {
      expanded.add(`${id}:response`);
    }
  } else if (detail.failure !== null) {
    expanded.add(`${id}:failure`);
  } else if (sum !== null && sum.status === "succeeded") {
    expanded.add(`${id}:summary`);
  } else if (detail.response !== null) {
    expanded.add(`${id}:response`);
  }

  if (hasCapturedContent(detail.stderr)) {
    expanded.add(`${id}:stderr`);
  }
};

const expandDefaultCommandOutcomeStreams = (
  expanded: Set<string>,
  prefix: string,
  outcome: RunCommandOutcome
): void => {
  if (outcome.status === "running") {
    return;
  }

  if (hasCapturedContent(outcome.stderr)) {
    expanded.add(`${prefix}:stderr`);
  } else if (hasCapturedContent(outcome.stdout)) {
    expanded.add(`${prefix}:stdout`);
  }
};

const expandDefaultOutcomeHandler = (
  expanded: Set<string>,
  attId: string,
  handler: RunOutcomeHandler
): void => {
  const handlerId = `${attId}:handler`;
  expanded.add(handlerId);

  if (handler.handlerAction === "command") {
    expandDefaultCommandOutcomeStreams(expanded, handlerId, handler.outcome);

    return;
  }

  if (
    shouldAutoExpandAgentQuestions(
      handler.status,
      handler.failure,
      handler.agentQuestions
    )
  ) {
    expanded.add(`${handlerId}:questions`);
  }

  if (handler.failure !== null) {
    expanded.add(`${handlerId}:failure`);
  } else if (handler.response !== null) {
    expanded.add(`${handlerId}:response`);
  }

  if (hasCapturedContent(handler.stderr)) {
    expanded.add(`${handlerId}:stderr`);
  }
};

const expandDefaultCommandStep = (
  expanded: Set<string>,
  step: RunStep,
  detail: RunCommandStepDetail
): void => {
  let expandedAnyAttempt = false;

  for (const attempt of detail.attempts) {
    const handlerNeedsAttention =
      attempt.outcomeHandler !== null &&
      (attempt.outcomeHandler.handlerAction === "command"
        ? attempt.outcomeHandler.outcome.status !== "succeeded"
        : attempt.outcomeHandler.status !== "succeeded");

    if (attempt.outcome.status !== "succeeded" || handlerNeedsAttention) {
      expandedAnyAttempt = true;
      const attId = attemptNodeId(step, attempt.attempt);
      expanded.add(attId);
      expandDefaultCommandOutcomeStreams(expanded, attId, attempt.outcome);

      if (attempt.outcomeHandler !== null) {
        expandDefaultOutcomeHandler(expanded, attId, attempt.outcomeHandler);
      }
    }
  }

  if (!expandedAnyAttempt && detail.attempts.length > 0) {
    const lastAttempt = detail.attempts.at(-1);

    if (lastAttempt !== undefined) {
      const attId = attemptNodeId(step, lastAttempt.attempt);
      expanded.add(attId);

      if (lastAttempt.outcomeHandler !== null) {
        expandDefaultOutcomeHandler(
          expanded,
          attId,
          lastAttempt.outcomeHandler
        );
      }
    }
  }
};

export const buildDefaultExpandedNodes = (run: RunWithSteps): Set<string> => {
  const expanded = new Set<string>();

  for (const step of run.steps) {
    if (step.status === "succeeded") {
      continue;
    }

    const id = stepNodeId(step);
    expanded.add(id);

    if (step.detail.stepType === "prompt") {
      expandDefaultPromptStep(expanded, id, step, step.detail);
    } else {
      expandDefaultCommandStep(expanded, step, step.detail);
    }
  }

  return expanded;
};

export const buildAllExpandedNodes = (run: RunWithSteps): Set<string> => {
  const all = new Set<string>();

  for (const step of run.steps) {
    const id = stepNodeId(step);
    all.add(id);

    if (step.detail.stepType === "prompt") {
      all.add(`${id}:questions`);
      all.add(`${id}:summary`);
      all.add(`${id}:summarization`);
      all.add(`${id}:response`);
      all.add(`${id}:stderr`);
      all.add(`${id}:failure`);
    } else {
      for (const attempt of step.detail.attempts) {
        const attId = attemptNodeId(step, attempt.attempt);
        all.add(attId);
        all.add(`${attId}:stdout`);
        all.add(`${attId}:stderr`);

        if (attempt.outcomeHandler !== null) {
          const handlerId = `${attId}:handler`;
          all.add(handlerId);
          all.add(`${handlerId}:questions`);
          all.add(`${handlerId}:stdout`);
          all.add(`${handlerId}:stderr`);
          all.add(`${handlerId}:response`);
          all.add(`${handlerId}:failure`);
        }
      }
    }
  }

  return all;
};

export const expandNodeWithAutoChild = (
  expanded: ReadonlySet<string>,
  rowId: string,
  run: RunWithSteps
): Set<string> => {
  const next = new Set(expanded);
  next.add(rowId);

  for (const step of run.steps) {
    if (
      stepNodeId(step) === rowId &&
      step.detail.stepType === "command" &&
      step.detail.attempts.length === 1
    ) {
      const [onlyAttempt] = step.detail.attempts;

      if (onlyAttempt !== undefined) {
        next.add(attemptNodeId(step, onlyAttempt.attempt));
      }
    }
  }

  return next;
};

interface CapturedTextRowOptions {
  id: string;
  parentId: string;
  depth: number;
  labelPrefix: string;
  labelSuffix?: string;
  captured: CapturedText;
  mode: "head" | "tail";
  color: string;
  bodyColor: string;
}

const pushCapturedTextRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  options: CapturedTextRowOptions
): void => {
  const isOpen = expanded.has(options.id);
  const lineCount = countTextLines(options.captured.text);
  const truncTag = options.captured.truncated ? ", TRUNCATED" : "";
  const suffix = options.labelSuffix ?? "";

  rows.push({
    id: options.id,
    parentId: options.parentId,
    depth: options.depth,
    collapsible: true,
    expanded: isOpen,
    label: `${options.labelPrefix} (${lineCount} lines${truncTag}${suffix})`,
    color: options.color,
    bodyText: isOpen ? options.captured.text : undefined,
    bodyColor: options.bodyColor,
    truncationBanner: isOpen
      ? formatTruncationBanner(options.captured, options.mode)
      : undefined,
    truncationMode: options.mode,
  });
};

const pushCommandStreamRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  depth: number,
  outcome: RunCommandOutcome
): void => {
  if (outcome.status === "running") {
    rows.push({
      id: `${parentId}:running`,
      parentId,
      depth,
      collapsible: false,
      expanded: false,
      label: "● Command currently running",
      color: PALETTE.running,
    });

    return;
  }

  const hasStdout = hasCapturedContent(outcome.stdout);
  const hasStderr = hasCapturedContent(outcome.stderr);

  if (!hasStdout && !hasStderr) {
    rows.push({
      id: `${parentId}:no-output`,
      parentId,
      depth,
      collapsible: false,
      expanded: false,
      label: "(no output)",
      color: PALETTE.textMuted,
    });

    return;
  }

  if (hasStdout) {
    pushCapturedTextRow(rows, expanded, {
      id: `${parentId}:stdout`,
      parentId,
      depth,
      labelPrefix: "stdout",
      captured: outcome.stdout,
      mode: "tail",
      color: outcome.stdout.truncated ? PALETTE.warning : PALETTE.text,
      bodyColor: PALETTE.text,
    });
  }

  if (hasStderr) {
    pushCapturedTextRow(rows, expanded, {
      id: `${parentId}:stderr`,
      parentId,
      depth,
      labelPrefix: "stderr",
      captured: outcome.stderr,
      mode: "tail",
      color: PALETTE.failed,
      bodyColor: PALETTE.failed,
    });
  }
};

const pushOutcomeHandlerRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  handler: RunOutcomeHandler
): void => {
  const handlerId = `${parentId}:handler`;
  const isOpen = expanded.has(handlerId);

  const nextSuffix =
    handler.nextAction === null
      ? ""
      : ` -> ${formatNextAction(handler.nextAction)}`;

  if (handler.handlerAction === "command") {
    const status = outcomeToRunStatus(handler.outcome);
    const badge = formatCommandOutcomeBadge(handler.outcome);
    const duration = formatRunDuration(handler.durationMs);

    rows.push({
      id: handlerId,
      parentId,
      depth: 2,
      collapsible: true,
      expanded: isOpen,
      label: `${handler.branch} [command]: $ ${handler.command}${nextSuffix}`,
      meta: `${statusGlyph(status)} ${badge} · ${duration}`,
      color: statusColor(status),
    });

    if (!isOpen) {
      return;
    }

    pushCommandStreamRows(rows, expanded, handlerId, 3, handler.outcome);

    return;
  }

  const durationWithWait = formatRunDurationWithWait(
    handler.durationMs,
    handler.humanWaitMs
  );

  rows.push({
    id: handlerId,
    parentId,
    depth: 2,
    collapsible: true,
    expanded: isOpen,
    label: `${handler.branch} [prompt]: ${handler.model}${nextSuffix}`,
    meta: `${statusGlyph(handler.status)} ${durationWithWait}`,
    color: statusColor(handler.status),
  });

  if (!isOpen) {
    return;
  }

  const metaParts = [
    `perms=${handler.permissions}`,
    `source=${formatPromptSource(handler.promptSource)}`,
  ];

  if (handler.conversationId !== null) {
    metaParts.push(`conv=${handler.conversationId}`);
  }

  if (handler.humanWaitMs > 0) {
    metaParts.push(
      `active=${formatRunDuration(handler.activeExecutionMs)}`,
      `wait=${formatRunDuration(handler.humanWaitMs)}`
    );
  }

  rows.push({
    id: `${handlerId}:meta`,
    parentId: handlerId,
    depth: 3,
    collapsible: false,
    expanded: false,
    label: `meta: ${metaParts.join(" · ")}`,
    color: PALETTE.textMuted,
  });

  pushAgentQuestionsRow(rows, expanded, handlerId, 3, handler.agentQuestions);

  if (handler.response !== null) {
    pushCapturedTextRow(rows, expanded, {
      id: `${handlerId}:response`,
      parentId: handlerId,
      depth: 3,
      labelPrefix: "Response",
      captured: handler.response,
      mode: "head",
      color: PALETTE.textBright,
      bodyColor: PALETTE.text,
    });
  }

  if (hasCapturedContent(handler.stderr)) {
    pushCapturedTextRow(rows, expanded, {
      id: `${handlerId}:stderr`,
      parentId: handlerId,
      depth: 3,
      labelPrefix: "stderr",
      captured: handler.stderr,
      mode: "tail",
      color: PALETTE.failed,
      bodyColor: PALETTE.failed,
    });
  }

  if (handler.failure !== null) {
    const failId = `${handlerId}:failure`;
    const failOpen = expanded.has(failId);

    rows.push({
      id: failId,
      parentId: handlerId,
      depth: 3,
      collapsible: true,
      expanded: failOpen,
      label: `Failure (${handler.failure.kind}): ${handler.failure.message}`,
      color: PALETTE.failed,
      bodyText: failOpen ? formatPromptFailureBody(handler.failure) : undefined,
      bodyColor: PALETTE.failed,
    });
  }
};

const pushPromptMetadataRow = (
  rows: AccordionRow[],
  parentId: string,
  detail: RunPromptStepDetail
): void => {
  const metaParts = [
    `model=${detail.model}`,
    `perms=${detail.permissions}`,
    `source=${formatPromptSource(detail.promptSource)}`,
  ];

  if (detail.conversationId !== null) {
    metaParts.push(`conv=${detail.conversationId}`);
  }

  if (detail.includedPreamble !== null) {
    metaParts.push(`preamble=${detail.includedPreamble ? "yes" : "no"}`);
  }

  if (detail.humanWaitMs > 0) {
    metaParts.push(
      `active=${formatRunDuration(detail.activeExecutionMs)}`,
      `wait=${formatRunDuration(detail.humanWaitMs)}`
    );
  }

  rows.push({
    id: `${parentId}:meta`,
    parentId,
    depth: 1,
    collapsible: false,
    expanded: false,
    label: `meta: ${metaParts.join(" · ")}`,
    color: PALETTE.textMuted,
  });
};

const pushPromptSummarizationRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  detail: RunPromptStepDetail
): void => {
  const sum = detail.summarization;

  if (sum === null) {
    return;
  }

  if (sum.status === "succeeded") {
    pushCapturedTextRow(rows, expanded, {
      id: `${parentId}:summary`,
      parentId,
      depth: 1,
      labelPrefix: `Summary (${sum.model})`,
      captured: sum.summary,
      mode: "head",
      color: PALETTE.accent,
      bodyColor: PALETTE.text,
    });

    return;
  }

  if (sum.status === "running") {
    rows.push({
      id: `${parentId}:summarization`,
      parentId,
      depth: 1,
      collapsible: false,
      expanded: false,
      label: `● Summarization running (${sum.model})`,
      color: PALETTE.running,
    });

    return;
  }

  const errId = `${parentId}:summarization`;
  const errOpen = expanded.has(errId);

  const heading =
    sum.status === "interrupted"
      ? `⊘ Summarization interrupted (${sum.model})`
      : `✗ Summarization failed (${sum.model})`;

  rows.push({
    id: errId,
    parentId,
    depth: 1,
    collapsible: true,
    expanded: errOpen,
    label: heading,
    color: sum.status === "interrupted" ? PALETTE.interrupted : PALETTE.failed,
    bodyText: errOpen ? formatPromptFailureBody(sum.failure) : undefined,
    bodyColor: PALETTE.failed,
  });
};

const pushPromptResponseRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  step: RunStep,
  detail: RunPromptStepDetail
): void => {
  const sum = detail.summarization;

  const mainTurnPreserved =
    sum !== null && (sum.status === "failed" || sum.status === "interrupted");

  if (detail.response !== null) {
    pushCapturedTextRow(rows, expanded, {
      id: `${parentId}:response`,
      parentId,
      depth: 1,
      labelPrefix: "Response",
      labelSuffix: mainTurnPreserved ? " — main turn preserved" : undefined,
      captured: detail.response,
      mode: "head",
      color: PALETTE.textBright,
      bodyColor: PALETTE.text,
    });

    return;
  }

  if (step.status === "running") {
    rows.push({
      id: `${parentId}:in-progress`,
      parentId,
      depth: 1,
      collapsible: false,
      expanded: false,
      label: "● Prompt turn currently running (no response persisted yet)",
      color: PALETTE.running,
    });
  }
};

const pushPromptStepChildren = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  step: RunStep,
  detail: RunPromptStepDetail
): void => {
  const parentId = stepNodeId(step);

  pushPromptMetadataRow(rows, parentId, detail);
  pushAgentQuestionsRow(rows, expanded, parentId, 1, detail.agentQuestions);
  pushPromptSummarizationRow(rows, expanded, parentId, detail);
  pushPromptResponseRow(rows, expanded, parentId, step, detail);

  if (hasCapturedContent(detail.stderr)) {
    pushCapturedTextRow(rows, expanded, {
      id: `${parentId}:stderr`,
      parentId,
      depth: 1,
      labelPrefix: "stderr",
      captured: detail.stderr,
      mode: "tail",
      color: step.status === "succeeded" ? PALETTE.textMuted : PALETTE.failed,
      bodyColor: PALETTE.failed,
    });
  }

  if (detail.failure !== null) {
    const failId = `${parentId}:failure`;
    const failOpen = expanded.has(failId);

    rows.push({
      id: failId,
      parentId,
      depth: 1,
      collapsible: true,
      expanded: failOpen,
      label: `Failure (${detail.failure.kind}): ${detail.failure.message}`,
      color: PALETTE.failed,
      bodyText: failOpen ? formatPromptFailureBody(detail.failure) : undefined,
      bodyColor: PALETTE.failed,
    });
  }
};

const pushCommandAttemptRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  step: RunStep,
  attempt: RunCommandAttempt
): void => {
  const parentId = stepNodeId(step);
  const attId = attemptNodeId(step, attempt.attempt);
  const isOpen = expanded.has(attId);
  const status = outcomeToRunStatus(attempt.outcome);
  const badge = formatCommandOutcomeBadge(attempt.outcome);
  const duration = formatRunDuration(attempt.durationMs);

  rows.push({
    id: attId,
    parentId,
    depth: 1,
    collapsible: true,
    expanded: isOpen,
    label: `Attempt ${attempt.attempt}/${attempt.maxAttempts}: $ ${attempt.command}`,
    meta: `${statusGlyph(status)} ${badge} · ${duration}`,
    color: statusColor(status),
  });

  if (!isOpen) {
    return;
  }

  pushCommandStreamRows(rows, expanded, attId, 2, attempt.outcome);

  if (attempt.outcomeHandler !== null) {
    pushOutcomeHandlerRows(rows, expanded, attId, attempt.outcomeHandler);
  }
};

const pushCommandStepChildren = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  step: RunStep,
  detail: RunCommandStepDetail
): void => {
  const parentId = stepNodeId(step);

  if (detail.attempts.length === 0) {
    rows.push({
      id: `${parentId}:no-attempts`,
      parentId,
      depth: 1,
      collapsible: false,
      expanded: false,
      label: "(no attempts recorded)",
      color: PALETTE.textMuted,
    });
  } else {
    for (const attempt of detail.attempts) {
      pushCommandAttemptRows(rows, expanded, step, attempt);
    }
  }

  if (detail.transition !== null) {
    rows.push({
      id: `${parentId}:transition`,
      parentId,
      depth: 1,
      collapsible: false,
      expanded: false,
      label: `Transition: ${formatCommandTransition(detail.transition)}`,
      color: PALETTE.textMuted,
    });
  }
};

export const buildAccordionRows = (
  run: RunWithSteps,
  expanded: ReadonlySet<string>
): AccordionRow[] => {
  const rows: AccordionRow[] = [];

  for (const step of run.steps) {
    const id = stepNodeId(step);
    const isOpen = expanded.has(id);

    const visitSuffix =
      step.visit > 1 ? ` (visit #${step.visit} via jump)` : "";

    let meta: string;

    if (step.detail.stepType === "prompt") {
      const durationWithWait = formatRunDurationWithWait(
        step.durationMs,
        step.detail.humanWaitMs
      );

      meta = `${statusGlyph(step.status)} prompt · ${step.detail.model} · ${durationWithWait}`;
    } else {
      const duration = formatRunDuration(step.durationMs);
      meta = `${statusGlyph(step.status)} command · ${step.detail.attempts.length} attempt${step.detail.attempts.length === 1 ? "" : "s"} · ${duration}`;
    }

    rows.push({
      id,
      parentId: null,
      depth: 0,
      collapsible: true,
      expanded: isOpen,
      label: `Step: ${step.stepName}${visitSuffix}`,
      meta,
      color: statusColor(step.status),
    });

    if (!isOpen) {
      continue;
    }

    if (step.detail.stepType === "prompt") {
      pushPromptStepChildren(rows, expanded, step, step.detail);
    } else {
      pushCommandStepChildren(rows, expanded, step, step.detail);
    }
  }

  return rows;
};

export const buildDetailDisplayLines = (
  rows: readonly AccordionRow[],
  contentWidth: number
): DetailDisplayLine[] => {
  const safeWidth = Math.max(20, contentWidth);
  const lines: DetailDisplayLine[] = [];

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];

    if (row === undefined) {
      continue;
    }

    const indent = "  ".repeat(row.depth);
    let chevron = "· ";

    if (row.collapsible) {
      chevron = row.expanded ? "▾ " : "▸ ";
    }

    const metaSuffix = row.meta === undefined ? "" : `  [${row.meta}]`;

    const headerText = truncateLine(
      `${indent}${chevron}${row.label}${metaSuffix}`,
      safeWidth
    );

    lines.push({
      key: `${row.id}:header`,
      rowIndex,
      rowId: row.id,
      parentRowId: row.parentId,
      collapsible: row.collapsible,
      expanded: row.expanded,
      kind: "header",
      isRowHeader: true,
      text: headerText,
      color: row.color,
    });

    const gutterPrefix = `${indent}  │ `;
    const bannerPrefix = `${indent}  `;
    const bodyWidth = Math.max(8, safeWidth - gutterPrefix.length);

    if (row.truncationBanner !== undefined && row.truncationMode === "tail") {
      lines.push({
        key: `${row.id}:banner-top`,
        rowIndex,
        rowId: row.id,
        parentRowId: row.parentId,
        collapsible: row.collapsible,
        expanded: row.expanded,
        kind: "banner",
        isRowHeader: false,
        text: truncateLine(`${bannerPrefix}${row.truncationBanner}`, safeWidth),
        color: PALETTE.warning,
      });
    }

    if (row.bodyText !== undefined) {
      const wrappedLines = wrapTextLines(row.bodyText, bodyWidth);

      for (let lineIdx = 0; lineIdx < wrappedLines.length; lineIdx += 1) {
        const bodyLine = wrappedLines[lineIdx] ?? "";

        lines.push({
          key: `${row.id}:body:${lineIdx}`,
          rowIndex,
          rowId: row.id,
          parentRowId: row.parentId,
          collapsible: row.collapsible,
          expanded: row.expanded,
          kind: "body",
          isRowHeader: false,
          text: `${gutterPrefix}${bodyLine}`,
          color: row.bodyColor ?? PALETTE.text,
        });
      }
    }

    if (row.truncationBanner !== undefined && row.truncationMode === "head") {
      lines.push({
        key: `${row.id}:banner-bottom`,
        rowIndex,
        rowId: row.id,
        parentRowId: row.parentId,
        collapsible: row.collapsible,
        expanded: row.expanded,
        kind: "banner",
        isRowHeader: false,
        text: truncateLine(`${bannerPrefix}${row.truncationBanner}`, safeWidth),
        color: PALETTE.warning,
      });
    }
  }

  return lines;
};

export const moveDetailLineCursor = (
  current: number,
  delta: number,
  totalLines: number
): number => {
  if (totalLines <= 0) {
    return 0;
  }

  return Math.max(0, Math.min(totalLines - 1, current + delta));
};

export const hopDetailNodeCursor = (
  lines: readonly DetailDisplayLine[],
  currentLineIndex: number,
  direction: 1 | -1
): number => {
  if (lines.length === 0) {
    return 0;
  }

  if (direction === 1) {
    for (let i = currentLineIndex + 1; i < lines.length; i += 1) {
      if (lines[i]?.isRowHeader === true) {
        return i;
      }
    }

    return currentLineIndex;
  }

  for (let i = currentLineIndex - 1; i >= 0; i -= 1) {
    if (lines[i]?.isRowHeader === true) {
      return i;
    }
  }

  return currentLineIndex;
};

export interface CollapseOrJumpResult {
  expanded: Set<string>;
  nextLineIndex: number;
}

export const collapseOrJumpToParent = (
  lines: readonly DetailDisplayLine[],
  currentLineIndex: number,
  expanded: ReadonlySet<string>
): CollapseOrJumpResult => {
  const current = lines[currentLineIndex];

  if (current === undefined) {
    return { expanded: new Set(expanded), nextLineIndex: 0 };
  }

  if (current.collapsible && current.expanded) {
    const next = new Set(expanded);
    next.delete(current.rowId);

    const headerIdx = lines.findIndex(
      (line) => line.isRowHeader && line.rowId === current.rowId
    );

    return {
      expanded: next,
      nextLineIndex: headerIdx === -1 ? currentLineIndex : headerIdx,
    };
  }

  if (current.parentRowId !== null) {
    const parentIdx = lines.findIndex(
      (line) => line.isRowHeader && line.rowId === current.parentRowId
    );

    if (parentIdx !== -1) {
      return {
        expanded: new Set(expanded),
        nextLineIndex: parentIdx,
      };
    }
  }

  return { expanded: new Set(expanded), nextLineIndex: currentLineIndex };
};

export const computeDetailScrollTop = (
  cursorLine: number,
  currentScrollTop: number,
  viewportHeight: number,
  totalLines: number
): number => {
  const safeViewport = Math.max(1, viewportHeight);
  const maxScroll = Math.max(0, totalLines - safeViewport);

  if (cursorLine < currentScrollTop) {
    return Math.max(0, Math.min(maxScroll, cursorLine));
  }

  if (cursorLine >= currentScrollTop + safeViewport) {
    return Math.max(0, Math.min(maxScroll, cursorLine - safeViewport + 1));
  }

  return Math.max(0, Math.min(maxScroll, currentScrollTop));
};
