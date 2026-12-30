import type { FlowFilter } from "./hopper-config-schema.ts";

export interface FlowFilterIssueInput {
  labels: readonly string[];
  issueType: string | null;
  subIssuesSummary: {
    readonly total: number;
  };
  issueDependenciesSummary: {
    readonly blockedBy: number;
  };
  openPullRequestCount: number;
}

export interface OpenRepositoryIssue extends FlowFilterIssueInput {
  number: number;
  title: string;
  url: string;
  labels: string[];
  subIssuesSummary: {
    total: number;
  };
  issueDependenciesSummary: {
    blockedBy: number;
  };
}

export type FlowFilterExclusionReason =
  | {
      kind: "missing-required-labels";
      mode: "match-all" | "match-any";
      missingOrExpected: string[];
    }
  | {
      kind: "excluded-label";
      matchedLabels: string[];
    }
  | {
      kind: "parent-issue";
      subIssueCount: number;
    }
  | {
      kind: "blocked-issue";
      openBlockerCount: number;
    }
  | {
      kind: "open-pull-request";
      openPullRequestCount: number;
    }
  | {
      kind: "excluded-issue-type";
      issueType: string;
    };

export type FlowFilterEvaluation =
  | { eligible: true }
  | {
      eligible: false;
      reasons: [FlowFilterExclusionReason, ...FlowFilterExclusionReason[]];
    };

export type FlowFilterExclusionReasonKind = FlowFilterExclusionReason["kind"];

const EXCLUSION_REASON_ORDER: readonly FlowFilterExclusionReasonKind[] = [
  "missing-required-labels",
  "excluded-label",
  "parent-issue",
  "blocked-issue",
  "open-pull-request",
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

const normalizeCaseInsensitive = (value: string): string => value.toLowerCase();

const evaluateIncludeLabels = (
  issueLabelSet: ReadonlySet<string>,
  includeLabels: FlowFilter["includeLabels"]
): FlowFilterExclusionReason | null => {
  if (includeLabels.mode === "all") {
    return null;
  }

  if (includeLabels.mode === "match-all") {
    const missing = includeLabels.labels.filter(
      (label) => !issueLabelSet.has(normalizeCaseInsensitive(label))
    );

    if (missing.length === 0) {
      return null;
    }

    return {
      kind: "missing-required-labels",
      mode: "match-all",
      missingOrExpected: missing,
    };
  }

  const hasAny = includeLabels.labels.some((label) =>
    issueLabelSet.has(normalizeCaseInsensitive(label))
  );

  if (hasAny) {
    return null;
  }

  return {
    kind: "missing-required-labels",
    mode: "match-any",
    missingOrExpected: [...includeLabels.labels],
  };
};

const evaluateExcludeLabels = (
  issueLabels: readonly string[],
  excludeLabels: FlowFilter["excludeLabels"]
): FlowFilterExclusionReason | null => {
  if (excludeLabels.mode === "none") {
    return null;
  }

  const excludedSet = new Set(
    excludeLabels.labels.map(normalizeCaseInsensitive)
  );

  const matchedLabels = issueLabels.filter((label) =>
    excludedSet.has(normalizeCaseInsensitive(label))
  );

  if (matchedLabels.length === 0) {
    return null;
  }

  return {
    kind: "excluded-label",
    matchedLabels,
  };
};

const evaluateSkipParentIssues = (
  subIssuesTotal: number,
  skipParentIssues: boolean
): FlowFilterExclusionReason | null => {
  if (!skipParentIssues || subIssuesTotal <= 0) {
    return null;
  }

  return {
    kind: "parent-issue",
    subIssueCount: subIssuesTotal,
  };
};

const evaluateSkipBlockedIssues = (
  blockedByCount: number,
  skipBlockedIssues: boolean
): FlowFilterExclusionReason | null => {
  if (!skipBlockedIssues || blockedByCount <= 0) {
    return null;
  }

  return {
    kind: "blocked-issue",
    openBlockerCount: blockedByCount,
  };
};

const evaluateSkipIssuesWithOpenPr = (
  openPullRequestCount: number,
  skipIssuesWithOpenPr: boolean
): FlowFilterExclusionReason | null => {
  if (!skipIssuesWithOpenPr || openPullRequestCount <= 0) {
    return null;
  }

  return {
    kind: "open-pull-request",
    openPullRequestCount,
  };
};

const evaluateExcludeIssueTypes = (
  issueType: string | null,
  excludeIssueTypes: FlowFilter["excludeIssueTypes"]
): FlowFilterExclusionReason | null => {
  if (excludeIssueTypes.mode === "none" || issueType === null) {
    return null;
  }

  const normalizedType = normalizeCaseInsensitive(issueType);

  const isExcluded = excludeIssueTypes.types.some(
    (configuredType) =>
      normalizeCaseInsensitive(configuredType) === normalizedType
  );

  if (!isExcluded) {
    return null;
  }

  return {
    kind: "excluded-issue-type",
    issueType,
  };
};

export const evaluateFlowFilter = (
  issue: FlowFilterIssueInput,
  filter: FlowFilter
): FlowFilterEvaluation => {
  const issueLabelSet = new Set(issue.labels.map(normalizeCaseInsensitive));
  const reasons: FlowFilterExclusionReason[] = [];

  const includeReason = evaluateIncludeLabels(
    issueLabelSet,
    filter.includeLabels
  );

  if (includeReason !== null) {
    reasons.push(includeReason);
  }

  const excludeLabelReason = evaluateExcludeLabels(
    issue.labels,
    filter.excludeLabels
  );

  if (excludeLabelReason !== null) {
    reasons.push(excludeLabelReason);
  }

  const parentReason = evaluateSkipParentIssues(
    issue.subIssuesSummary.total,
    filter.skipParentIssues
  );

  if (parentReason !== null) {
    reasons.push(parentReason);
  }

  const blockedReason = evaluateSkipBlockedIssues(
    issue.issueDependenciesSummary.blockedBy,
    filter.skipBlockedIssues
  );

  if (blockedReason !== null) {
    reasons.push(blockedReason);
  }

  const openPrReason = evaluateSkipIssuesWithOpenPr(
    issue.openPullRequestCount,
    filter.skipIssuesWithOpenPr
  );

  if (openPrReason !== null) {
    reasons.push(openPrReason);
  }

  const issueTypeReason = evaluateExcludeIssueTypes(
    issue.issueType,
    filter.excludeIssueTypes
  );

  if (issueTypeReason !== null) {
    reasons.push(issueTypeReason);
  }

  const [firstReason, ...restReasons] = reasons;

  if (firstReason === undefined) {
    return { eligible: true };
  }

  return {
    eligible: false,
    reasons: [firstReason, ...restReasons],
  };
};

const formatSingleFlowFilterReason = (
  reason: FlowFilterExclusionReason
): string => {
  switch (reason.kind) {
    case "missing-required-labels": {
      if (reason.mode === "match-all") {
        const noun = reason.missingOrExpected.length === 1 ? "label" : "labels";

        return `Missing required ${noun}: ${reason.missingOrExpected.join(", ")}.`;
      }

      return `Missing at least one required label (${reason.missingOrExpected.join(", ")}).`;
    }

    case "excluded-label": {
      const noun = reason.matchedLabels.length === 1 ? "label" : "labels";

      return `Has excluded ${noun}: ${reason.matchedLabels.join(", ")}.`;
    }

    case "parent-issue": {
      const noun = reason.subIssueCount === 1 ? "sub-issue" : "sub-issues";

      return `Issue is a parent issue with ${reason.subIssueCount} ${noun} (skipParentIssues is enabled).`;
    }

    case "blocked-issue": {
      const noun = reason.openBlockerCount === 1 ? "issue" : "issues";

      return `Issue is blocked by ${reason.openBlockerCount} open ${noun} (skipBlockedIssues is enabled).`;
    }

    case "open-pull-request": {
      const noun =
        reason.openPullRequestCount === 1
          ? "open pull request"
          : "open pull requests";

      return `Issue already has ${reason.openPullRequestCount} ${noun} (skipIssuesWithOpenPr is enabled).`;
    }

    case "excluded-issue-type": {
      return `Has excluded Issue Type: ${reason.issueType}.`;
    }

    default: {
      return "Excluded by Flow Filter.";
    }
  }
};

export const formatFlowFilterWarningReasons = (
  issueState: string,
  evaluation: FlowFilterEvaluation
): string[] => {
  const reasons: string[] = [];

  if (issueState.toUpperCase() === "CLOSED") {
    reasons.push("Issue is closed.");
  }

  if (!evaluation.eligible) {
    for (const reason of evaluation.reasons) {
      reasons.push(formatSingleFlowFilterReason(reason));
    }
  }

  return reasons;
};

const formatSingleCompactFlowFilterReason = (
  reason: FlowFilterExclusionReason
): string => {
  switch (reason.kind) {
    case "missing-required-labels": {
      if (reason.mode === "match-all") {
        const noun = reason.missingOrExpected.length === 1 ? "label" : "labels";

        return `missing required ${noun}: ${reason.missingOrExpected.join(", ")}`;
      }

      return `missing required label (${reason.missingOrExpected.join(", ")})`;
    }

    case "excluded-label": {
      const noun = reason.matchedLabels.length === 1 ? "label" : "labels";

      return `excluded ${noun}: ${reason.matchedLabels.join(", ")}`;
    }

    case "parent-issue": {
      const noun = reason.subIssueCount === 1 ? "sub-issue" : "sub-issues";

      return `parent issue (${reason.subIssueCount} ${noun})`;
    }

    case "blocked-issue": {
      const noun = reason.openBlockerCount === 1 ? "issue" : "issues";

      return `blocked by ${reason.openBlockerCount} open ${noun}`;
    }

    case "open-pull-request": {
      const noun =
        reason.openPullRequestCount === 1
          ? "open pull request"
          : "open pull requests";

      return `has ${reason.openPullRequestCount} ${noun}`;
    }

    case "excluded-issue-type": {
      return `excluded Issue Type: ${reason.issueType}`;
    }

    default: {
      return "excluded by Flow Filter";
    }
  }
};

export const formatFlowFilterDriftReasons = (
  issueState: string,
  evaluation: FlowFilterEvaluation
): string[] => {
  const reasons: string[] = [];

  if (issueState.toUpperCase() === "CLOSED") {
    reasons.push("closed");
  }

  if (!evaluation.eligible) {
    for (const reason of evaluation.reasons) {
      reasons.push(formatSingleCompactFlowFilterReason(reason));
    }
  }

  return reasons;
};

export const formatFlowFilterBreakdownLabel = (
  kind: FlowFilterExclusionReason["kind"],
  count: number
): string => {
  switch (kind) {
    case "missing-required-labels": {
      return "missing required labels";
    }

    case "excluded-label": {
      return count === 1 ? "excluded label" : "excluded labels";
    }

    case "parent-issue": {
      return count === 1 ? "parent issue" : "parent issues";
    }

    case "blocked-issue": {
      return "blocked";
    }

    case "open-pull-request": {
      return count === 1 ? "open pull request" : "open pull requests";
    }

    case "excluded-issue-type": {
      return count === 1 ? "excluded Issue Type" : "excluded Issue Types";
    }

    default: {
      return "excluded";
    }
  }
};

const sortIssuesByNumberAsc = (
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
