import { describe, expect, it } from "bun:test";

import type { OpenRepositoryIssue } from "./flow-filter.ts";
import {
  buildFlowQueue,
  diffFlowQueues,
  sortIssuesByNumberAsc,
} from "./flow-queue.ts";
import type { FlowFilter } from "./hopper-config-schema.ts";

const DEFAULT_FILTER: FlowFilter = {
  includeLabels: { mode: "match-all", labels: ["ready"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

const makeIssue = (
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
  ...overrides,
});

describe("sortIssuesByNumberAsc", () => {
  it("returns a new array sorted by issue number ascending without mutating input", () => {
    const input = [makeIssue(30), makeIssue(5), makeIssue(12)];

    const sorted = sortIssuesByNumberAsc(input);

    expect(sorted.map((issue) => issue.number)).toEqual([5, 12, 30]);
    expect(input.map((issue) => issue.number)).toEqual([30, 5, 12]);
  });
});

describe("buildFlowQueue", () => {
  it("filters eligible issues, sorts them number ASC, and computes per-reason exclusion breakdown", () => {
    const issues = [
      makeIssue(25),
      makeIssue(3),
      makeIssue(10, { labels: [] }),
      makeIssue(11, { labels: ["ready", "blocked"] }),
      makeIssue(12, { subIssuesSummary: { total: 2 } }),
      makeIssue(13, { issueDependenciesSummary: { blockedBy: 1 } }),
      makeIssue(14, { issueType: "Epic" }),
      // Multi-reason issue: missing required label + blocked + parent
      makeIssue(15, {
        labels: [],
        subIssuesSummary: { total: 3 },
        issueDependenciesSummary: { blockedBy: 2 },
      }),
    ];

    const queue = buildFlowQueue(issues, DEFAULT_FILTER);

    expect(queue.openIssueCount).toBe(8);
    expect(queue.eligible.map((issue) => issue.number)).toEqual([3, 25]);
    expect(queue.excludedCount).toBe(6);
    expect(queue.multiReasonExcludedCount).toBe(1);
    expect(queue.exclusionBreakdown).toEqual([
      { kind: "missing-required-labels", count: 2 },
      { kind: "excluded-label", count: 1 },
      { kind: "parent-issue", count: 2 },
      { kind: "blocked-issue", count: 2 },
      { kind: "excluded-issue-type", count: 1 },
    ]);
  });

  it("subtracts attemptedIssues from the queue", () => {
    const issues = [makeIssue(1), makeIssue(2), makeIssue(3)];
    const attempted = new Set<number>([1, 3]);

    const queue = buildFlowQueue(issues, DEFAULT_FILTER, attempted);

    expect(queue.openIssueCount).toBe(3);
    expect(queue.eligible.map((issue) => issue.number)).toEqual([2]);
    expect(queue.excludedCount).toBe(0);
    expect(queue.exclusionBreakdown).toEqual([]);
  });

  it("handles empty repository issue list", () => {
    const queue = buildFlowQueue([], DEFAULT_FILTER);

    expect(queue.openIssueCount).toBe(0);
    expect(queue.eligible).toEqual([]);
    expect(queue.excludedCount).toBe(0);
    expect(queue.multiReasonExcludedCount).toBe(0);
    expect(queue.exclusionBreakdown).toEqual([]);
  });
});

describe("diffFlowQueues", () => {
  it("reports added and removed issues in number ASC order", () => {
    const previous = [makeIssue(2), makeIssue(5), makeIssue(8)];
    const next = [makeIssue(1), makeIssue(5), makeIssue(12)];

    const diff = diffFlowQueues(previous, next);

    expect(diff.changed).toBe(true);
    expect(diff.added.map((issue) => issue.number)).toEqual([1, 12]);
    expect(diff.removed.map((issue) => issue.number)).toEqual([2, 8]);
  });

  it("reports unchanged when the same issue numbers remain eligible", () => {
    const previous = [makeIssue(2), makeIssue(5)];
    const next = [makeIssue(2, { title: "Updated title" }), makeIssue(5)];

    const diff = diffFlowQueues(previous, next);

    expect(diff.changed).toBe(false);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });
});
