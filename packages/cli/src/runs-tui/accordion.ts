import { formatAgentQuestionRoundsLines, presentRunDetail } from "@hopper/core";
import type {
  PresentedAgentQuestions,
  PresentedAgentQuestionsSeverity,
  PresentedCapturedText,
  PresentedCommandAttempt,
  PresentedCommandStepDetail,
  PresentedCommandStreams,
  PresentedOutcomeHandler,
  PresentedPromptFailure,
  PresentedPromptResponse,
  PresentedPromptStepDetail,
  PresentedPromptSummarization,
  PresentedRunStep,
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

const formatPresentedPromptFailureBody = (
  failure: PresentedPromptFailure
): string => {
  const lines: string[] = [`${failure.kind}: ${failure.message}`];

  if (failure.details.length > 0) {
    lines.push(`details: ${failure.details.join(" | ")}`);
  }

  if (failure.stdout !== null) {
    lines.push("--- stdout ---");

    if (failure.stdout.truncationBanner !== null) {
      lines.push(failure.stdout.truncationBanner);
    }

    lines.push(failure.stdout.captured.text);
  }

  if (failure.stderr !== null) {
    lines.push("--- stderr ---");

    if (failure.stderr.truncationBanner !== null) {
      lines.push(failure.stderr.truncationBanner);
    }

    lines.push(failure.stderr.captured.text);
  }

  return lines.join("\n");
};

const AGENT_QUESTIONS_SEVERITY_COLOR: Record<
  PresentedAgentQuestionsSeverity,
  string
> = {
  error: PALETTE.failed,
  warning: PALETTE.warning,
  normal: PALETTE.accent,
};

const pushPromptFailureRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  depth: number,
  failure: PresentedPromptFailure | null
): void => {
  if (failure === null) {
    return;
  }

  const failOpen = expanded.has(failure.nodeId);

  rows.push({
    id: failure.nodeId,
    parentId,
    depth,
    collapsible: true,
    expanded: failOpen,
    label: `Failure (${failure.kind}): ${failure.message}`,
    color: PALETTE.failed,
    bodyText: failOpen ? formatPresentedPromptFailureBody(failure) : undefined,
    bodyColor: PALETTE.failed,
  });
};

const pushAgentQuestionsRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  depth: number,
  agentQuestions: PresentedAgentQuestions | null
): void => {
  if (agentQuestions === null) {
    return;
  }

  const isOpen = expanded.has(agentQuestions.nodeId);
  const roundWord = agentQuestions.roundCount === 1 ? "round" : "rounds";

  const questionWord =
    agentQuestions.questionCount === 1 ? "question" : "questions";

  rows.push({
    id: agentQuestions.nodeId,
    parentId,
    depth,
    collapsible: true,
    expanded: isOpen,
    label: `Agent Questions (${agentQuestions.roundCount} ${roundWord}, ${agentQuestions.questionCount} ${questionWord})`,
    color: AGENT_QUESTIONS_SEVERITY_COLOR[agentQuestions.severity],
    bodyText: isOpen
      ? formatAgentQuestionRoundsLines(agentQuestions.rounds, {
          formatDuration: formatRunDuration,
        }).join("\n")
      : undefined,
    bodyColor: PALETTE.text,
  });
};

const expandDefaultPromptStep = (
  expanded: Set<string>,
  detail: PresentedPromptStepDetail
): void => {
  const sum = detail.summarization;

  if (detail.agentQuestions?.autoExpand === true) {
    expanded.add(detail.agentQuestions.nodeId);
  }

  if (
    sum !== null &&
    (sum.status === "failed" || sum.status === "interrupted")
  ) {
    expanded.add(sum.nodeId);

    if (detail.response !== null && detail.response.kind === "captured") {
      expanded.add(detail.response.nodeId);
    }
  } else if (detail.failure !== null) {
    expanded.add(detail.failure.nodeId);
  } else if (sum !== null && sum.status === "succeeded") {
    expanded.add(sum.summary.nodeId);

    if (sum.stderr !== null) {
      expanded.add(sum.stderr.nodeId);
    }
  } else if (detail.response !== null && detail.response.kind === "captured") {
    expanded.add(detail.response.nodeId);
  }

  if (detail.stderr !== null) {
    expanded.add(detail.stderr.nodeId);
  }
};

const expandDefaultCommandStreams = (
  expanded: Set<string>,
  streams: PresentedCommandStreams
): void => {
  if (streams.kind !== "captured") {
    return;
  }

  if (streams.stderr !== null) {
    expanded.add(streams.stderr.nodeId);
  } else if (streams.stdout !== null) {
    expanded.add(streams.stdout.nodeId);
  }
};

const expandDefaultOutcomeHandler = (
  expanded: Set<string>,
  handler: PresentedOutcomeHandler
): void => {
  expanded.add(handler.nodeId);

  if (handler.handlerAction === "command") {
    expandDefaultCommandStreams(expanded, handler.streams);

    return;
  }

  if (handler.agentQuestions?.autoExpand === true) {
    expanded.add(handler.agentQuestions.nodeId);
  }

  if (handler.failure !== null) {
    expanded.add(handler.failure.nodeId);
  } else if (handler.response !== null) {
    expanded.add(handler.response.nodeId);
  }

  if (handler.stderr !== null) {
    expanded.add(handler.stderr.nodeId);
  }
};

const expandDefaultCommandStep = (
  expanded: Set<string>,
  detail: PresentedCommandStepDetail
): void => {
  let expandedAnyAttempt = false;

  for (const attempt of detail.attempts) {
    const handlerNeedsAttention =
      attempt.outcomeHandler !== null &&
      attempt.outcomeHandler.status !== "succeeded";

    if (attempt.status !== "succeeded" || handlerNeedsAttention) {
      expandedAnyAttempt = true;
      expanded.add(attempt.nodeId);
      expandDefaultCommandStreams(expanded, attempt.streams);

      if (attempt.outcomeHandler !== null) {
        expandDefaultOutcomeHandler(expanded, attempt.outcomeHandler);
      }
    }
  }

  if (!expandedAnyAttempt && detail.attempts.length > 0) {
    const lastAttempt = detail.attempts.at(-1);

    if (lastAttempt !== undefined) {
      expanded.add(lastAttempt.nodeId);

      if (lastAttempt.outcomeHandler !== null) {
        expandDefaultOutcomeHandler(expanded, lastAttempt.outcomeHandler);
      }
    }
  }
};

export const buildDefaultExpandedNodes = (run: RunWithSteps): Set<string> => {
  const expanded = new Set<string>();
  const presented = presentRunDetail(run);

  for (const step of presented.steps) {
    if (step.status === "succeeded") {
      continue;
    }

    expanded.add(step.nodeId);

    if (step.detail.stepType === "prompt") {
      expandDefaultPromptStep(expanded, step.detail);
    } else {
      expandDefaultCommandStep(expanded, step.detail);
    }
  }

  return expanded;
};

const addAllCommandStreamNodes = (
  all: Set<string>,
  streams: PresentedCommandStreams
): void => {
  if (streams.kind !== "captured") {
    return;
  }

  if (streams.stdout !== null) {
    all.add(streams.stdout.nodeId);
  }

  if (streams.stderr !== null) {
    all.add(streams.stderr.nodeId);
  }
};

const addAllPromptStepNodes = (
  all: Set<string>,
  detail: PresentedPromptStepDetail
): void => {
  if (detail.agentQuestions !== null) {
    all.add(detail.agentQuestions.nodeId);
  }

  if (detail.summarization !== null) {
    if (detail.summarization.status === "succeeded") {
      all.add(detail.summarization.summary.nodeId);

      if (detail.summarization.stderr !== null) {
        all.add(detail.summarization.stderr.nodeId);
      }
    } else if (
      detail.summarization.status === "failed" ||
      detail.summarization.status === "interrupted"
    ) {
      all.add(detail.summarization.nodeId);
    }
  }

  if (detail.response !== null && detail.response.kind === "captured") {
    all.add(detail.response.nodeId);
  }

  if (detail.stderr !== null) {
    all.add(detail.stderr.nodeId);
  }

  if (detail.failure !== null) {
    all.add(detail.failure.nodeId);
  }
};

const addAllCommandStepNodes = (
  all: Set<string>,
  detail: PresentedCommandStepDetail
): void => {
  for (const attempt of detail.attempts) {
    all.add(attempt.nodeId);
    addAllCommandStreamNodes(all, attempt.streams);

    const handler = attempt.outcomeHandler;

    if (handler === null) {
      continue;
    }

    all.add(handler.nodeId);

    if (handler.handlerAction === "command") {
      addAllCommandStreamNodes(all, handler.streams);
    } else {
      if (handler.agentQuestions !== null) {
        all.add(handler.agentQuestions.nodeId);
      }

      if (handler.response !== null) {
        all.add(handler.response.nodeId);
      }

      if (handler.stderr !== null) {
        all.add(handler.stderr.nodeId);
      }

      if (handler.failure !== null) {
        all.add(handler.failure.nodeId);
      }
    }
  }
};

export const buildAllExpandedNodes = (run: RunWithSteps): Set<string> => {
  const all = new Set<string>();
  const presented = presentRunDetail(run);

  for (const step of presented.steps) {
    all.add(step.nodeId);

    if (step.detail.stepType === "prompt") {
      addAllPromptStepNodes(all, step.detail);
    } else {
      addAllCommandStepNodes(all, step.detail);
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

  const presented = presentRunDetail(run);

  for (const step of presented.steps) {
    if (
      step.nodeId === rowId &&
      step.detail.stepType === "command" &&
      step.detail.attempts.length === 1
    ) {
      const [onlyAttempt] = step.detail.attempts;

      if (onlyAttempt !== undefined) {
        next.add(onlyAttempt.nodeId);
      }
    }
  }

  return next;
};

interface CapturedTextRowOptions {
  parentId: string;
  depth: number;
  labelPrefix: string;
  labelSuffix?: string;
  content: PresentedCapturedText;
  color: string;
  bodyColor: string;
}

const pushCapturedTextRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  options: CapturedTextRowOptions
): void => {
  const { content } = options;
  const isOpen = expanded.has(content.nodeId);
  const truncTag = content.captured.truncated ? ", TRUNCATED" : "";
  const suffix = options.labelSuffix ?? "";

  rows.push({
    id: content.nodeId,
    parentId: options.parentId,
    depth: options.depth,
    collapsible: true,
    expanded: isOpen,
    label: `${options.labelPrefix} (${content.lineCount} lines${truncTag}${suffix})`,
    color: options.color,
    bodyText: isOpen ? content.captured.text : undefined,
    bodyColor: options.bodyColor,
    truncationBanner: isOpen
      ? (content.truncationBanner ?? undefined)
      : undefined,
    truncationMode: content.mode,
  });
};

const pushCommandStreamRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  depth: number,
  streams: PresentedCommandStreams
): void => {
  if (streams.kind === "running") {
    rows.push({
      id: streams.nodeId,
      parentId,
      depth,
      collapsible: false,
      expanded: false,
      label: "● Command currently running",
      color: PALETTE.running,
    });

    return;
  }

  if (streams.kind === "empty") {
    rows.push({
      id: streams.nodeId,
      parentId,
      depth,
      collapsible: false,
      expanded: false,
      label: "(no output)",
      color: PALETTE.textMuted,
    });

    return;
  }

  if (streams.stdout !== null) {
    pushCapturedTextRow(rows, expanded, {
      parentId,
      depth,
      labelPrefix: "stdout",
      content: streams.stdout,
      color: streams.stdout.captured.truncated ? PALETTE.warning : PALETTE.text,
      bodyColor: PALETTE.text,
    });
  }

  if (streams.stderr !== null) {
    pushCapturedTextRow(rows, expanded, {
      parentId,
      depth,
      labelPrefix: "stderr",
      content: streams.stderr,
      color: PALETTE.failed,
      bodyColor: PALETTE.failed,
    });
  }
};

const pushSlashCommandsRow = (
  rows: AccordionRow[],
  parentId: string,
  depth: number,
  slashCommands: readonly string[]
): void => {
  if (slashCommands.length === 0) {
    return;
  }

  rows.push({
    id: `${parentId}:slash-commands`,
    parentId,
    depth,
    collapsible: false,
    expanded: false,
    label: `Slash Commands: ${slashCommands.join(", ")}`,
    color: PALETTE.textMuted,
  });
};

const pushOutcomeHandlerRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  handler: PresentedOutcomeHandler
): void => {
  const isOpen = expanded.has(handler.nodeId);

  const nextSuffix =
    handler.nextAction === null ? "" : ` -> ${handler.nextAction}`;

  if (handler.handlerAction === "command") {
    const duration = formatRunDuration(handler.durationMs);

    rows.push({
      id: handler.nodeId,
      parentId,
      depth: 2,
      collapsible: true,
      expanded: isOpen,
      label: `${handler.branch} [command]: $ ${handler.command}${nextSuffix}`,
      meta: `${statusGlyph(handler.status)} ${handler.outcomeBadge} · ${duration}`,
      color: statusColor(handler.status),
    });

    if (!isOpen) {
      return;
    }

    pushCommandStreamRows(rows, expanded, handler.nodeId, 3, handler.streams);

    return;
  }

  const durationWithWait = formatRunDurationWithWait(
    handler.durationMs,
    handler.humanWaitMs
  );

  rows.push({
    id: handler.nodeId,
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
    `source=${handler.promptSourceLabel}`,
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
    id: `${handler.nodeId}:meta`,
    parentId: handler.nodeId,
    depth: 3,
    collapsible: false,
    expanded: false,
    label: `meta: ${metaParts.join(" · ")}`,
    color: PALETTE.textMuted,
  });

  pushSlashCommandsRow(rows, handler.nodeId, 3, handler.slashCommands);

  pushAgentQuestionsRow(
    rows,
    expanded,
    handler.nodeId,
    3,
    handler.agentQuestions
  );

  if (handler.response !== null) {
    pushCapturedTextRow(rows, expanded, {
      parentId: handler.nodeId,
      depth: 3,
      labelPrefix: "Response",
      content: handler.response,
      color: PALETTE.textBright,
      bodyColor: PALETTE.text,
    });
  }

  if (handler.stderr !== null) {
    pushCapturedTextRow(rows, expanded, {
      parentId: handler.nodeId,
      depth: 3,
      labelPrefix: "stderr",
      content: handler.stderr,
      color: PALETTE.failed,
      bodyColor: PALETTE.failed,
    });
  }

  pushPromptFailureRow(rows, expanded, handler.nodeId, 3, handler.failure);
};

const pushPromptMetadataRow = (
  rows: AccordionRow[],
  parentId: string,
  detail: PresentedPromptStepDetail
): void => {
  const metaParts = detail.metadata.map(
    (entry) => `${entry.shortKey}=${entry.value}`
  );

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

  pushSlashCommandsRow(rows, parentId, 1, detail.slashCommands);
};

const pushPromptSummarizationRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  stepStatus: PresentedRunStep["status"],
  summarization: PresentedPromptSummarization | null
): void => {
  if (summarization === null) {
    return;
  }

  if (summarization.status === "succeeded") {
    pushCapturedTextRow(rows, expanded, {
      parentId,
      depth: 1,
      labelPrefix: `Summary (${summarization.model})`,
      content: summarization.summary,
      color: PALETTE.accent,
      bodyColor: PALETTE.text,
    });

    if (summarization.stderr !== null) {
      pushCapturedTextRow(rows, expanded, {
        parentId,
        depth: 1,
        labelPrefix: "Summarization stderr",
        content: summarization.stderr,
        color: stepStatus === "succeeded" ? PALETTE.textMuted : PALETTE.failed,
        bodyColor: PALETTE.failed,
      });
    }

    return;
  }

  if (summarization.status === "running") {
    rows.push({
      id: summarization.nodeId,
      parentId,
      depth: 1,
      collapsible: false,
      expanded: false,
      label: `● Summarization running (${summarization.model})`,
      color: PALETTE.running,
    });

    return;
  }

  const errOpen = expanded.has(summarization.nodeId);

  const heading =
    summarization.status === "interrupted"
      ? `⊘ Summarization interrupted (${summarization.model})`
      : `✗ Summarization failed (${summarization.model})`;

  rows.push({
    id: summarization.nodeId,
    parentId,
    depth: 1,
    collapsible: true,
    expanded: errOpen,
    label: heading,
    color:
      summarization.status === "interrupted"
        ? PALETTE.interrupted
        : PALETTE.failed,
    bodyText: errOpen
      ? formatPresentedPromptFailureBody(summarization.failure)
      : undefined,
    bodyColor: PALETTE.failed,
  });
};

const pushPromptResponseRow = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  response: PresentedPromptResponse | null
): void => {
  if (response === null) {
    return;
  }

  if (response.kind === "captured") {
    pushCapturedTextRow(rows, expanded, {
      parentId,
      depth: 1,
      labelPrefix: "Response",
      labelSuffix: response.mainTurnPreserved
        ? " — main turn preserved"
        : undefined,
      content: response.content,
      color: PALETTE.textBright,
      bodyColor: PALETTE.text,
    });

    return;
  }

  rows.push({
    id: response.nodeId,
    parentId,
    depth: 1,
    collapsible: false,
    expanded: false,
    label: "● Prompt turn currently running (no response persisted yet)",
    color: PALETTE.running,
  });
};

const pushPromptStepChildren = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  step: PresentedRunStep,
  detail: PresentedPromptStepDetail
): void => {
  pushPromptMetadataRow(rows, step.nodeId, detail);
  pushAgentQuestionsRow(rows, expanded, step.nodeId, 1, detail.agentQuestions);
  pushPromptSummarizationRows(
    rows,
    expanded,
    step.nodeId,
    step.status,
    detail.summarization
  );
  pushPromptResponseRow(rows, expanded, step.nodeId, detail.response);

  if (detail.stderr !== null) {
    pushCapturedTextRow(rows, expanded, {
      parentId: step.nodeId,
      depth: 1,
      labelPrefix: "stderr",
      content: detail.stderr,
      color: step.status === "succeeded" ? PALETTE.textMuted : PALETTE.failed,
      bodyColor: PALETTE.failed,
    });
  }

  pushPromptFailureRow(rows, expanded, step.nodeId, 1, detail.failure);
};

const pushCommandAttemptRows = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  attempt: PresentedCommandAttempt
): void => {
  const isOpen = expanded.has(attempt.nodeId);
  const duration = formatRunDuration(attempt.durationMs);

  rows.push({
    id: attempt.nodeId,
    parentId,
    depth: 1,
    collapsible: true,
    expanded: isOpen,
    label: `Attempt ${attempt.attempt}/${attempt.maxAttempts}: $ ${attempt.command}`,
    meta: `${statusGlyph(attempt.status)} ${attempt.outcomeBadge} · ${duration}`,
    color: statusColor(attempt.status),
  });

  if (!isOpen) {
    return;
  }

  pushCommandStreamRows(rows, expanded, attempt.nodeId, 2, attempt.streams);

  if (attempt.outcomeHandler !== null) {
    pushOutcomeHandlerRows(
      rows,
      expanded,
      attempt.nodeId,
      attempt.outcomeHandler
    );
  }
};

const pushCommandStepChildren = (
  rows: AccordionRow[],
  expanded: ReadonlySet<string>,
  parentId: string,
  detail: PresentedCommandStepDetail
): void => {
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
      pushCommandAttemptRows(rows, expanded, parentId, attempt);
    }
  }

  if (detail.transition !== null) {
    rows.push({
      id: detail.transition.nodeId,
      parentId,
      depth: 1,
      collapsible: false,
      expanded: false,
      label: `Transition: ${detail.transition.label}`,
      color: PALETTE.textMuted,
    });
  }
};

export const buildAccordionRows = (
  run: RunWithSteps,
  expanded: ReadonlySet<string>
): AccordionRow[] => {
  const rows: AccordionRow[] = [];
  const presented = presentRunDetail(run);

  for (const step of presented.steps) {
    const isOpen = expanded.has(step.nodeId);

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
      id: step.nodeId,
      parentId: null,
      depth: 0,
      collapsible: true,
      expanded: isOpen,
      label: step.visitLabel,
      meta,
      color: statusColor(step.status),
    });

    if (!isOpen) {
      continue;
    }

    if (step.detail.stepType === "prompt") {
      pushPromptStepChildren(rows, expanded, step, step.detail);
    } else {
      pushCommandStepChildren(rows, expanded, step.nodeId, step.detail);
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
