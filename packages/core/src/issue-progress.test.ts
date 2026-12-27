import { describe, expect, it } from "bun:test";

import {
  createIssueProgressRenderer,
  formatDurationMs,
  formatFailureExcerpt,
  formatFlowFilterBreakdownLabel,
  formatFlowFilterDriftReasons,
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
      stop: (text) => {
        calls.push(
          text === undefined ? "stop" : `stop:${JSON.stringify(text)}`
        );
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
          humanWaitMs: 0,
          activeExecutionMs: 2000,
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
        humanWaitMs: 0,
        activeExecutionMs: 3000,
        includedPreamble: true,
        mainTurn: {
          conversationId: "conv-1",
          response: "Planned work",
          stderr: "non-fatal agy debug noise",
          humanWaitMs: 0,
          activeExecutionMs: 2000,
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
        humanWaitMs: 0,
        activeExecutionMs: 1000,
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
          deniedActions: [],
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

  it("renders flow mode start header with [i/n] prefix and without Pipeline line", () => {
    const lines: string[] = [];

    const renderer = createIssueProgressRenderer({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 2, total: 5 },
    });

    renderer.printStartHeader({
      issueNumber: 42,
      issueTitle: "Add live progress renderer",
      issueUrl: "https://github.com/acme/hopper/issues/42",
      parentNumber: 10,
      parentTitle: "Parent epic",
      pipelineName: "default",
      conversation: "shared",
      runId: "20260501-120000-abcdef",
    });

    expect(lines).toEqual([
      "[2/5] Issue #42: Add live progress renderer",
      "https://github.com/acme/hopper/issues/42",
      "Parent: #10: Parent epic",
      "Run: 20260501-120000-abcdef",
      "",
    ]);
  });

  it("renders concise flow mode completion footers for succeeded, failed, and interrupted runs", () => {
    const redactor = createSecretRedactor({
      literals: ["ghp_secret_1234567890"],
    });

    // 1. Succeeded with runId
    const okLines: string[] = [];

    const okRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        okLines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 1, total: 3 },
    });

    okRenderer.printCompletionFooter(
      {
        ok: true,
        conversation: "isolated",
        issueContext: SAMPLE_ISSUE_CONTEXT,
        steps: [],
        runContext: [],
      },
      { totalDurationMs: 1250, runId: "run-ok-1", isDegraded: false }
    );

    expect(okLines).toEqual(["", "✓ Run succeeded (1.3s) [run-ok-1]"]);

    // 2. Succeeded with null runId and degraded Run Store (no Note: or Inspect with:)
    const degradedLines: string[] = [];

    const degradedRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        degradedLines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 2, total: 3 },
    });

    degradedRenderer.printCompletionFooter(
      {
        ok: true,
        conversation: "isolated",
        issueContext: SAMPLE_ISSUE_CONTEXT,
        steps: [],
        runContext: [],
      },
      { totalDurationMs: 400, runId: null, isDegraded: true }
    );

    expect(degradedLines).toEqual(["", "✓ Run succeeded (400ms)"]);

    // 3. Failed with stepName, redacted failure + excerpt, and concise line
    const failLines: string[] = [];

    const failRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        failLines.push(line);
      },
      isTTY: false,
      redactor,
      mode: { kind: "flow", index: 2, total: 3 },
    });

    failRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "command-step-stopped",
        stepName: "check",
        branch: "onFail",
        attempts: 1,
        commandResult: {
          ok: false,
          status: "failed",
          command: "bun test",
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "token=ghp_secret_1234567890\nAssertion failed",
        },
        message: "Failed using ghp_secret_1234567890",
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 500, runId: "run-fail-2", isDegraded: false }
    );

    const failOutput = failLines.join("\n");
    expect(failOutput).not.toContain("ghp_secret_1234567890");
    expect(failOutput).not.toContain("Status:");
    expect(failOutput).not.toContain("Inspect with:");
    expect(failOutput).not.toContain("Note:");
    expect(failLines).toEqual([
      "",
      "Failure: Failed using [REDACTED]",
      "  | token=[REDACTED]",
      "  | Assertion failed",
      "",
      "✗ Run failed at check (500ms) [run-fail-2]",
    ]);

    // 4. Interrupted
    const intLines: string[] = [];

    const intRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        intLines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 3, total: 3 },
    });

    intRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "interrupted",
        stepName: "plan",
        message: "Interrupted",
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 2000, runId: "run-int-3", isDegraded: false }
    );

    expect(intLines).toEqual(["", "⊘ Run interrupted (2.0s) [run-int-3]"]);
  });

  it("renders permission-denied excerpts using stderr when present and partial response or no excerpt when stderr is empty", () => {
    const redactor = createSecretRedactor({
      literals: ["ghp_secret_partial_token"],
    });

    // 1. Non-empty stderr: shows stderr as the excerpt, not raw JSON stdout.
    const stderrLines: string[] = [];

    const stderrRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        stderrLines.push(line);
      },
      isTTY: false,
      redactor,
    });

    stderrRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "prompt-step-failed",
        stepName: "implement",
        message:
          '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash).',
        failure: {
          ok: false,
          kind: "permission-denied",
          message:
            '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash).',
          exitCode: 0,
          status: "SUCCESS",
          finishedReason: null,
          agyError: null,
          deniedActions: [{ action: "command", display_name: "Bash" }],
          stdout: JSON.stringify({
            conversation_id: "conv-stderr",
            status: "SUCCESS",
            response: "Partial response that should not shadow stderr",
            denied_actions: [{ action: "command", display_name: "Bash" }],
          }),
          stderr: "Permission denied running Bash command",
        },
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 600, runId: "run-perm-stderr", isDegraded: false }
    );

    const stderrOutput = stderrLines.join("\n");
    expect(stderrOutput).toContain(
      "  | Permission denied running Bash command"
    );
    expect(stderrOutput).not.toContain('"conversation_id"');
    expect(stderrOutput).not.toContain(
      "Partial response that should not shadow"
    );

    // 2. Empty stderr + non-empty partial response in JSON stdout (sub-agent soft-deny):
    // extracts and redacts partial response without dumping raw JSON.
    const partialLines: string[] = [];

    const partialRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        partialLines.push(line);
      },
      isTTY: false,
      redactor,
      mode: { kind: "flow", index: 1, total: 2 },
    });

    partialRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "prompt-step-failed",
        stepName: "implement",
        message:
          '`agy` prompt turn denied actions under `permissions: "auto"`: command (Bash).',
        failure: {
          ok: false,
          kind: "permission-denied",
          message:
            '`agy` prompt turn denied actions under `permissions: "auto"`: command (Bash).',
          exitCode: 0,
          status: "SUCCESS",
          finishedReason: null,
          agyError: null,
          deniedActions: [{ action: "command", display_name: "Bash" }],
          stdout: JSON.stringify({
            conversation_id: "conv-subagent",
            status: "SUCCESS",
            response:
              "Delegated work started with ghp_secret_partial_token\nWaiting on sub-agent",
            denied_actions: [{ action: "command", display_name: "Bash" }],
          }),
          stderr: "   ",
        },
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 700, runId: "run-perm-partial", isDegraded: false }
    );

    const partialOutput = partialLines.join("\n");
    expect(partialOutput).toContain(
      "  | Delegated work started with [REDACTED]"
    );
    expect(partialOutput).toContain("  | Waiting on sub-agent");
    expect(partialOutput).not.toContain("ghp_secret_partial_token");
    expect(partialOutput).not.toContain('"conversation_id"');
    expect(partialOutput).not.toContain('"denied_actions"');

    // 3. Empty stderr + empty response in JSON stdout: omits excerpt block cleanly.
    const emptyLines: string[] = [];

    const emptyRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        emptyLines.push(line);
      },
      isTTY: false,
    });

    emptyRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "prompt-step-failed",
        stepName: "implement",
        message:
          '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash).',
        failure: {
          ok: false,
          kind: "permission-denied",
          message:
            '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash).',
          exitCode: 0,
          status: "SUCCESS",
          finishedReason: null,
          agyError: null,
          deniedActions: [{ action: "command", display_name: "Bash" }],
          stdout: JSON.stringify({
            conversation_id: "conv-empty",
            status: "SUCCESS",
            response: "   ",
            denied_actions: [{ action: "command", display_name: "Bash" }],
          }),
          stderr: "",
        },
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 400, runId: "run-perm-empty", isDegraded: false }
    );

    const emptyOutput = emptyLines.join("\n");
    expect(emptyOutput).toContain("Failure: `agy` prompt turn denied actions");
    expect(emptyOutput).not.toContain("  | ");
    expect(emptyOutput).not.toContain('"conversation_id"');

    // 4. Empty stderr + plain-text ACP stdout (non-JSON): falls back cleanly to plain redacted text.
    const acpPlainLines: string[] = [];

    const acpPlainRenderer = createIssueProgressRenderer({
      stdout: (line) => {
        acpPlainLines.push(line);
      },
      isTTY: false,
      redactor,
    });

    acpPlainRenderer.printCompletionFooter(
      {
        ok: false,
        kind: "prompt-step-failed",
        stepName: "implement",
        message:
          '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash).',
        failure: {
          ok: false,
          kind: "permission-denied",
          message:
            '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash).',
          exitCode: 0,
          status: null,
          finishedReason: "end_turn",
          agyError: null,
          deniedActions: [{ action: "command", display_name: "Bash" }],
          stdout:
            "I tried to run tests with ghp_secret_partial_token\nShell command was rejected.",
          stderr: "",
        },
        issueContext: SAMPLE_ISSUE_CONTEXT,
        sharedConversationId: null,
        completedSteps: [],
        runContext: [],
      },
      { totalDurationMs: 450, runId: "run-perm-acp-plain", isDegraded: false }
    );

    const acpPlainOutput = acpPlainLines.join("\n");
    expect(acpPlainOutput).toContain(
      "  | I tried to run tests with [REDACTED]"
    );
    expect(acpPlainOutput).toContain("  | Shell command was rejected.");
    expect(acpPlainOutput).not.toContain("ghp_secret_partial_token");
  });

  it('pauses active spinner with stop(""), prints redacted buffered context above composable prompt Step headers, restores spinner text, and appends wait duration', () => {
    const lines: string[] = [];
    const { factory, calls } = createFakeSpinnerFactory();

    const redactor = createSecretRedactor({
      literals: ["ghp_secret_context_token"],
    });

    const renderer = createIssueProgressRenderer({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: true,
      spinner: factory,
      redactor,
    });

    renderer.onEvent({
      type: "step-started",
      at: "2026-12-23T12:00:00.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
    });

    // Round 1 (visit 1, 2 questions) with redacted buffered context.
    renderer.onEvent({
      type: "agent-question-asked",
      at: "2026-12-23T12:00:03.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      attended: true,
      round: {
        round: 1,
        askedAt: "2026-12-23T12:00:03.000Z",
        precedingContext: {
          text: "\nChecked config with ghp_secret_context_token.\n",
          truncated: false,
          omittedChars: 0,
        },
        outcome: "waiting",
        questions: [
          {
            prompt: "Which storage?",
            selectionMode: "single",
            options: ["SQLite", "Postgres"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
          {
            prompt: "Add tests?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    expect(calls).toEqual([
      "create:implement (prompt · claude-sonnet-4)...",
      "start:implement (prompt · claude-sonnet-4)...",
      'stop:""',
    ]);
    expect(lines).toEqual([
      "Checked config with [REDACTED].",
      "? implement: Agent has 2 questions",
    ]);

    // Submission restores active prompt step spinner text immediately.
    renderer.onEvent({
      type: "agent-question-resolved",
      at: "2026-12-23T12:00:33.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      round: {
        round: 1,
        askedAt: "2026-12-23T12:00:03.000Z",
        resolvedAt: "2026-12-23T12:00:33.000Z",
        waitMs: 30_000,
        precedingContext: null,
        outcome: "answered",
        questions: [],
      },
    });

    expect(calls.slice(-2)).toEqual([
      "create:implement (prompt · claude-sonnet-4)...",
      "start:implement (prompt · claude-sonnet-4)...",
    ]);

    // Round 2 on same visit (whitespace-only context omitted, round 2 shown).
    renderer.onEvent({
      type: "agent-question-asked",
      at: "2026-12-23T12:00:35.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      attended: true,
      round: {
        round: 2,
        askedAt: "2026-12-23T12:00:35.000Z",
        precedingContext: {
          text: "   \n  ",
          truncated: false,
          omittedChars: 0,
        },
        outcome: "waiting",
        questions: [
          {
            prompt: "Confirm migration?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    expect(lines.at(-1)).toBe("? implement (round 2): Agent has a question");

    // Declined round also restores spinner text.
    renderer.onEvent({
      type: "agent-question-resolved",
      at: "2026-12-23T12:00:50.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      round: {
        round: 2,
        askedAt: "2026-12-23T12:00:35.000Z",
        resolvedAt: "2026-12-23T12:00:50.000Z",
        waitMs: 15_000,
        precedingContext: null,
        outcome: "declined",
        questions: [],
      },
    });

    renderer.onEvent({
      type: "step-finished",
      at: "2026-12-23T12:00:53.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      stepType: "prompt",
      status: "succeeded",
      durationMs: 53_000,
      humanWaitMs: 45_000,
      activeExecutionMs: 8000,
      includedPreamble: true,
      mainTurn: {
        conversationId: "conv-1",
        response: "Implemented",
        stderr: "",
        humanWaitMs: 45_000,
        activeExecutionMs: 8000,
      },
      failure: null,
      summarization: null,
    });

    expect(lines.at(-1)).toBe(
      "✓ implement (prompt · claude-sonnet-4, 53.0s, 45.0s wait)"
    );
    expect(calls.at(-1)).toBe("stop");
  });

  it("renders revisited prompt Step headers, prompt Outcome Handler headers across retries, restores handler spinner text, and omits wait when humanWaitMs === 0", () => {
    const lines: string[] = [];
    const { factory, calls } = createFakeSpinnerFactory();

    const renderer = createIssueProgressRenderer({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: true,
      spinner: factory,
    });

    // Revisited prompt step (visit #2, round 2)
    renderer.onEvent({
      type: "step-started",
      at: "2026-12-23T12:00:00.000Z",
      sequence: 3,
      stepName: "implement",
      visit: 2,
      stepType: "prompt",
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
    });

    renderer.onEvent({
      type: "agent-question-asked",
      at: "2026-12-23T12:00:01.000Z",
      sequence: 3,
      stepName: "implement",
      visit: 2,
      target: { kind: "prompt-step" },
      attended: true,
      round: {
        round: 2,
        askedAt: "2026-12-23T12:00:01.000Z",
        precedingContext: null,
        outcome: "waiting",
        questions: [
          {
            prompt: "Keep old API?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    expect(lines).toContain(
      "? implement (visit #2, round 2): Agent has a question"
    );

    // Interrupted resolution must NOT restart the spinner.
    const callsBeforeInterrupt = calls.length;

    renderer.onEvent({
      type: "agent-question-resolved",
      at: "2026-12-23T12:00:02.000Z",
      sequence: 3,
      stepName: "implement",
      visit: 2,
      target: { kind: "prompt-step" },
      round: {
        round: 2,
        askedAt: "2026-12-23T12:00:01.000Z",
        resolvedAt: "2026-12-23T12:00:02.000Z",
        waitMs: 1000,
        precedingContext: null,
        outcome: "interrupted",
        questions: [],
      },
    });

    expect(calls).toHaveLength(callsBeforeInterrupt);

    // Prompt Outcome Handler with maxAttempts === 1, visit === 1, round === 1
    renderer.onEvent({
      type: "step-started",
      at: "2026-12-23T12:01:00.000Z",
      sequence: 4,
      stepName: "test",
      visit: 1,
      stepType: "command",
      maxRetries: 0,
    });

    renderer.onEvent({
      type: "outcome-handler-started",
      at: "2026-12-23T12:01:01.000Z",
      sequence: 4,
      stepName: "test",
      visit: 1,
      attempt: 1,
      branch: "onFail",
      handlerAction: "prompt",
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
    });

    renderer.onEvent({
      type: "agent-question-asked",
      at: "2026-12-23T12:01:02.000Z",
      sequence: 4,
      stepName: "test",
      visit: 1,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 1,
        maxAttempts: 1,
      },
      attended: true,
      round: {
        round: 1,
        askedAt: "2026-12-23T12:01:02.000Z",
        precedingContext: null,
        outcome: "waiting",
        questions: [
          {
            prompt: "Update snapshot?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    expect(lines.at(-1)).toBe("? test › onFail: Agent has a question");
    expect(calls.at(-1)).toBe('stop:""');

    renderer.onEvent({
      type: "agent-question-resolved",
      at: "2026-12-23T12:01:47.000Z",
      sequence: 4,
      stepName: "test",
      visit: 1,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 1,
        maxAttempts: 1,
      },
      round: {
        round: 1,
        askedAt: "2026-12-23T12:01:02.000Z",
        resolvedAt: "2026-12-23T12:01:47.000Z",
        waitMs: 45_000,
        precedingContext: null,
        outcome: "answered",
        questions: [],
      },
    });

    expect(calls.slice(-2)).toEqual([
      "create:test: onFail (prompt · claude-sonnet-4)...",
      "start:test: onFail (prompt · claude-sonnet-4)...",
    ]);

    renderer.onEvent({
      type: "outcome-handler-finished",
      at: "2026-12-23T12:01:54.000Z",
      sequence: 4,
      stepName: "test",
      visit: 1,
      attempt: 1,
      branch: "onFail",
      handlerAction: "prompt",
      durationMs: 53_000,
      humanWaitMs: 45_000,
      activeExecutionMs: 8000,
      includedPreamble: false,
      result: {
        ok: true,
        conversationId: "conv-1",
        response: "Fixed",
        stderr: "",
      },
      nextAction: { action: "continue" },
    });

    expect(lines.at(-1)).toBe(
      "  ✓ onFail (prompt · claude-sonnet-4) (53.0s, 45.0s wait)"
    );

    // Revisited prompt Outcome Handler with attempt 2/3, round 2, and zero-wait completion
    renderer.onEvent({
      type: "step-started",
      at: "2026-12-23T12:02:00.000Z",
      sequence: 5,
      stepName: "test",
      visit: 2,
      stepType: "command",
      maxRetries: 2,
    });

    renderer.onEvent({
      type: "outcome-handler-started",
      at: "2026-12-23T12:02:01.000Z",
      sequence: 5,
      stepName: "test",
      visit: 2,
      attempt: 2,
      branch: "onFail",
      handlerAction: "prompt",
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
    });

    renderer.onEvent({
      type: "agent-question-asked",
      at: "2026-12-23T12:02:02.000Z",
      sequence: 5,
      stepName: "test",
      visit: 2,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 2,
        maxAttempts: 3,
      },
      attended: true,
      round: {
        round: 2,
        askedAt: "2026-12-23T12:02:02.000Z",
        precedingContext: null,
        outcome: "waiting",
        questions: [
          {
            prompt: "Retry with verbose logs?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    expect(lines.at(-1)).toBe(
      "? test (visit #2) › onFail (attempt 2/3, round 2): Agent has a question"
    );

    renderer.onEvent({
      type: "outcome-handler-finished",
      at: "2026-12-23T12:02:05.000Z",
      sequence: 5,
      stepName: "test",
      visit: 2,
      attempt: 2,
      branch: "onFail",
      handlerAction: "prompt",
      durationMs: 4000,
      humanWaitMs: 0,
      activeExecutionMs: 4000,
      includedPreamble: false,
      result: {
        ok: true,
        conversationId: "conv-1",
        response: "Fixed",
        stderr: "",
      },
      nextAction: { action: "continue" },
    });

    expect(lines.at(-1)).toBe("  ✓ onFail (prompt · claude-sonnet-4) (4.0s)");
  });

  it("stays quiet behind the spinner when 0 questions occur and ignores unattended question events", () => {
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
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet-4",
      permissions: "plan",
      promptSource: { source: "inline" },
    });

    // Unattended question event must not stop spinner with "" or print header/context.
    renderer.onEvent({
      type: "agent-question-asked",
      at: "2026-12-23T12:00:01.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      target: { kind: "prompt-step" },
      attended: false,
      round: {
        round: 1,
        askedAt: "2026-12-23T12:00:01.000Z",
        precedingContext: {
          text: "Should stay quiet",
          truncated: false,
          omittedChars: 0,
        },
        outcome: "waiting",
        questions: [
          {
            prompt: "Unattended?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    expect(lines).toEqual([]);
    expect(calls).not.toContain('stop:""');

    renderer.onEvent({
      type: "step-finished",
      at: "2026-12-23T12:00:05.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      status: "succeeded",
      durationMs: 5000,
      humanWaitMs: 0,
      activeExecutionMs: 5000,
      includedPreamble: true,
      mainTurn: {
        conversationId: "conv-1",
        response: "Done",
        stderr: "",
        humanWaitMs: 0,
        activeExecutionMs: 5000,
      },
      failure: null,
      summarization: null,
    });

    expect(lines).toEqual(["✓ plan (prompt · claude-sonnet-4, 5.0s)"]);
  });
});

describe("FlowFilterExclusionReason UI formatters", () => {
  it("formats compact inline drift reasons for hopper flow", () => {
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
      "excluded Issue Type: Epic",
    ]);
  });

  it("formats pluralized --dry-run breakdown labels for every exclusion kind", () => {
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
    expect(formatFlowFilterBreakdownLabel("excluded-issue-type", 1)).toBe(
      "excluded Issue Type"
    );
    expect(formatFlowFilterBreakdownLabel("excluded-issue-type", 2)).toBe(
      "excluded Issue Types"
    );
  });
});
