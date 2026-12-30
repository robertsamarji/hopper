import {
  formatDurationWithWait,
  formatOptionalDurationMs,
  formatRunResumedFromLine,
  formatRunWorktreeLine,
} from "@hopper/core";
import type {
  DurationFormatOptions,
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunHeader,
  RunStatus,
  RunWithSteps,
} from "@hopper/core";

const LINE_SPLIT_PATTERN = /\r?\n/u;
const WIDE_THRESHOLD = 104;
const MEDIUM_THRESHOLD = 88;
const DROP_STARTED_THRESHOLD = 72;
const DROP_DURATION_THRESHOLD = 64;
const DROP_PIPELINE_THRESHOLD = 48;

const ST_COL_WIDTH = 2;
const DUR_COL_WIDTH = 7;
const STARTED_COL_WIDTH = 11;

// Top border + bottom border + header row
const TABLE_CHROME_LINES = 3;

export const PALETTE = {
  bg: "#121212",
  bgPanel: "#1c1c1c",
  bgSelected: "#262626",
  bgHighlight: "#005f87",
  bgDanger: "#5f0000",
  border: "#585858",
  borderActive: "#5fd7ff",
  borderDanger: "#ff5f5f",
  text: "#e4e4e4",
  textBright: "#ffffff",
  textMuted: "#8a8a8a",
  accent: "#5fd7ff",
  succeeded: "#5fd787",
  failed: "#ff5f5f",
  interrupted: "#ffd75f",
  running: "#5fafff",
  warning: "#ffaf00",
} as const;

export interface RunsTableColumns {
  status: number;
  repo: number;
  issue: number;
  title: number;
  pipeline: number;
  duration: number;
  started: number;
  showPipeline: boolean;
  showDuration: boolean;
  showStarted: boolean;
  totalWidth: number;
}

const STATUS_STYLE: Record<RunStatus, { glyph: string; color: string }> = {
  succeeded: { glyph: "✓", color: PALETTE.succeeded },
  failed: { glyph: "✗", color: PALETTE.failed },
  interrupted: { glyph: "⊘", color: PALETTE.interrupted },
  running: { glyph: "●", color: PALETTE.running },
};

export const statusGlyph = (status: RunStatus): string =>
  STATUS_STYLE[status].glyph;

export const statusColor = (status: RunStatus): string =>
  STATUS_STYLE[status].color;

const pad2 = (value: number): string => String(value).padStart(2, "0");

const COMPACT_DURATION_OPTIONS: DurationFormatOptions = {
  style: "compact",
  nullLabel: "running",
};

export const formatRunDuration = (durationMs: number | null): string =>
  formatOptionalDurationMs(durationMs, COMPACT_DURATION_OPTIONS);

export const formatRunDurationWithWait = (
  durationMs: number | null,
  humanWaitMs: number
): string =>
  formatDurationWithWait(durationMs, humanWaitMs, COMPACT_DURATION_OPTIONS);

export const formatShortLocalTimestamp = (isoTimestamp: string): string => {
  const date = new Date(isoTimestamp);

  if (Number.isNaN(date.getTime())) {
    return isoTimestamp;
  }

  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());

  return `${month}-${day} ${hours}:${minutes}`;
};

export const truncateLine = (value: string, maxLen: number): string => {
  if (maxLen <= 0) {
    return "";
  }

  if (maxLen === 1) {
    return value.slice(0, 1);
  }

  if (value.length <= maxLen) {
    return value;
  }

  return `${value.slice(0, maxLen - 1)}…`;
};

export const padRight = (value: string, width: number): string => {
  const clipped = truncateLine(value, width);

  return clipped + " ".repeat(Math.max(0, width - clipped.length));
};

interface BaseColumnWidths {
  repo: number;
  issue: number;
  pipeline: number;
}

const computeBaseWidths = (contentWidth: number): BaseColumnWidths => {
  if (contentWidth >= WIDE_THRESHOLD) {
    return { repo: 24, issue: 6, pipeline: 14 };
  }

  if (contentWidth >= MEDIUM_THRESHOLD) {
    return { repo: 19, issue: 6, pipeline: 12 };
  }

  if (contentWidth >= DROP_STARTED_THRESHOLD) {
    return { repo: 15, issue: 6, pipeline: 10 };
  }

  if (contentWidth >= DROP_DURATION_THRESHOLD) {
    return { repo: 14, issue: 5, pipeline: 9 };
  }

  if (contentWidth >= DROP_PIPELINE_THRESHOLD) {
    return { repo: 13, issue: 5, pipeline: 9 };
  }

  return { repo: 11, issue: 5, pipeline: 0 };
};

export const computeRunsTableColumns = (
  contentWidth: number,
  terminalWidth: number = contentWidth
): RunsTableColumns => {
  const safeWidth = Math.max(24, contentWidth);
  const safeTerminalWidth = Math.max(24, terminalWidth);
  const showStarted = safeTerminalWidth >= DROP_STARTED_THRESHOLD;
  const showDuration = safeTerminalWidth >= DROP_DURATION_THRESHOLD;
  const showPipeline = safeTerminalWidth >= DROP_PIPELINE_THRESHOLD;

  const base = computeBaseWidths(safeWidth);
  let { repo } = base;
  const { issue } = base;
  const pipeline = showPipeline ? base.pipeline : 0;
  const duration = showDuration ? DUR_COL_WIDTH : 0;
  const started = showStarted ? STARTED_COL_WIDTH : 0;

  const visibleCount =
    4 + (showPipeline ? 1 : 0) + (showDuration ? 1 : 0) + (showStarted ? 1 : 0);

  const gapTotal = visibleCount - 1;

  const fixedWithoutTitle =
    ST_COL_WIDTH + repo + issue + pipeline + duration + started + gapTotal;

  let title = safeWidth - fixedWithoutTitle;

  if (title < 8) {
    const deficit = 8 - title;
    const shrinkRepo = Math.min(deficit, Math.max(0, repo - 8));
    repo -= shrinkRepo;
    title = Math.max(
      6,
      safeWidth -
        (ST_COL_WIDTH + repo + issue + pipeline + duration + started + gapTotal)
    );
  }

  const totalWidth =
    ST_COL_WIDTH +
    repo +
    issue +
    title +
    pipeline +
    duration +
    started +
    gapTotal;

  return {
    status: ST_COL_WIDTH,
    repo,
    issue,
    title,
    pipeline,
    duration,
    started,
    showPipeline,
    showDuration,
    showStarted,
    totalWidth,
  };
};

export const formatRunsTableHeader = (cols: RunsTableColumns): string => {
  const parts = [
    padRight("ST", cols.status),
    padRight("REPO", cols.repo),
    padRight("ISSUE", cols.issue),
    padRight("TITLE", cols.title),
  ];

  if (cols.showPipeline) {
    parts.push(padRight("PIPELINE", cols.pipeline));
  }

  if (cols.showDuration) {
    parts.push(padRight("DUR", cols.duration));
  }

  if (cols.showStarted) {
    parts.push(padRight("STARTED", cols.started));
  }

  return parts.join(" ");
};

export const formatRunsTableRow = (
  run: RunHeader,
  cols: RunsTableColumns
): string => {
  const parts = [
    padRight(statusGlyph(run.status), cols.status),
    padRight(run.repo, cols.repo),
    padRight(`#${run.issue.number}`, cols.issue),
    padRight(run.issue.title, cols.title),
  ];

  if (cols.showPipeline) {
    parts.push(padRight(run.pipelineName, cols.pipeline));
  }

  if (cols.showDuration) {
    parts.push(padRight(formatRunDuration(run.durationMs), cols.duration));
  }

  if (cols.showStarted) {
    parts.push(
      padRight(formatShortLocalTimestamp(run.startedAt), cols.started)
    );
  }

  return parts.join(" ");
};

const wrapSingleLine = (line: string, maxWidth: number): string[] => {
  if (line.length <= maxWidth) {
    return [line];
  }

  const wrapped: string[] = [];
  let remaining = line;

  while (remaining.length > maxWidth) {
    if (remaining[maxWidth] === " ") {
      wrapped.push(remaining.slice(0, maxWidth));
      remaining = remaining.slice(maxWidth + 1);
      continue;
    }

    const slice = remaining.slice(0, maxWidth);
    const lastSpace = slice.lastIndexOf(" ");

    if (lastSpace > 0) {
      wrapped.push(remaining.slice(0, lastSpace));
      remaining = remaining.slice(lastSpace + 1);
    } else {
      wrapped.push(slice);
      remaining = remaining.slice(maxWidth);
    }
  }

  if (remaining.length > 0) {
    wrapped.push(remaining);
  }

  return wrapped;
};

export const wrapTextLines = (text: string, maxWidth: number): string[] => {
  const safeWidth = Math.max(4, maxWidth);
  const rawLines = text.split(LINE_SPLIT_PATTERN);
  const result: string[] = [];

  for (const rawLine of rawLines) {
    const wrapped = wrapSingleLine(rawLine, safeWidth);

    for (const part of wrapped) {
      result.push(part);
    }
  }

  return result;
};

export const formatScopeLabel = (scope: ResolvedRunsScope): string => {
  switch (scope.mode) {
    case "current-repo":
    case "repo": {
      return `repo: ${scope.repo}`;
    }

    case "all": {
      return "all repos (--all)";
    }

    case "all-fallback": {
      return "all repos (not in a GitHub repo — showing all repositories)";
    }

    default: {
      return "all repos";
    }
  }
};

export const formatActiveFiltersSummary = (
  query: ParsedRunsListQuery
): string => {
  const parts: string[] = [];

  if (query.status !== null) {
    parts.push(`status=${query.status}`);
  }

  if (query.issueNumber !== null) {
    parts.push(`issue=#${query.issueNumber}`);
  }

  if (query.pipelineName !== null) {
    parts.push(`pipeline=${query.pipelineName}`);
  }

  if (query.flowId !== null) {
    parts.push(`flow=${query.flowId}`);
  }

  if (query.trigger !== null) {
    parts.push(`trigger=${query.trigger}`);
  }

  if (query.limit !== null) {
    parts.push(`limit=${query.limit}`);
  }

  return parts.join(" · ");
};

export const formatDetailHeaderMetaLine = (run: RunHeader): string => {
  const convLabel =
    run.sharedConversationId === null
      ? run.conversation
      : `${run.conversation} (${run.sharedConversationId})`;

  const parts = [
    `pipeline: ${run.pipelineName}`,
    `conv: ${convLabel}`,
    `duration: ${formatRunDurationWithWait(run.durationMs, run.humanWaitMs)}`,
    `started: ${run.startedAt}`,
  ];

  if (run.flowId !== null) {
    parts.push(`flow: ${run.flowId}`);
  }

  return parts.join(" · ");
};

export const formatDetailHeaderContextLines = (run: RunHeader): string[] => {
  const lines: string[] = [];
  const resumedFromLine = formatRunResumedFromLine(run);

  if (resumedFromLine !== null) {
    lines.push(resumedFromLine);
  }

  const worktreeLine = formatRunWorktreeLine(run);

  if (worktreeLine !== null) {
    lines.push(worktreeLine);
  }

  return lines;
};

export interface ComputeListWindowInput {
  totalRuns: number;
  selectedIndex: number;
  terminalHeight: number;
  scopeBarLines: number;
  drawerLines: number;
  footerLines: number;
}

export interface ListWindow {
  visibleCapacity: number;
  windowStart: number;
}

export const computeListWindow = (
  input: ComputeListWindowInput
): ListWindow => {
  const {
    totalRuns,
    selectedIndex,
    terminalHeight,
    scopeBarLines,
    drawerLines,
    footerLines,
  } = input;

  const occupiedLines =
    scopeBarLines + drawerLines + footerLines + TABLE_CHROME_LINES;

  const visibleCapacity = Math.max(1, terminalHeight - occupiedLines);

  if (totalRuns <= visibleCapacity) {
    return { visibleCapacity, windowStart: 0 };
  }

  const maxStart = Math.max(0, totalRuns - visibleCapacity);
  const centeredStart = selectedIndex - Math.floor(visibleCapacity / 2);
  const windowStart = Math.max(0, Math.min(centeredStart, maxStart));

  return { visibleCapacity, windowStart };
};

export const formatPreviewMetadataLine = (run: RunHeader): string => {
  const parts = [
    run.id,
    `conv=${run.conversation}`,
    `labels=${run.issue.labels.length > 0 ? run.issue.labels.join(", ") : "none"}`,
  ];

  if (run.issue.issueType !== null) {
    parts.push(`type=${run.issue.issueType}`);
  }

  if (run.issue.parentNumber !== null) {
    parts.push(`parent=#${run.issue.parentNumber}`);
  }

  if (run.flowId !== null) {
    parts.push(`flow=${run.flowId}`);
  }

  if (run.humanWaitMs > 0) {
    parts.push(`wait=${formatRunDuration(run.humanWaitMs)}`);
  }

  return parts.join(" · ");
};

export const formatPipelineStepStrip = (run: RunWithSteps): string => {
  if (run.steps.length === 0) {
    return "(no steps recorded)";
  }

  const segments: string[] = [];

  for (const step of run.steps) {
    const visitTag = step.visit > 1 ? ` (#${step.visit})` : "";
    segments.push(`${statusGlyph(step.status)} ${step.stepName}${visitTag}`);
  }

  return segments.join(" → ");
};
