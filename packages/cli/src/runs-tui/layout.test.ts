import { describe, expect, test } from "bun:test";

import type { RunHeader, RunWithSteps } from "../../../core/src/run-store.ts";
import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
} from "../../../core/src/runs-query.ts";
import {
  computeListWindow,
  computeRunsTableColumns,
  formatActiveFiltersSummary,
  formatDetailHeaderContextLines,
  formatDetailHeaderMetaLine,
  formatPipelineStepStrip,
  formatPreviewMetadataLine,
  formatRunDuration,
  formatScopeLabel,
  formatShortLocalTimestamp,
  statusGlyph,
  truncateLine,
  wrapTextLines,
} from "./layout.ts";

describe("computeRunsTableColumns", () => {
  test("renders all 7 columns at >= 80 columns and fits within content width", () => {
    for (const width of [120, 100, 80]) {
      const cols = computeRunsTableColumns(width);

      expect(cols.showStarted).toBe(true);
      expect(cols.showDuration).toBe(true);
      expect(cols.showPipeline).toBe(true);
      expect(cols.repo).toBeGreaterThanOrEqual(12);
      expect(cols.issue).toBeGreaterThanOrEqual(5);
      expect(cols.title).toBeGreaterThanOrEqual(8);
      expect(cols.pipeline).toBeGreaterThanOrEqual(8);
      expect(cols.totalWidth).toBeLessThanOrEqual(width);
    }
  });

  test("shrinks REPO, PIPELINE, and TITLE gracefully between 120 and 80 cols", () => {
    const wide = computeRunsTableColumns(120);
    const compact = computeRunsTableColumns(80);

    expect(compact.repo).toBeLessThan(wide.repo);
    expect(compact.pipeline).toBeLessThan(wide.pipeline);
    expect(compact.title).toBeLessThan(wide.title);
  });

  test("keeps STARTED at terminal widths 72-75 even when inner content width is 68-71", () => {
    for (const terminalWidth of [72, 73, 74, 75]) {
      const innerWidth = terminalWidth - 4;
      const cols = computeRunsTableColumns(innerWidth, terminalWidth);

      expect(cols.showStarted).toBe(true);
      expect(cols.showDuration).toBe(true);
      expect(cols.totalWidth).toBeLessThanOrEqual(innerWidth);
    }
  });

  test("drops STARTED below 72 columns while preserving ST, REPO, ISSUE, TITLE, and DUR", () => {
    const cols = computeRunsTableColumns(71);

    expect(cols.showStarted).toBe(false);
    expect(cols.showDuration).toBe(true);
    expect(cols.repo).toBeGreaterThanOrEqual(10);
    expect(cols.issue).toBeGreaterThanOrEqual(5);
    expect(cols.title).toBeGreaterThanOrEqual(8);
    expect(cols.totalWidth).toBeLessThanOrEqual(71);
  });

  test("drops STARTED then DUR on narrower terminals while preserving ST, REPO, ISSUE, and TITLE", () => {
    const cols = computeRunsTableColumns(58);

    expect(cols.showStarted).toBe(false);
    expect(cols.showDuration).toBe(false);
    expect(cols.repo).toBeGreaterThanOrEqual(10);
    expect(cols.issue).toBeGreaterThanOrEqual(5);
    expect(cols.title).toBeGreaterThanOrEqual(8);
    expect(cols.totalWidth).toBeLessThanOrEqual(58);
  });

  test("still preserves ST, REPO, ISSUE, and TITLE on ultra-narrow terminals", () => {
    const cols = computeRunsTableColumns(42);

    expect(cols.showStarted).toBe(false);
    expect(cols.showDuration).toBe(false);
    expect(cols.repo).toBeGreaterThanOrEqual(8);
    expect(cols.issue).toBeGreaterThanOrEqual(5);
    expect(cols.title).toBeGreaterThanOrEqual(6);
    expect(cols.totalWidth).toBeLessThanOrEqual(42);
  });
});

describe("wrapTextLines", () => {
  test("preserves short lines and empty lines", () => {
    expect(wrapTextLines("hello\n\nworld", 20)).toEqual(["hello", "", "world"]);
  });

  test("soft-wraps long lines at word boundaries within maxWidth", () => {
    const wrapped = wrapTextLines(
      "The quick brown fox jumps over the lazy dog",
      15
    );

    expect(wrapped).toEqual([
      "The quick brown",
      "fox jumps over",
      "the lazy dog",
    ]);

    for (const line of wrapped) {
      expect(line.length).toBeLessThanOrEqual(15);
    }
  });

  test("hard-wraps tokens longer than maxWidth without dropping characters", () => {
    const token = "abcdefghijklmnopqrstuvwxyz";
    const wrapped = wrapTextLines(token, 10);

    expect(wrapped).toEqual(["abcdefghij", "klmnopqrst", "uvwxyz"]);
  });
});

describe("statusGlyph, formatRunDuration, formatShortLocalTimestamp", () => {
  test("maps all four run statuses to expected glyphs", () => {
    expect(statusGlyph("succeeded")).toBe("✓");
    expect(statusGlyph("failed")).toBe("✗");
    expect(statusGlyph("interrupted")).toBe("⊘");
    expect(statusGlyph("running")).toBe("●");
  });

  test("formats durations as 450ms, 45s, 2m08s, or running", () => {
    expect(formatRunDuration(null)).toBe("running");
    expect(formatRunDuration(450)).toBe("450ms");
    expect(formatRunDuration(45_000)).toBe("45s");
    expect(formatRunDuration(128_000)).toBe("2m08s");
  });

  test("formats timestamps in local MM-DD HH:MM format", () => {
    const localDate = new Date(2026, 11, 23, 9, 7, 0);
    const formatted = formatShortLocalTimestamp(localDate.toISOString());

    expect(formatted).toBe("12-23 09:07");
  });
});

describe("formatScopeLabel and formatActiveFiltersSummary", () => {
  test("formats scope labels for all scope modes", () => {
    const currentRepo: ResolvedRunsScope = {
      mode: "current-repo",
      repo: "Acme/Hopper",
      repoKey: "acme/hopper",
    };

    const explicitRepo: ResolvedRunsScope = {
      mode: "repo",
      repo: "Other/Repo",
      repoKey: "other/repo",
    };

    const allScope: ResolvedRunsScope = { mode: "all" };

    const fallbackScope: ResolvedRunsScope = {
      mode: "all-fallback",
      fallbackNotice: "Not inside a GitHub git repository",
    };

    expect(formatScopeLabel(currentRepo)).toBe("repo: Acme/Hopper");
    expect(formatScopeLabel(explicitRepo)).toBe("repo: Other/Repo");
    expect(formatScopeLabel(allScope)).toBe("all repos (--all)");
    expect(formatScopeLabel(fallbackScope)).toBe(
      "all repos (not in a GitHub repo — showing all repositories)"
    );
  });

  test("formats active CLI filters cleanly including flow and trigger", () => {
    const query: ParsedRunsListQuery = {
      scope: { mode: "default" },
      status: "failed",
      issueNumber: 42,
      pipelineName: "implement",
      flowId: "flow-20261224-100000-abc123",
      trigger: "flow",
      limit: 20,
    };

    expect(formatActiveFiltersSummary(query)).toBe(
      "status=failed · issue=#42 · pipeline=implement · flow=flow-20261224-100000-abc123 · trigger=flow · limit=20"
    );

    const emptyQuery: ParsedRunsListQuery = {
      scope: { mode: "default" },
      status: null,
      issueNumber: null,
      pipelineName: null,
      flowId: null,
      trigger: null,
      limit: null,
    };

    expect(formatActiveFiltersSummary(emptyQuery)).toBe("");
  });

  test("formats detail view sticky header line 2 with optional flow ID", () => {
    const baseRun: RunHeader = {
      id: "20261223-101500-abc123",
      repo: "Acme/Hopper",
      repoKey: "acme/hopper",
      projectRoot: "/workspace/hopper",
      pipelineName: "implement",
      conversation: "isolated",
      sharedConversationId: null,
      resumedFromRunId: null,
      resumedFromStep: null,
      workspaceMode: null,
      worktreePath: null,
      baseBranch: null,
      trigger: "issue",
      flowId: null,
      issue: {
        number: 42,
        title: "Interactive TUI",
        url: "https://github.com/Acme/Hopper/issues/42",
        labels: [],
        issueType: null,
        parentNumber: null,
      },
      status: "succeeded",
      startedAt: "2026-12-23T10:15:00.000Z",
      finishedAt: "2026-12-23T10:16:00.000Z",
      durationMs: 60_000,
      humanWaitMs: 0,
      failure: null,
    };

    expect(formatDetailHeaderMetaLine(baseRun)).toBe(
      "pipeline: implement · conv: isolated · duration: 1m00s · started: 2026-12-23T10:15:00.000Z"
    );

    expect(
      formatDetailHeaderMetaLine({
        ...baseRun,
        conversation: "shared",
        sharedConversationId: "conv-1",
        trigger: "flow",
        flowId: "flow-20261224-100000-abc123",
        humanWaitMs: 45_000,
      })
    ).toBe(
      "pipeline: implement · conv: shared (conv-1) · duration: 1m00s (45s wait) · started: 2026-12-23T10:15:00.000Z · flow: flow-20261224-100000-abc123"
    );

    expect(formatDetailHeaderContextLines(baseRun)).toEqual([]);

    const resumedWorktreeLines = formatDetailHeaderContextLines({
      ...baseRun,
      resumedFromRunId: "20261223-100000-prev01",
      resumedFromStep: "ship",
      workspaceMode: "worktree",
      worktreePath: "/state/hopper/worktrees/acme-hopper/issue-42-prev01",
      baseBranch: "main",
    });

    expect(resumedWorktreeLines).toEqual([
      "Resumed from: 20261223-100000-prev01 (step: ship)",
      "Worktree: /state/hopper/worktrees/acme-hopper/issue-42-prev01",
    ]);

    for (const line of resumedWorktreeLines) {
      expect(truncateLine(line, 36).length).toBeLessThanOrEqual(36);
    }
  });
});

const makeHeader = (
  id: string,
  overrides: Partial<RunHeader> = {}
): RunHeader => ({
  id,
  repo: "Acme/Hopper",
  repoKey: "acme/hopper",
  projectRoot: "/workspace/hopper",
  pipelineName: "implement",
  conversation: "isolated",
  sharedConversationId: null,
  resumedFromRunId: null,
  resumedFromStep: null,
  workspaceMode: null,
  worktreePath: null,
  baseBranch: null,
  trigger: "issue",
  flowId: null,
  issue: {
    number: 71,
    title: "Interactive TUI",
    url: "https://github.com/Acme/Hopper/issues/71",
    labels: ["cli"],
    issueType: "Feature",
    parentNumber: 65,
  },
  status: "succeeded",
  startedAt: "2026-12-23T10:15:00.000Z",
  finishedAt: "2026-12-23T10:16:00.000Z",
  durationMs: 60_000,
  humanWaitMs: 0,
  failure: null,
  ...overrides,
});

describe("computeListWindow", () => {
  test("subtracts dynamic banner lines from visible capacity and keeps selected row in view", () => {
    const base = computeListWindow({
      totalRuns: 30,
      selectedIndex: 15,
      terminalHeight: 24,
      scopeBarLines: 3,
      drawerLines: 5,
      footerLines: 1,
    });

    const withNotice = computeListWindow({
      totalRuns: 30,
      selectedIndex: 15,
      terminalHeight: 24,
      scopeBarLines: 4,
      drawerLines: 5,
      footerLines: 1,
    });

    expect(withNotice.visibleCapacity).toBe(base.visibleCapacity - 1);
    expect(withNotice.windowStart).toBeLessThanOrEqual(15);
    expect(withNotice.windowStart + withNotice.visibleCapacity).toBeGreaterThan(
      15
    );
  });
});

describe("preview formatting helpers", () => {
  test("formats preview metadata line with labels, type, and parent when present", () => {
    const header = makeHeader("20261223-101500-abc123");
    const line = formatPreviewMetadataLine(header);

    expect(line).toContain("20261223-101500-abc123");
    expect(line).toContain("conv=isolated");
    expect(line).toContain("labels=cli");
    expect(line).toContain("type=Feature");
    expect(line).toContain("parent=#65");
  });

  test("omits type and parent when absent", () => {
    const header = makeHeader("20261223-101500-abc123", {
      issue: {
        number: 71,
        title: "Interactive TUI",
        url: "https://github.com/Acme/Hopper/issues/71",
        labels: [],
        issueType: null,
        parentNumber: null,
      },
    });

    const line = formatPreviewMetadataLine(header);

    expect(line).toContain("labels=none");
    expect(line).not.toContain("type=");
    expect(line).not.toContain("parent=");
    expect(line).not.toContain("flow=");
  });

  test("appends flow=<flowId> to preview metadata line when run belongs to a Flow", () => {
    const header = makeHeader("20261223-101500-abc123", {
      trigger: "flow",
      flowId: "flow-20261224-100000-abc123",
    });

    const line = formatPreviewMetadataLine(header);

    expect(line).toEndWith(" · flow=flow-20261224-100000-abc123");
  });

  test("appends wait=<dur> to preview metadata line only when humanWaitMs > 0", () => {
    const zeroWait = makeHeader("20261223-101500-abc123", { humanWaitMs: 0 });
    expect(formatPreviewMetadataLine(zeroWait)).not.toContain("wait=");

    const withWait = makeHeader("20261223-101500-abc123", {
      humanWaitMs: 45_000,
    });

    expect(formatPreviewMetadataLine(withWait)).toEndWith(" · wait=45s");
  });

  test("formats pipeline step strip with status glyphs and jump visit numbers", () => {
    const run: RunWithSteps = {
      ...makeHeader("run-1"),
      steps: [
        {
          sequence: 1,
          stepName: "plan",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:10.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: null,
            response: null,
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
        {
          sequence: 2,
          stepName: "test",
          stepType: "command",
          visit: 2,
          status: "failed",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "command",
            maxRetries: 0,
            attempts: [],
            transition: null,
          },
        },
      ],
    };

    expect(formatPipelineStepStrip(run)).toBe("✓ plan → ✗ test (#2)");
  });

  test("formats empty pipeline step strip cleanly", () => {
    const run: RunWithSteps = {
      ...makeHeader("run-empty"),
      steps: [],
    };

    expect(formatPipelineStepStrip(run)).toBe("(no steps recorded)");
  });
});
