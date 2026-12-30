import { describe, expect, test } from "bun:test";

import {
  buildFlowQueue,
  diffFlowQueues,
  evaluateFlowFilter,
  formatFlowFilterBreakdownLabel,
  formatFlowFilterDriftReasons,
  formatFlowFilterWarningReasons,
} from "./flow-filter.ts";
import type {
  FlowFilterIssueInput,
  OpenRepositoryIssue,
} from "./flow-filter.ts";
import type { FlowFilter } from "./hopper-config-schema.ts";

const createBaseFilter = (overrides: Partial<FlowFilter> = {}): FlowFilter => ({
  includeLabels: { mode: "all" },
  excludeLabels: { mode: "none" },
  skipParentIssues: false,
  skipBlockedIssues: false,
  skipIssuesWithOpenPr: false,
  excludeIssueTypes: { mode: "none" },
  ...overrides,
});

const createBaseIssue = (
  overrides: Partial<FlowFilterIssueInput> = {}
): FlowFilterIssueInput => ({
  labels: [],
  issueType: null,
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
  ...overrides,
});

describe("evaluateFlowFilter", () => {
  test("includeLabels mode 'all' matches unlabeled and labeled issues", () => {
    const filter = createBaseFilter({ includeLabels: { mode: "all" } });

    expect(evaluateFlowFilter(createBaseIssue({ labels: [] }), filter)).toEqual(
      { eligible: true }
    );
    expect(
      evaluateFlowFilter(createBaseIssue({ labels: ["bug", "p1"] }), filter)
    ).toEqual({ eligible: true });
  });

  test("includeLabels mode 'match-all' requires every configured label case-insensitively and allows extra labels", () => {
    const filter = createBaseFilter({
      includeLabels: {
        mode: "match-all",
        labels: ["hopper", "Ready-For-Agent"],
      },
    });

    expect(
      evaluateFlowFilter(
        createBaseIssue({
          labels: ["HOPPER", "ready-for-agent", "extra-label"],
        }),
        filter
      )
    ).toEqual({ eligible: true });

    expect(
      evaluateFlowFilter(createBaseIssue({ labels: ["hopper"] }), filter)
    ).toEqual({
      eligible: false,
      reasons: [
        {
          kind: "missing-required-labels",
          mode: "match-all",
          missingOrExpected: ["Ready-For-Agent"],
        },
      ],
    });
  });

  test("includeLabels mode 'match-any' requires at least one configured label case-insensitively", () => {
    const filter = createBaseFilter({
      includeLabels: {
        mode: "match-any",
        labels: ["bug", "enhancement"],
      },
    });

    expect(
      evaluateFlowFilter(createBaseIssue({ labels: ["ENHANCEMENT"] }), filter)
    ).toEqual({ eligible: true });

    expect(
      evaluateFlowFilter(createBaseIssue({ labels: ["docs"] }), filter)
    ).toEqual({
      eligible: false,
      reasons: [
        {
          kind: "missing-required-labels",
          mode: "match-any",
          missingOrExpected: ["bug", "enhancement"],
        },
      ],
    });
  });

  test("excludeLabels takes precedence over includeLabels and matches case-insensitively", () => {
    const filter = createBaseFilter({
      includeLabels: { mode: "match-all", labels: ["hopper"] },
      excludeLabels: { mode: "any", labels: ["needs-updating", "blocked"] },
    });

    expect(
      evaluateFlowFilter(
        createBaseIssue({ labels: ["hopper", "Needs-Updating", "BLOCKED"] }),
        filter
      )
    ).toEqual({
      eligible: false,
      reasons: [
        {
          kind: "excluded-label",
          matchedLabels: ["Needs-Updating", "BLOCKED"],
        },
      ],
    });

    expect(
      evaluateFlowFilter(
        createBaseIssue({ labels: ["hopper", "ready-for-agent"] }),
        filter
      )
    ).toEqual({ eligible: true });
  });

  test("skipParentIssues excludes issues with subIssuesSummary.total > 0 while keeping child sub-issues eligible", () => {
    const skipFilter = createBaseFilter({ skipParentIssues: true });
    const allowFilter = createBaseFilter({ skipParentIssues: false });

    // Parent issue with 2 sub-issues (e.g. both closed — total still > 0)
    expect(
      evaluateFlowFilter(
        createBaseIssue({ subIssuesSummary: { total: 2 } }),
        skipFilter
      )
    ).toEqual({
      eligible: false,
      reasons: [{ kind: "parent-issue", subIssueCount: 2 }],
    });

    // Child sub-issue (no sub-issues of its own) remains eligible
    expect(
      evaluateFlowFilter(
        createBaseIssue({ subIssuesSummary: { total: 0 } }),
        skipFilter
      )
    ).toEqual({ eligible: true });

    // skipParentIssues: false allows parent issues
    expect(
      evaluateFlowFilter(
        createBaseIssue({ subIssuesSummary: { total: 3 } }),
        allowFilter
      )
    ).toEqual({ eligible: true });
  });

  test("excludeIssueTypes excludes matching types case-insensitively and never excludes untyped issues", () => {
    const filter = createBaseFilter({
      excludeIssueTypes: { mode: "any", types: ["Epic", "Feature"] },
    });

    expect(
      evaluateFlowFilter(createBaseIssue({ issueType: "epic" }), filter)
    ).toEqual({
      eligible: false,
      reasons: [{ kind: "excluded-issue-type", issueType: "epic" }],
    });

    expect(
      evaluateFlowFilter(createBaseIssue({ issueType: "Bug" }), filter)
    ).toEqual({ eligible: true });

    expect(
      evaluateFlowFilter(createBaseIssue({ issueType: null }), filter)
    ).toEqual({ eligible: true });
  });

  test("skipBlockedIssues excludes issues with issueDependenciesSummary.blockedBy > 0", () => {
    const skipFilter = createBaseFilter({ skipBlockedIssues: true });
    const allowFilter = createBaseFilter({ skipBlockedIssues: false });

    // 0 open blockers remains eligible
    expect(
      evaluateFlowFilter(
        createBaseIssue({ issueDependenciesSummary: { blockedBy: 0 } }),
        skipFilter
      )
    ).toEqual({ eligible: true });

    // 1 open blocker is excluded
    expect(
      evaluateFlowFilter(
        createBaseIssue({ issueDependenciesSummary: { blockedBy: 1 } }),
        skipFilter
      )
    ).toEqual({
      eligible: false,
      reasons: [{ kind: "blocked-issue", openBlockerCount: 1 }],
    });

    // >1 open blockers is excluded with exact count
    expect(
      evaluateFlowFilter(
        createBaseIssue({ issueDependenciesSummary: { blockedBy: 4 } }),
        skipFilter
      )
    ).toEqual({
      eligible: false,
      reasons: [{ kind: "blocked-issue", openBlockerCount: 4 }],
    });

    // skipBlockedIssues: false allows blocked issues
    expect(
      evaluateFlowFilter(
        createBaseIssue({ issueDependenciesSummary: { blockedBy: 2 } }),
        allowFilter
      )
    ).toEqual({ eligible: true });
  });

  test("skipIssuesWithOpenPr excludes issues with openPullRequestCount > 0", () => {
    const skipFilter = createBaseFilter({ skipIssuesWithOpenPr: true });
    const allowFilter = createBaseFilter({ skipIssuesWithOpenPr: false });

    // 0 open PRs remains eligible
    expect(
      evaluateFlowFilter(
        createBaseIssue({ openPullRequestCount: 0 }),
        skipFilter
      )
    ).toEqual({ eligible: true });

    // 1 open PR is excluded
    expect(
      evaluateFlowFilter(
        createBaseIssue({ openPullRequestCount: 1 }),
        skipFilter
      )
    ).toEqual({
      eligible: false,
      reasons: [{ kind: "open-pull-request", openPullRequestCount: 1 }],
    });

    // >1 open PRs is excluded with exact count
    expect(
      evaluateFlowFilter(
        createBaseIssue({ openPullRequestCount: 3 }),
        skipFilter
      )
    ).toEqual({
      eligible: false,
      reasons: [{ kind: "open-pull-request", openPullRequestCount: 3 }],
    });

    // skipIssuesWithOpenPr: false allows issues with open PRs
    expect(
      evaluateFlowFilter(
        createBaseIssue({ openPullRequestCount: 2 }),
        allowFilter
      )
    ).toEqual({ eligible: true });
  });

  test("aggregates every applicable exclusion reason across all six rules", () => {
    const filter: FlowFilter = {
      includeLabels: {
        mode: "match-all",
        labels: ["hopper", "ready-for-agent"],
      },
      excludeLabels: { mode: "any", labels: ["wontfix"] },
      skipParentIssues: true,
      skipBlockedIssues: true,
      skipIssuesWithOpenPr: true,
      excludeIssueTypes: { mode: "any", types: ["Epic"] },
    };

    expect(
      evaluateFlowFilter(
        createBaseIssue({
          labels: ["hopper", "WontFix"],
          issueType: "EPIC",
          subIssuesSummary: { total: 1 },
          issueDependenciesSummary: { blockedBy: 2 },
          openPullRequestCount: 2,
        }),
        filter
      )
    ).toEqual({
      eligible: false,
      reasons: [
        {
          kind: "missing-required-labels",
          mode: "match-all",
          missingOrExpected: ["ready-for-agent"],
        },
        {
          kind: "excluded-label",
          matchedLabels: ["WontFix"],
        },
        {
          kind: "parent-issue",
          subIssueCount: 1,
        },
        {
          kind: "blocked-issue",
          openBlockerCount: 2,
        },
        {
          kind: "open-pull-request",
          openPullRequestCount: 2,
        },
        {
          kind: "excluded-issue-type",
          issueType: "EPIC",
        },
      ],
    });
  });
});

describe("formatFlowFilterWarningReasons", () => {
  test("combines CLOSED state and all Flow Filter exclusion reasons in plain English", () => {
    const reasons = formatFlowFilterWarningReasons("CLOSED", {
      eligible: false,
      reasons: [
        {
          kind: "missing-required-labels",
          mode: "match-all",
          missingOrExpected: ["ready", "backend"],
        },
        {
          kind: "excluded-label",
          matchedLabels: ["blocked"],
        },
        {
          kind: "parent-issue",
          subIssueCount: 3,
        },
        {
          kind: "blocked-issue",
          openBlockerCount: 2,
        },
        {
          kind: "open-pull-request",
          openPullRequestCount: 2,
        },
        {
          kind: "excluded-issue-type",
          issueType: "Epic",
        },
      ],
    });

    expect(reasons).toEqual([
      "Issue is closed.",
      "Missing required labels: ready, backend.",
      "Has excluded label: blocked.",
      "Issue is a parent issue with 3 sub-issues (skipParentIssues is enabled).",
      "Issue is blocked by 2 open issues (skipBlockedIssues is enabled).",
      "Issue already has 2 open pull requests (skipIssuesWithOpenPr is enabled).",
      "Has excluded Issue Type: Epic.",
    ]);
  });

  test("uses singular 'issue' when blocked by 1 open issue and singular 'open pull request' for 1 open PR", () => {
    const reasons = formatFlowFilterWarningReasons("OPEN", {
      eligible: false,
      reasons: [
        {
          kind: "blocked-issue",
          openBlockerCount: 1,
        },
        {
          kind: "open-pull-request",
          openPullRequestCount: 1,
        },
      ],
    });

    expect(reasons).toEqual([
      "Issue is blocked by 1 open issue (skipBlockedIssues is enabled).",
      "Issue already has 1 open pull request (skipIssuesWithOpenPr is enabled).",
    ]);
  });

  test("returns empty list for an open eligible issue", () => {
    expect(formatFlowFilterWarningReasons("OPEN", { eligible: true })).toEqual(
      []
    );
  });
});

describe("formatFlowFilterDriftReasons and formatFlowFilterBreakdownLabel", () => {
  test("formats compact inline drift reasons for hopper flow", () => {
    const reasons = formatFlowFilterDriftReasons("CLOSED", {
      eligible: false,
      reasons: [
        {
          kind: "missing-required-labels",
          mode: "match-all",
          missingOrExpected: ["ready", "backend"],
        },
        {
          kind: "missing-required-labels",
          mode: "match-any",
          missingOrExpected: ["bug", "enhancement"],
        },
        {
          kind: "excluded-label",
          matchedLabels: ["blocked"],
        },
        {
          kind: "parent-issue",
          subIssueCount: 1,
        },
        {
          kind: "blocked-issue",
          openBlockerCount: 3,
        },
        {
          kind: "open-pull-request",
          openPullRequestCount: 1,
        },
        {
          kind: "open-pull-request",
          openPullRequestCount: 2,
        },
        {
          kind: "excluded-issue-type",
          issueType: "Epic",
        },
      ],
    });

    expect(reasons).toEqual([
      "closed",
      "missing required labels: ready, backend",
      "missing required label (bug, enhancement)",
      "excluded label: blocked",
      "parent issue (1 sub-issue)",
      "blocked by 3 open issues",
      "has 1 open pull request",
      "has 2 open pull requests",
      "excluded Issue Type: Epic",
    ]);
  });

  test("formats pluralized --dry-run breakdown labels for every exclusion kind", () => {
    expect(formatFlowFilterBreakdownLabel("missing-required-labels", 1)).toBe(
      "missing required labels"
    );
    expect(formatFlowFilterBreakdownLabel("missing-required-labels", 3)).toBe(
      "missing required labels"
    );
    expect(formatFlowFilterBreakdownLabel("excluded-label", 1)).toBe(
      "excluded label"
    );
    expect(formatFlowFilterBreakdownLabel("excluded-label", 2)).toBe(
      "excluded labels"
    );
    expect(formatFlowFilterBreakdownLabel("parent-issue", 1)).toBe(
      "parent issue"
    );
    expect(formatFlowFilterBreakdownLabel("parent-issue", 2)).toBe(
      "parent issues"
    );
    expect(formatFlowFilterBreakdownLabel("blocked-issue", 1)).toBe("blocked");
    expect(formatFlowFilterBreakdownLabel("blocked-issue", 4)).toBe("blocked");
    expect(formatFlowFilterBreakdownLabel("open-pull-request", 1)).toBe(
      "open pull request"
    );
    expect(formatFlowFilterBreakdownLabel("open-pull-request", 2)).toBe(
      "open pull requests"
    );
    expect(formatFlowFilterBreakdownLabel("excluded-issue-type", 1)).toBe(
      "excluded Issue Type"
    );
    expect(formatFlowFilterBreakdownLabel("excluded-issue-type", 2)).toBe(
      "excluded Issue Types"
    );
  });
});

const DEFAULT_QUEUE_FILTER: FlowFilter = {
  includeLabels: { mode: "match-all", labels: ["ready"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

const createOpenRepositoryIssue = (
  number: number,
  overrides: Partial<OpenRepositoryIssue> = {}
): OpenRepositoryIssue => ({
  number,
  title: `Issue #${number}`,
  url: `https://github.com/acme/hopper/issues/${number}`,
  labels: ["ready"],
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
  ...overrides,
});

describe("buildFlowQueue", () => {
  test("filters eligible issues, sorts them number ASC without mutating input, and computes ordered per-reason exclusion breakdown", () => {
    const issues = [
      createOpenRepositoryIssue(25),
      createOpenRepositoryIssue(3),
      createOpenRepositoryIssue(12, { labels: ["ready"] }),
      createOpenRepositoryIssue(10, { labels: [] }),
      createOpenRepositoryIssue(11, { labels: ["ready", "blocked"] }),
      createOpenRepositoryIssue(16, { subIssuesSummary: { total: 2 } }),
      createOpenRepositoryIssue(13, {
        issueDependenciesSummary: { blockedBy: 1 },
      }),
      createOpenRepositoryIssue(17, { openPullRequestCount: 1 }),
      createOpenRepositoryIssue(14, { issueType: "Epic" }),
      // Multi-reason issue: missing required label + blocked + parent + open PR
      createOpenRepositoryIssue(15, {
        labels: [],
        subIssuesSummary: { total: 3 },
        issueDependenciesSummary: { blockedBy: 2 },
        openPullRequestCount: 2,
      }),
    ];

    const originalOrder = issues.map((issue) => issue.number);

    const queue = buildFlowQueue(issues, DEFAULT_QUEUE_FILTER);

    expect(issues.map((issue) => issue.number)).toEqual(originalOrder);
    expect(queue.openIssueCount).toBe(10);
    expect(queue.eligible.map((issue) => issue.number)).toEqual([3, 12, 25]);
    expect(queue.excludedCount).toBe(7);
    expect(queue.multiReasonExcludedCount).toBe(1);
    expect(queue.exclusionBreakdown).toEqual([
      { kind: "missing-required-labels", count: 2 },
      { kind: "excluded-label", count: 1 },
      { kind: "parent-issue", count: 2 },
      { kind: "blocked-issue", count: 2 },
      { kind: "open-pull-request", count: 2 },
      { kind: "excluded-issue-type", count: 1 },
    ]);
  });

  test("subtracts attemptedIssues from the queue", () => {
    const issues = [
      createOpenRepositoryIssue(1),
      createOpenRepositoryIssue(2),
      createOpenRepositoryIssue(3),
    ];

    const attempted = new Set<number>([1, 3]);

    const queue = buildFlowQueue(issues, DEFAULT_QUEUE_FILTER, attempted);

    expect(queue.openIssueCount).toBe(3);
    expect(queue.eligible.map((issue) => issue.number)).toEqual([2]);
    expect(queue.excludedCount).toBe(0);
    expect(queue.exclusionBreakdown).toEqual([]);
  });

  test("handles empty repository issue list", () => {
    const queue = buildFlowQueue([], DEFAULT_QUEUE_FILTER);

    expect(queue.openIssueCount).toBe(0);
    expect(queue.eligible).toEqual([]);
    expect(queue.excludedCount).toBe(0);
    expect(queue.multiReasonExcludedCount).toBe(0);
    expect(queue.exclusionBreakdown).toEqual([]);
  });
});

describe("diffFlowQueues", () => {
  test("reports added and removed issues in number ASC order without mutating inputs", () => {
    const previous = [
      createOpenRepositoryIssue(8),
      createOpenRepositoryIssue(2),
      createOpenRepositoryIssue(5),
    ];

    const next = [
      createOpenRepositoryIssue(12),
      createOpenRepositoryIssue(5),
      createOpenRepositoryIssue(1),
    ];

    const diff = diffFlowQueues(previous, next);

    expect(previous.map((issue) => issue.number)).toEqual([8, 2, 5]);
    expect(next.map((issue) => issue.number)).toEqual([12, 5, 1]);
    expect(diff.changed).toBe(true);
    expect(diff.added.map((issue) => issue.number)).toEqual([1, 12]);
    expect(diff.removed.map((issue) => issue.number)).toEqual([2, 8]);
  });

  test("reports unchanged when the same issue numbers remain eligible", () => {
    const previous = [
      createOpenRepositoryIssue(2),
      createOpenRepositoryIssue(5),
    ];

    const next = [
      createOpenRepositoryIssue(2, { title: "Updated title" }),
      createOpenRepositoryIssue(5),
    ];

    const diff = diffFlowQueues(previous, next);

    expect(diff.changed).toBe(false);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });
});
