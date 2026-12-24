import { describe, expect, it } from "bun:test";

import type { OpenRepositoryIssue } from "./flow-filter.ts";
import {
  formatFlowConfirmationPreview,
  formatFlowDriftSkipLine,
  formatFlowDryRunReport,
  formatFlowEmptyQueueMessage,
  formatFlowFetchFailureLine,
  formatFlowFinalSummary,
  formatFlowRefreshDiffNotice,
  formatFlowStartHeader,
} from "./flow-progress.ts";
import type { FlowQueueDiff, FlowQueueSnapshot } from "./flow-queue.ts";

const makeIssue = (number: number, title?: string): OpenRepositoryIssue => ({
  number,
  title: title ?? `Issue ${number}`,
  url: `https://github.com/acme/hopper/issues/${number}`,
  labels: ["ready"],
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
});

describe("formatFlowEmptyQueueMessage", () => {
  it("distinguishes 0 open issues in the repository", () => {
    const lines = formatFlowEmptyQueueMessage({
      repo: "acme/hopper",
      queue: {
        openIssueCount: 0,
        eligible: [],
        excludedCount: 0,
        multiReasonExcludedCount: 0,
        exclusionBreakdown: [],
      },
    });

    expect(lines).toEqual(["No open issues found in acme/hopper."]);
  });

  it("distinguishes 0 of N open issues matching the Flow Filter with breakdown", () => {
    const lines = formatFlowEmptyQueueMessage({
      repo: "acme/hopper",
      queue: {
        openIssueCount: 4,
        eligible: [],
        excludedCount: 4,
        multiReasonExcludedCount: 1,
        exclusionBreakdown: [
          { kind: "missing-required-labels", count: 2 },
          { kind: "blocked-issue", count: 3 },
        ],
      },
    });

    expect(lines[0]).toBe(
      "No eligible issues found in acme/hopper (0 of 4 open issues matched the Flow Filter)."
    );
    expect(lines[1]).toContain("2 missing required labels");
    expect(lines[1]).toContain("3 blocked");
    expect(lines[1]).toContain("1 issue matched multiple reasons");
  });
});

describe("formatFlowDryRunReport", () => {
  it("renders header, match summary, exclusion breakdown, and untruncated eligible list", () => {
    const queue: FlowQueueSnapshot = {
      openIssueCount: 5,
      eligible: [makeIssue(3, "Alpha"), makeIssue(10, "Beta")],
      excludedCount: 3,
      multiReasonExcludedCount: 0,
      exclusionBreakdown: [
        { kind: "blocked-issue", count: 2 },
        { kind: "parent-issue", count: 1 },
      ],
    };

    const lines = formatFlowDryRunReport({
      repo: "acme/hopper",
      pipelineName: "work",
      conversation: "shared",
      limit: null,
      continueOnError: false,
      queue,
    });

    expect(lines).toContain("Dry run");
    expect(lines).toContain("Repository: acme/hopper");
    expect(lines).toContain("Pipeline: work (shared)");
    expect(lines.some((line) => line.startsWith("Limit:"))).toBe(false);
    expect(lines.some((line) => line.startsWith("Mode:"))).toBe(false);
    expect(lines).toContain("Eligible: 2 of 5 open issues");
    expect(lines).toContain("Excluded: 3 (2 blocked, 1 parent issue)");
    expect(lines).toContain("  #3  Alpha");
    expect(lines).toContain("  #10  Beta");
  });

  it("caps listed issues at --limit and appends beyond-limit notice", () => {
    const queue: FlowQueueSnapshot = {
      openIssueCount: 4,
      eligible: [
        makeIssue(1, "One"),
        makeIssue(2, "Two"),
        makeIssue(3, "Three"),
        makeIssue(4, "Four"),
      ],
      excludedCount: 0,
      multiReasonExcludedCount: 0,
      exclusionBreakdown: [],
    };

    const lines = formatFlowDryRunReport({
      repo: "acme/hopper",
      pipelineName: "ci",
      conversation: "isolated",
      limit: 2,
      continueOnError: true,
      queue,
    });

    expect(lines).toContain("Limit: 2");
    expect(lines).toContain("Mode: continue-on-error");
    expect(lines).toContain("  #1  One");
    expect(lines).toContain("  #2  Two");
    expect(lines.some((line) => line.includes("#3"))).toBe(false);
    expect(lines).toContain(
      "... and 2 more eligible issue(s) beyond --limit 2"
    );
  });
});

describe("formatFlowConfirmationPreview", () => {
  it("renders up to 10 issues and appends overflow count", () => {
    const eligible = Array.from({ length: 13 }, (_, idx) =>
      makeIssue(idx + 1, `Task ${idx + 1}`)
    );

    const lines = formatFlowConfirmationPreview({
      repo: "acme/hopper",
      pipelineName: "work",
      conversation: "shared",
      limit: null,
      continueOnError: true,
      eligible,
    });

    expect(lines).toContain("Repository: acme/hopper");
    expect(lines).toContain("Pipeline: work (shared)");
    expect(lines).toContain("Mode: continue-on-error");
    expect(lines).toContain("Issues: 13 eligible");
    expect(lines).toContain("  #1  Task 1");
    expect(lines).toContain("  #10  Task 10");
    expect(lines.some((line) => line.includes("#11"))).toBe(false);
    expect(lines).toContain("... and 3 more");
  });

  it("respects --limit in confirmation preview", () => {
    const eligible = [makeIssue(1), makeIssue(2), makeIssue(3)];

    const lines = formatFlowConfirmationPreview({
      repo: "acme/hopper",
      pipelineName: "ci",
      conversation: "isolated",
      limit: 2,
      continueOnError: false,
      eligible,
    });

    expect(lines).toContain("Limit: 2");
    expect(lines).toContain("Issues: 2 of 3 eligible (--limit 2)");
    expect(lines).toContain("  #1  Issue 1");
    expect(lines).toContain("  #2  Issue 2");
    expect(lines.some((line) => line.includes("#3"))).toBe(false);
  });
});

describe("formatFlowStartHeader", () => {
  it("renders Flow ID, repo, pipeline, optional flags, and queued count", () => {
    const lines = formatFlowStartHeader({
      flowId: "flow-20261224-020000-abcdef",
      repo: "acme/hopper",
      pipelineName: "ci",
      conversation: "isolated",
      limit: 3,
      continueOnError: true,
      eligibleCount: 5,
    });

    expect(lines).toContain("Flow: flow-20261224-020000-abcdef");
    expect(lines).toContain("Repository: acme/hopper");
    expect(lines).toContain("Pipeline: ci (isolated)");
    expect(lines).toContain("Limit: 3");
    expect(lines).toContain("Mode: continue-on-error");
    expect(lines).toContain("Queued: 3 of 5 eligible issues (--limit 3)");
  });
});

describe("formatFlowRefreshDiffNotice", () => {
  it("returns null when unchanged", () => {
    const diff: FlowQueueDiff = { changed: false, added: [], removed: [] };

    expect(formatFlowRefreshDiffNotice(diff, 2)).toBeNull();
  });

  it("formats added and removed issues cleanly", () => {
    const diff: FlowQueueDiff = {
      changed: true,
      added: [makeIssue(15), makeIssue(18)],
      removed: [makeIssue(12)],
    };

    expect(formatFlowRefreshDiffNotice(diff, 4)).toBe(
      "Queue refreshed: +2 added (#15, #18), -1 removed (#12) — 4 remaining"
    );
  });
});

describe("formatFlowDriftSkipLine and formatFlowFetchFailureLine", () => {
  it("formats distinct en-dash drift skip line", () => {
    expect(
      formatFlowDriftSkipLine(42, "Fix bug", [
        "closed",
        "blocked by 1 open issue",
      ])
    ).toBe("– Skipped Issue #42: Fix bug (closed; blocked by 1 open issue)");
  });

  it("formats fetch failure line", () => {
    expect(formatFlowFetchFailureLine(42, "Fix bug")).toBe(
      "✗ Issue #42: Fix bug (fetch failed)"
    );
  });
});

describe("formatFlowFinalSummary", () => {
  it("renders full summary with per-issue results, counts, duration, and inspect hint", () => {
    const lines = formatFlowFinalSummary({
      flowId: "flow-20261224-020000-abcdef",
      status: "failed",
      stopReason: { kind: "fail-fast-run-failed" },
      executedCount: 2,
      succeededCount: 1,
      failedCount: 1,
      interruptedCount: 0,
      skippedCount: 1,
      fetchFailedCount: 0,
      remainingCount: 2,
      totalDurationMs: 4200,
      persistedRunCount: 2,
      isRunStoreDegraded: false,
      entries: [
        {
          kind: "run-succeeded",
          issueNumber: 1,
          issueTitle: "First",
          durationMs: 1200,
          runId: "20261224-020000-111111",
        },
        {
          kind: "skipped",
          issueNumber: 2,
          issueTitle: "Second",
          reasons: ["closed"],
        },
        {
          kind: "run-failed",
          issueNumber: 3,
          issueTitle: "Third",
          durationMs: 3000,
          runId: "20261224-020001-222222",
        },
      ],
    });

    expect(lines).toContain("Flow ID: flow-20261224-020000-abcdef");
    expect(lines).toContain("Status: failed (stopped on first failure)");
    expect(lines).toContain("Executed: 2 (1 succeeded, 1 failed)");
    expect(lines).toContain("Skipped: 1");
    expect(lines).toContain("Remaining: 2");
    expect(lines).toContain("  ✓ #1 First (1.2s) [20261224-020000-111111]");
    expect(lines).toContain("  – #2 Second (skipped: closed)");
    expect(lines).toContain("  ✗ #3 Third (3.0s) [20261224-020001-222222]");
    expect(lines).toContain("Duration: 4.2s");
    expect(lines).toContain(
      "Inspect with: hopper runs --flow flow-20261224-020000-abcdef"
    );
  });

  it("renders single degradation note instead of inspect hint when Run Store degraded", () => {
    const lines = formatFlowFinalSummary({
      flowId: "flow-20261224-020000-abcdef",
      status: "succeeded",
      stopReason: null,
      executedCount: 1,
      succeededCount: 1,
      failedCount: 0,
      interruptedCount: 0,
      skippedCount: 0,
      fetchFailedCount: 0,
      remainingCount: 0,
      totalDurationMs: 500,
      persistedRunCount: 0,
      isRunStoreDegraded: true,
      entries: [
        {
          kind: "run-succeeded",
          issueNumber: 1,
          issueTitle: "First",
          durationMs: 500,
          runId: null,
        },
      ],
    });

    expect(lines.some((line) => line.startsWith("Inspect with:"))).toBe(false);
    expect(lines).toContain(
      "Note: Run Store persistence was degraded for this Flow; saved Run Store records may be incomplete or unavailable."
    );
  });
});
