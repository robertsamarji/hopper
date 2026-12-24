import { evaluateFlowFilter } from "./flow-filter.ts";
import type {
  FlowFilterExclusionReason,
  OpenRepositoryIssue,
} from "./flow-filter.ts";
import type { FlowFilter } from "./hopper-config-schema.ts";

export type FlowFilterExclusionReasonKind = FlowFilterExclusionReason["kind"];

const EXCLUSION_REASON_ORDER: readonly FlowFilterExclusionReasonKind[] = [
  "missing-required-labels",
  "excluded-label",
  "parent-issue",
  "blocked-issue",
  "excluded-issue-type",
] as const;

export interface FlowExclusionBreakdownEntry {
  kind: FlowFilterExclusionReasonKind;
  count: number;
}

export interface FlowQueueSnapshot {
  openIssueCount: number;
  eligible: OpenRepositoryIssue[];
  excludedCount: number;
  multiReasonExcludedCount: number;
  exclusionBreakdown: FlowExclusionBreakdownEntry[];
}

export interface FlowQueueDiff {
  changed: boolean;
  added: OpenRepositoryIssue[];
  removed: OpenRepositoryIssue[];
}

export const sortIssuesByNumberAsc = (
  issues: readonly OpenRepositoryIssue[]
): OpenRepositoryIssue[] => [...issues].toSorted((a, b) => a.number - b.number);

export const buildFlowQueue = (
  issues: readonly OpenRepositoryIssue[],
  filter: FlowFilter,
  attemptedIssues?: ReadonlySet<number>
): FlowQueueSnapshot => {
  const eligible: OpenRepositoryIssue[] = [];
  const reasonCounts = new Map<FlowFilterExclusionReasonKind, number>();

  let excludedCount = 0;
  let multiReasonExcludedCount = 0;

  for (const issue of issues) {
    if (attemptedIssues?.has(issue.number) === true) {
      continue;
    }

    const evaluation = evaluateFlowFilter(issue, filter);

    if (evaluation.eligible) {
      eligible.push(issue);
      continue;
    }

    excludedCount += 1;

    if (evaluation.reasons.length > 1) {
      multiReasonExcludedCount += 1;
    }

    for (const reason of evaluation.reasons) {
      reasonCounts.set(reason.kind, (reasonCounts.get(reason.kind) ?? 0) + 1);
    }
  }

  const exclusionBreakdown: FlowExclusionBreakdownEntry[] = [];

  for (const kind of EXCLUSION_REASON_ORDER) {
    const count = reasonCounts.get(kind) ?? 0;

    if (count > 0) {
      exclusionBreakdown.push({ kind, count });
    }
  }

  return {
    openIssueCount: issues.length,
    eligible: sortIssuesByNumberAsc(eligible),
    excludedCount,
    multiReasonExcludedCount,
    exclusionBreakdown,
  };
};

export const diffFlowQueues = (
  previousEligible: readonly OpenRepositoryIssue[],
  nextEligible: readonly OpenRepositoryIssue[]
): FlowQueueDiff => {
  const previousNumbers = new Set(
    previousEligible.map((issue) => issue.number)
  );

  const nextNumbers = new Set(nextEligible.map((issue) => issue.number));

  const added = sortIssuesByNumberAsc(
    nextEligible.filter((issue) => !previousNumbers.has(issue.number))
  );

  const removed = sortIssuesByNumberAsc(
    previousEligible.filter((issue) => !nextNumbers.has(issue.number))
  );

  return {
    changed: added.length > 0 || removed.length > 0,
    added,
    removed,
  };
};
