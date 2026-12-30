import { formatFlowFilterBreakdownLabel } from "./flow-filter.ts";
import type {
  FlowExclusionBreakdownEntry,
  FlowQueueDiff,
  FlowQueueSnapshot,
  OpenRepositoryIssue,
} from "./flow-filter.ts";
import type { FetchGitHubIssueContextErrorReason } from "./github-issue-preamble.ts";
import { formatDurationMs } from "./run-presentation.ts";
import type { RunConversationMode } from "./run-store.ts";
import type { TerminationSignal } from "./runtime.ts";

const CONFIRMATION_PREVIEW_MAX_ISSUES = 10;

export interface FlowEmptyQueueInput {
  repo: string;
  queue: FlowQueueSnapshot;
}

export interface FlowMetadataHeader {
  repo: string;
  pipelineName: string;
  conversation: RunConversationMode;
  limit: number | null;
  continueOnError: boolean;
}

export interface FlowResumeQueueItemPreview {
  issueNumber: number;
  issueTitle: string;
  priorRunId: string;
  startStepName: string;
}

export interface FlowResumeDisplayContext {
  flowId: string;
  resumedRuns: readonly FlowResumeQueueItemPreview[];
}

export interface FlowDryRunReportInput extends FlowMetadataHeader {
  queue: FlowQueueSnapshot;
  resume?: FlowResumeDisplayContext;
}

export interface FlowConfirmationPreviewInput extends FlowMetadataHeader {
  eligible: readonly OpenRepositoryIssue[];
  resume?: FlowResumeDisplayContext;
}

export interface FlowStartHeaderInput extends FlowMetadataHeader {
  flowId: string;
  eligibleCount: number;
  resumedRunCount?: number;
}

export type FlowFinalStatus = "succeeded" | "failed" | "interrupted";

export type FlowStopReason =
  | { kind: "limit-reached"; limit: number }
  | { kind: "fail-fast-run-failed" }
  | { kind: "fail-fast-fetch-error" }
  | {
      kind: "systemic-fetch-error";
      reason: FetchGitHubIssueContextErrorReason;
    }
  | { kind: "refresh-failed" }
  | { kind: "interrupted"; signal: TerminationSignal | null };

export type FlowSummaryEntry =
  | {
      kind: "run-succeeded";
      issueNumber: number;
      issueTitle: string;
      durationMs: number;
      runId: string | null;
    }
  | {
      kind: "run-failed";
      issueNumber: number;
      issueTitle: string;
      durationMs: number;
      runId: string | null;
    }
  | {
      kind: "run-interrupted";
      issueNumber: number;
      issueTitle: string;
      durationMs: number;
      runId: string | null;
    }
  | {
      kind: "fetch-failed";
      issueNumber: number;
      issueTitle: string;
    }
  | {
      kind: "skipped";
      issueNumber: number;
      issueTitle: string;
      reasons: readonly string[];
    };

export interface FlowFinalSummaryInput {
  flowId: string;
  status: FlowFinalStatus;
  stopReason: FlowStopReason | null;
  executedCount: number;
  succeededCount: number;
  failedCount: number;
  interruptedCount: number;
  skippedCount: number;
  fetchFailedCount: number;
  remainingCount: number;
  totalDurationMs: number;
  persistedRunCount: number;
  isRunStoreDegraded: boolean;
  entries: readonly FlowSummaryEntry[];
}

const pluralize = (count: number, singular: string, plural: string): string =>
  count === 1 ? singular : plural;

const formatExclusionBreakdownSummary = (
  excludedCount: number,
  breakdown: readonly FlowExclusionBreakdownEntry[],
  multiReasonExcludedCount: number
): string => {
  const parts = breakdown.map(
    (entry) =>
      `${entry.count} ${formatFlowFilterBreakdownLabel(entry.kind, entry.count)}`
  );

  const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";

  if (multiReasonExcludedCount <= 0) {
    return `Excluded: ${excludedCount}${detail}`;
  }

  const issueNoun = pluralize(multiReasonExcludedCount, "issue", "issues");

  return `Excluded: ${excludedCount}${detail}; ${multiReasonExcludedCount} ${issueNoun} matched multiple reasons`;
};

const formatIssueListLine = (issue: OpenRepositoryIssue): string =>
  `  #${issue.number}  ${issue.title}`;

const formatResumedRunListLine = (item: FlowResumeQueueItemPreview): string =>
  `  #${item.issueNumber}  ${item.issueTitle}  (run ${item.priorRunId}, step: ${item.startStepName})`;

const formatFlowMetadataLines = (header: FlowMetadataHeader): string[] => {
  const lines: string[] = [
    `Repository: ${header.repo}`,
    `Pipeline: ${header.pipelineName} (${header.conversation})`,
  ];

  if (header.limit !== null) {
    lines.push(`Limit: ${header.limit}`);
  }

  if (header.continueOnError) {
    lines.push("Mode: continue-on-error");
  }

  return lines;
};

export const formatFlowEmptyQueueMessage = (
  input: FlowEmptyQueueInput
): string[] => {
  const { repo, queue } = input;

  if (queue.openIssueCount === 0) {
    return [`No open issues found in ${repo}.`];
  }

  const openNoun = pluralize(queue.openIssueCount, "issue", "issues");

  const lines = [
    `No eligible issues found in ${repo} (0 of ${queue.openIssueCount} open ${openNoun} matched the Flow Filter).`,
  ];

  if (queue.excludedCount > 0 && queue.exclusionBreakdown.length > 0) {
    lines.push(
      formatExclusionBreakdownSummary(
        queue.excludedCount,
        queue.exclusionBreakdown,
        queue.multiReasonExcludedCount
      )
    );
  }

  return lines;
};

const sliceResumedAndEligibleForLimit = (
  resumedRuns: readonly FlowResumeQueueItemPreview[],
  eligible: readonly OpenRepositoryIssue[],
  limit: number | null
) => {
  const totalQueued = resumedRuns.length + eligible.length;
  const resumed = limit === null ? resumedRuns : resumedRuns.slice(0, limit);

  const remainingLimit =
    limit === null ? null : Math.max(0, limit - resumed.length);

  const remainingEligible =
    remainingLimit === null ? eligible : eligible.slice(0, remainingLimit);

  return { totalQueued, resumed, remainingEligible };
};

export const formatFlowDryRunReport = (
  input: FlowDryRunReportInput
): string[] => {
  const { limit, queue, resume } = input;

  if (resume !== undefined) {
    const lines: string[] = [
      "Dry run",
      `Flow: ${resume.flowId}`,
      ...formatFlowMetadataLines(input),
    ];

    const {
      totalQueued,
      resumed: displayedResumed,
      remainingEligible: displayedEligible,
    } = sliceResumedAndEligibleForLimit(
      resume.resumedRuns,
      queue.eligible,
      limit
    );

    const runNoun = pluralize(resume.resumedRuns.length, "Run", "Runs");
    lines.push(`Runs to resume: ${resume.resumedRuns.length} ${runNoun}`);

    for (const item of displayedResumed) {
      lines.push(formatResumedRunListLine(item));
    }

    const openNoun = pluralize(queue.openIssueCount, "issue", "issues");
    lines.push(
      `Remaining eligible: ${queue.eligible.length} of ${queue.openIssueCount} open ${openNoun}`
    );

    if (queue.excludedCount > 0) {
      lines.push(
        formatExclusionBreakdownSummary(
          queue.excludedCount,
          queue.exclusionBreakdown,
          queue.multiReasonExcludedCount
        )
      );
    }

    if (displayedEligible.length > 0) {
      lines.push("");

      for (const issue of displayedEligible) {
        lines.push(formatIssueListLine(issue));
      }
    }

    if (limit !== null && totalQueued > limit) {
      const beyondLimit = totalQueued - limit;
      lines.push(
        `... and ${beyondLimit} more issue(s) beyond --limit ${limit}`
      );
    }

    return lines;
  }

  const lines: string[] = ["Dry run", ...formatFlowMetadataLines(input)];

  const openNoun = pluralize(queue.openIssueCount, "issue", "issues");
  lines.push(
    `Eligible: ${queue.eligible.length} of ${queue.openIssueCount} open ${openNoun}`
  );

  if (queue.excludedCount > 0) {
    lines.push(
      formatExclusionBreakdownSummary(
        queue.excludedCount,
        queue.exclusionBreakdown,
        queue.multiReasonExcludedCount
      )
    );
  }

  const displayed =
    limit !== null && queue.eligible.length > limit
      ? queue.eligible.slice(0, limit)
      : queue.eligible;

  lines.push("");

  for (const issue of displayed) {
    lines.push(formatIssueListLine(issue));
  }

  if (limit !== null && queue.eligible.length > limit) {
    const beyondLimit = queue.eligible.length - limit;
    lines.push(
      `... and ${beyondLimit} more eligible issue(s) beyond --limit ${limit}`
    );
  }

  return lines;
};

export const formatFlowConfirmationPreview = (
  input: FlowConfirmationPreviewInput
): string[] => {
  const { limit, eligible, resume } = input;

  if (resume !== undefined) {
    const lines: string[] = [
      `Flow: ${resume.flowId}`,
      ...formatFlowMetadataLines(input),
    ];

    const {
      totalQueued,
      resumed: plannedResumed,
      remainingEligible: plannedEligible,
    } = sliceResumedAndEligibleForLimit(resume.resumedRuns, eligible, limit);

    const plannedTotal = plannedResumed.length + plannedEligible.length;

    const runNoun = pluralize(resume.resumedRuns.length, "Run", "Runs");
    lines.push(`Runs to resume: ${resume.resumedRuns.length} ${runNoun}`);

    let previewBudget = CONFIRMATION_PREVIEW_MAX_ISSUES;
    const previewResumed = plannedResumed.slice(0, previewBudget);
    previewBudget -= previewResumed.length;

    for (const item of previewResumed) {
      lines.push(formatResumedRunListLine(item));
    }

    lines.push(`Remaining eligible: ${eligible.length} eligible`);

    const previewEligible = plannedEligible.slice(0, previewBudget);

    for (const issue of previewEligible) {
      lines.push(formatIssueListLine(issue));
    }

    if (limit !== null && totalQueued > limit) {
      lines.push(
        `Planned: ${plannedTotal} of ${totalQueued} total (--limit ${limit})`
      );
    }

    if (plannedTotal > CONFIRMATION_PREVIEW_MAX_ISSUES) {
      const overflow = plannedTotal - CONFIRMATION_PREVIEW_MAX_ISSUES;
      lines.push(`... and ${overflow} more`);
    }

    return lines;
  }

  const lines: string[] = formatFlowMetadataLines(input);

  const planned =
    limit !== null && eligible.length > limit
      ? eligible.slice(0, limit)
      : eligible;

  if (limit !== null && eligible.length > limit) {
    lines.push(
      `Issues: ${planned.length} of ${eligible.length} eligible (--limit ${limit})`
    );
  } else {
    lines.push(`Issues: ${eligible.length} eligible`);
  }

  const previewIssues = planned.slice(0, CONFIRMATION_PREVIEW_MAX_ISSUES);

  for (const issue of previewIssues) {
    lines.push(formatIssueListLine(issue));
  }

  if (planned.length > CONFIRMATION_PREVIEW_MAX_ISSUES) {
    const overflow = planned.length - CONFIRMATION_PREVIEW_MAX_ISSUES;
    lines.push(`... and ${overflow} more`);
  }

  return lines;
};

export const formatFlowStartHeader = (
  input: FlowStartHeaderInput
): string[] => {
  const { flowId, limit, eligibleCount, resumedRunCount } = input;

  const lines: string[] = [
    `Flow: ${flowId}`,
    ...formatFlowMetadataLines(input),
  ];

  if (resumedRunCount !== undefined) {
    const totalQueued = resumedRunCount + eligibleCount;
    const runNoun = pluralize(resumedRunCount, "Run", "Runs");
    const issueNoun = pluralize(eligibleCount, "issue", "issues");

    const limitSuffix =
      limit !== null && totalQueued > limit ? ` (--limit ${limit})` : "";

    lines.push(
      `Queued: ${resumedRunCount} resumed ${runNoun}, ${eligibleCount} remaining eligible ${issueNoun}${limitSuffix}`,
      ""
    );

    return lines;
  }

  const issueNoun = pluralize(eligibleCount, "issue", "issues");

  if (limit !== null && eligibleCount > limit) {
    lines.push(
      `Queued: ${limit} of ${eligibleCount} eligible ${issueNoun} (--limit ${limit})`
    );
  } else {
    lines.push(`Queued: ${eligibleCount} eligible ${issueNoun}`);
  }

  lines.push("");

  return lines;
};

const formatIssueNumbersList = (
  issues: readonly OpenRepositoryIssue[]
): string => issues.map((issue) => `#${issue.number}`).join(", ");

export const formatFlowRefreshDiffNotice = (
  diff: FlowQueueDiff,
  remainingCount: number
): string | null => {
  if (!diff.changed) {
    return null;
  }

  const parts: string[] = [];

  if (diff.added.length > 0) {
    parts.push(
      `+${diff.added.length} added (${formatIssueNumbersList(diff.added)})`
    );
  }

  if (diff.removed.length > 0) {
    parts.push(
      `-${diff.removed.length} removed (${formatIssueNumbersList(diff.removed)})`
    );
  }

  return `Queue refreshed: ${parts.join(", ")} — ${remainingCount} remaining`;
};

export const formatFlowDriftSkipLine = (
  issueNumber: number,
  issueTitle: string,
  reasons: readonly string[]
): string => {
  const detail = reasons.length > 0 ? reasons.join("; ") : "no longer eligible";

  return `– Skipped Issue #${issueNumber}: ${issueTitle} (${detail})`;
};

export const formatFlowFetchFailureLine = (
  issueNumber: number,
  issueTitle: string
): string => `✗ Issue #${issueNumber}: ${issueTitle} (fetch failed)`;

const formatStopReasonDetail = (stopReason: FlowStopReason | null): string => {
  if (stopReason === null) {
    return "";
  }

  switch (stopReason.kind) {
    case "limit-reached": {
      return ` (reached --limit ${stopReason.limit})`;
    }

    case "fail-fast-run-failed":
    case "fail-fast-fetch-error": {
      return " (stopped on first failure)";
    }

    case "systemic-fetch-error": {
      return ` (aborted on systemic GitHub error: ${stopReason.reason})`;
    }

    case "refresh-failed": {
      return " (aborted on queue refresh failure)";
    }

    case "interrupted": {
      return stopReason.signal === null
        ? " (interrupted)"
        : ` (interrupted by ${stopReason.signal})`;
    }

    default: {
      return "";
    }
  }
};

const formatRunSummaryLine = (
  glyph: "✓" | "✗" | "⊘",
  entry: Extract<
    FlowSummaryEntry,
    { kind: "run-succeeded" | "run-failed" | "run-interrupted" }
  >
): string => {
  const runIdSuffix = entry.runId === null ? "" : ` [${entry.runId}]`;

  return `  ${glyph} #${entry.issueNumber} ${entry.issueTitle} (${formatDurationMs(entry.durationMs)})${runIdSuffix}`;
};

const formatSummaryEntryLine = (entry: FlowSummaryEntry): string => {
  switch (entry.kind) {
    case "run-succeeded": {
      return formatRunSummaryLine("✓", entry);
    }

    case "run-failed": {
      return formatRunSummaryLine("✗", entry);
    }

    case "run-interrupted": {
      return formatRunSummaryLine("⊘", entry);
    }

    case "fetch-failed": {
      return `  ✗ #${entry.issueNumber} ${entry.issueTitle} (fetch failed)`;
    }

    case "skipped": {
      const detail =
        entry.reasons.length > 0
          ? entry.reasons.join("; ")
          : "no longer eligible";

      return `  – #${entry.issueNumber} ${entry.issueTitle} (skipped: ${detail})`;
    }

    default: {
      return "";
    }
  }
};

export const formatFlowFinalSummary = (
  input: FlowFinalSummaryInput
): string[] => {
  const lines: string[] = [
    "",
    `Flow ID: ${input.flowId}`,
    `Status: ${input.status}${formatStopReasonDetail(input.stopReason)}`,
  ];

  const executedParts: string[] = [];

  if (input.succeededCount > 0) {
    executedParts.push(`${input.succeededCount} succeeded`);
  }

  if (input.failedCount > 0) {
    executedParts.push(`${input.failedCount} failed`);
  }

  if (input.interruptedCount > 0) {
    executedParts.push(`${input.interruptedCount} interrupted`);
  }

  const executedDetail =
    executedParts.length > 0 ? ` (${executedParts.join(", ")})` : "";

  lines.push(`Executed: ${input.executedCount}${executedDetail}`);

  if (input.fetchFailedCount > 0) {
    lines.push(`Fetch failed: ${input.fetchFailedCount}`);
  }

  if (input.skippedCount > 0) {
    lines.push(`Skipped: ${input.skippedCount}`);
  }

  if (input.remainingCount > 0) {
    lines.push(`Remaining: ${input.remainingCount}`);
  }

  if (input.entries.length > 0) {
    lines.push("");

    for (const entry of input.entries) {
      lines.push(formatSummaryEntryLine(entry));
    }
  }

  lines.push("", `Duration: ${formatDurationMs(input.totalDurationMs)}`);

  if (input.isRunStoreDegraded) {
    lines.push(
      "Note: Run Store persistence was degraded for this Flow; saved Run Store records may be incomplete or unavailable."
    );
  } else if (input.persistedRunCount > 0) {
    lines.push(`Inspect with: hopper runs --flow ${input.flowId}`);
  }

  return lines;
};
