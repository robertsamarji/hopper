import { describe, expect, it } from "bun:test";

import {
  createIssueProgressRenderer,
  formatDurationMs,
  formatFailureExcerpt,
  formatFlowFilterWarningReasons,
} from "./issue-progress.ts";
import type { IssueSpinner, IssueSpinnerFactory } from "./issue-progress.ts";
import type { PipelineEvent, RunPipelineResult } from "./pipeline-runner.ts";
import { createSecretRedactor } from "./redaction.ts";

const SAMPLE_ISSUE_CONTEXT = {
  issue: {
    number: 42,
    url: "https://github.com/acme/hopper/issues/42",
    title: "Add live progress renderer",
    state: "OPEN",
    issueType: "Feature",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    labels: ["ready"],
    body: "Body",
    comments: [],
  },
  parent: {
    number: 10,
    url: "https://github.com/acme/hopper/issues/10",
    title: "Parent epic",
    state: "OPEN",
    issueType: "Epic",
    subIssuesSummary: { total: 2 },
    issueDependenciesSummary: { blockedBy: 0 },
    labels: [],
    body: "Parent body",
    comments: [],
  },
};

const createFakeSpinnerFactory = () => {
  const calls: string[] = [];

  const factory: IssueSpinnerFactory = (initialText?: string): IssueSpinner => {
    calls.push(`create:${initialText ?? ""}`);

    return {
      start: (text) => {
        calls.push(`start:${text ?? initialText ?? ""}`);
      },
      stop: () => {
        calls.push("stop");
      },
      update: (text) => {
        calls.push(`update:${text}`);
      },
    };
  };

  return { factory, calls };
};

describe("formatDurationMs", () => {
  it("formats milliseconds, seconds, and minutes cleanly", () => {
    expect(formatDurationMs(0)).toBe("0ms");
    expect(formatDurationMs(450)).toBe("450ms");
    expect(formatDurationMs(1250)).toBe("1.3s");
    expect(formatDurationMs(65_000)).toBe("1m 5s");
  });
});

describe("formatFlowFilterWarningReasons", () => {
  it("combines CLOSED state and all Flow Filter exclusion reasons in plain English", () => {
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
      "Has excluded Issue Type: Epic.",
    ]);
  });

  it("uses singular 'issue' when blocked by 1 open issue", () => {
    const reasons = formatFlowFilterWarningReasons("OPEN", {
      eligible: false,
      reasons: [
        {
          kind: "blocked-issue",
          openBlockerCount: 1,
        },
      ],
    });

    expect(reasons).toEqual([
      "Issue is blocked by 1 open issue (skipBlockedIssues is enabled).",
    ]);
  });

  it("returns empty list for an open eligible issue", () => {
    expect(formatFlowFilterWarningReasons("OPEN", { eligible: true })).toEqual(
      []
    );
  });
});

describe("formatFailureExcerpt", () => {
  it("returns up to 15 tail lines with an omission indicator when truncated", () => {
    const raw = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
      "\n"
    );

    const excerpt = formatFailureExcerpt(raw, 15);

    expect(excerpt).toHaveLength(16);
    expect(excerpt[0]).toBe("... (5 earlier lines omitted)");
    expect(excerpt[1]).toBe("line 6");
    expect(excerpt[15]).toBe("line 20");
  });

  it("returns empty array for blank output", () => {
    expect(formatFailureExcerpt("   \n\n  ")).toEqual([]);
  });
});

describe("createIssueProgressRenderer", () => {
  it("renders start header, structured non-TTY progress, suppresses non-fatal agy stderr, and prints completion footer", () => {
    const lines: string[] = [];

    const renderer = createIssueProgressRenderer({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: false,
    });

    renderer.printStartHeader({
      issueNumber: 42,
      issueTitle: "Add live progress renderer",
      issueUrl: "https://github.com/acme/hopper/issues/42",
      parentNumber: 10,
      parentTitle: "Parent epic",
      pipelineName: "default",
      conversation: "shared",
      runId: "20261223-120000-abcdef",
    });

    const events: PipelineEvent[] = [
      {
        type: "step-started",
        at: "2026-12-23T12:00:00.000Z",
        sequence: 1,
        stepName: "plan",
        visit: 1,
        stepType: "prompt",
        model: "claude-sonnet-4",
        permissions: "plan",
        promptSource: { source: "inline" },
      },
      {
        type: "prompt-summarization-started",
        at: "2026-12-23T12:00:02.000Z",
        sequence: 1,
        stepName: "plan",
        visit: 1,
        model: "gemini-flash",
        mainTurn: {
          conversationId: "conv-1",
          response: "Planned work",
          stderr: "non-fatal agy debug noise",
          durationSeconds: 2,
          numTurns: 1,
        },
      },
      {
        type: "step-finished",
        at: "2026-12-23T12:00:03.000Z",
        sequence: 1,
        stepName: "plan",
        visit: 1,
        stepType: "prompt",
        status: "succeeded",
        durationMs: 3000,
        includedPreamble: true,
        mainTurn: {
          conversationId: "conv-1",
          response: "Planned work",
          stderr: "non-fatal agy debug noise",
          durationSeconds: 2,
          numTurns: 1,
        },
        failure: null,
        summarization: {
          status: "succeeded",
          model: "gemini-flash",
          summary: "Summary",
          stderr: "non-fatal summary stderr",
          durationSeconds: 1,
          numTurns: 1,
        },
      },
      {
        type: "step-started",
        at: "2026-12-23T12:00:03.000Z",
        sequence: 2,
        stepName: "test",
        visit: 1,
        stepType: "command",
        maxRetries: 2,
      },
      {
        type: "command-attempt-started",
        at: "2026-12-23T12:00:03.000Z",
        sequence: 2,
        stepName: "test",
        visit: 1,
        attempt: 1,
        maxAttempts: 3,
        command: "bun test",
      },
      {
        type: "command-attempt-finished",
        at: "2026-12-23T12:00:03.500Z",
        sequence: 2,
        stepName: "test",
        visit: 1,
        attempt: 1,
        durationMs: 500,
        result: {
          ok: false,
          status: "failed",
          command: "bun test",
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "failed test",
        },
      },
      {
        type: "outcome-handler-started",
        at: "2026-12-23T12:00:03.500Z",
        sequence: 2,
        stepName: "test",
        visit: 1,
        attempt: 1,
        branch: "onFail",
        handlerAction: "prompt",
        model: "claude-sonnet-4",
        permissions: "accept-edits",
        promptSource: { source: "inline" },
      },
      {
        type: "outcome-handler-finished",
        at: "2026-12-23T12:00:04.500Z",
        sequence: 2,
        stepName: "test",
        visit: 1,
        attempt: 1,
        branch: "onFail",
        handlerAction: "prompt",
        durationMs: 1000,
        includedPreamble: false,
        result: {
          ok: true,
          conversationId: "conv-1",
          response: "Fixed",
          stderr: "non-fatal handler stderr",
        },
        nextAction: { action: "jump", target: "plan", maxJumps: 2 },
      },
      {
        type: "step-finished",
        at: "2026-12-23T12:00:04.500Z",
        sequence: 2,
        stepName: "test",
        visit: 1,
        stepType: "command",
        status: "succeeded",
        durationMs: 1500,
        attempts: 1,
        transition: {
          action: "jump",
          target: "plan",
          maxJumps: 2,
          branch: "onFail",
        },
      },
    ];

    for (const event of events) {
      renderer.onEvent(event);
    }

    const result: RunPipelineResult = {
      ok: true,
      conversation: "shared",
      sharedConversationId: "conv-1",
      issueContext: SAMPLE_ISSUE_CONTEXT,
      steps: [],
      runContext: [],
    };

    renderer.printCompletionFooter(result, {
      totalDurationMs: 4500,
      runId: "20261223-120000-abcdef",
      isDegraded: false,
    });

    const output = lines.join("\n");

    expect(output).toContain("Issue #42: Add live progress renderer");
    expect(output).toContain("https://github.com/acme/hopper/issues/42");
    expect(output).toContain("Parent: #10");
    expect(output).toContain("Pipeline: default (shared)");
    expect(output).toContain("Run: 20261223-120000-abcdef");
    expect(output).toContain("✓ plan (prompt · claude-sonnet-4, 3.0s)");
    expect(output).toContain("summary (gemini-flash)");
    expect(output).toContain("attempt 1/3");
    expect(output).toContain("onFail (prompt · claude-sonnet-4)");
    expect(output).toContain("jump -> plan");
    expect(output).toContain("Status: succeeded");
    expect(output).toContain(
      "Inspect with: hopper runs show 20261223-120000-abcdef"
    );

    // Non-fatal agy stderr must be suppressed on terminal
    expect(output).not.toContain("non-fatal agy debug noise");
    expect(output).not.toContain("non-fatal summary stderr");
    expect(output).not.toContain("non-fatal handler stderr");
  });

  it("uses live spinner on TTY and freezes completed step lines", () => {
    const lines: string[] = [];
    const { factory, calls } = createFakeSpinnerFactory();

    const renderer = createIssueProgressRenderer({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: true,
      spinner: factory,
    });

    renderer.onEvent({
      type: "step-started",
      at: "2026-12-23T12:00:00.000Z",
      sequence: 1,
      stepName: "build",
      visit: 1,
      stepType: "command",
      maxRetries: 0,
    });

    renderer.onEvent({
      type: "step-finished",
      at: "2026-12-23T12:00:00.250Z",
      sequence: 1,
      stepName: "build",
      visit: 1,
      stepType: "command",
      status: "succeeded",
      durationMs: 250,
      attempts: 1,
      transition: { action: "continue", branch: "onSuccess" },
    });

    expect(calls.some((call) => call.startsWith("start:"))).toBe(true);
    expect(calls).toContain("stop");
    expect(lines).toContain("✓ build (command, 250ms)");
  });

  it("prints redacted failure reason, tail excerpt, and degraded-persistence note on failure", () => {
    const lines: string[] = [];
    const redactor = createSecretRedactor({ literals: ["super-secret-token"] });

    const renderer = createIssueProgressRenderer({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: false,
      redactor,
    });

    const result: RunPipelineResult = {
      ok: false,
      kind: "retry-exhausted",
      stepName: "test",
      attempts: 2,
      maxRetries: 1,
      commandResult: {
        ok: false,
        status: "failed",
        command: "bun test",
        exitCode: 1,
        signal: null,
        stdout: "fallback stdout",
        stderr: "err line 1\nleaked super-secret-token\nerr line 3",
      },
      message: "Command failed with super-secret-token",
      issueContext: SAMPLE_ISSUE_CONTEXT,
      sharedConversationId: null,
      completedSteps: [],
      runContext: [],
    };

    renderer.printCompletionFooter(result, {
      totalDurationMs: 1200,
      runId: null,
      isDegraded: true,
    });

    const output = lines.join("\n");

    expect(output).toContain("Failure: Command failed with [REDACTED]");
    expect(output).toContain("leaked [REDACTED]");
    expect(output).not.toContain("super-secret-token");
    expect(output).toContain("Status: failed");
    expect(output).toContain("Step: test");
    expect(output).toContain("Run Store persistence was degraded");
    expect(output).not.toContain("Inspect with: hopper runs show");
  });

  it("falls back to command stdout when stderr is empty and prioritizes structured agyError detail", () => {
    const cmdLines: string[] = [];

    const cmdRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        cmdLines.push(line);
      },
      isTTY: false,
    });

    cmdRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "command-step-stopped",
        stepName: "lint",
        branch: "onFail",
        attempts: 1,
        commandResult: {
          ok: false,
          status: "failed",
          command: "bun run check",
          exitCode: 1,
          signal: null,
          stdout: "stdout failure line 1\nstdout failure line 2",
          stderr: "   ",
        },
        message: "Lint failed",
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 500, runId: "run-1", isDegraded: false }
    );

    expect(cmdLines.join("\n")).toContain("stdout failure line 2");

    const agyLines: string[] = [];

    const agyRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        agyLines.push(line);
      },
      isTTY: false,
    });

    agyRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "prompt-step-failed",
        stepName: "plan",
        message: "Prompt failed",
        failure: {
          ok: false,
          kind: "agy-error",
          message: "Quota exceeded",
          exitCode: 1,
          status: "ERROR",
          finishedReason: null,
          agyError: {
            short_error: "MODEL_CAPACITY_EXHAUSTED",
            reason: "RESOURCE_EXHAUSTED",
          },
          stdout: "",
          stderr: "verbose debug noise on stderr",
        },
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 800, runId: "run-2", isDegraded: false }
    );

    const agyOutput = agyLines.join("\n");
    expect(agyOutput).toContain("MODEL_CAPACITY_EXHAUSTED");
    expect(agyOutput).not.toContain("verbose debug noise on stderr");
  });
});
