import { describe, expect, it } from "bun:test";

import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { RunPipelineSuccess } from "./pipeline-runner.ts";
import { createSecretRedactor } from "./redaction.ts";
import {
  createRunProgressView,
  formatFailureExcerpt,
} from "./run-progress-view.ts";
import type {
  RunProgressSpinner,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";

interface SpinnerCall {
  op: "create" | "start" | "update" | "stop";
  text?: string;
}

const createFakeSpinnerFactory = () => {
  const calls: SpinnerCall[] = [];

  const factory: RunProgressSpinnerFactory = (text?: string) => {
    calls.push({ op: "create", text });

    const spinner: RunProgressSpinner = {
      start: (startText?: string) => {
        calls.push({ op: "start", text: startText });
      },
      update: (updateText: string) => {
        calls.push({ op: "update", text: updateText });
      },
      stop: (stopText?: string) => {
        calls.push({ op: "stop", text: stopText });
      },
    };

    return spinner;
  };

  return { calls, factory };
};

const TEST_ISSUE_CONTEXT: GitHubIssueContext = {
  issue: {
    number: 42,
    url: "https://github.com/acme/hopper/issues/42",
    title: "Fix parser",
    state: "OPEN",
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready"],
    body: "Body",
    comments: [],
  },
  parent: null,
};

const makeSuccessResult = (): RunPipelineSuccess => ({
  ok: true,
  conversation: "isolated",
  issueContext: TEST_ISSUE_CONTEXT,
  steps: [],
  runContext: [],
});

describe("formatFailureExcerpt", () => {
  it("returns empty array for blank input", () => {
    expect(formatFailureExcerpt("")).toEqual([]);
    expect(formatFailureExcerpt("   \n\t\r\n  ")).toEqual([]);
  });

  it("trims leading and trailing blank lines and preserves inner lines", () => {
    expect(formatFailureExcerpt("\n  \nline 1\n\nline 2\n  \n")).toEqual([
      "line 1",
      "",
      "line 2",
    ]);
  });

  it("omits earlier lines beyond maxLines with singular and plural notices", () => {
    expect(formatFailureExcerpt("a\nb\nc", 2)).toEqual([
      "... (1 earlier line omitted)",
      "b",
      "c",
    ]);

    expect(formatFailureExcerpt("a\nb\nc\nd", 2)).toEqual([
      "... (2 earlier lines omitted)",
      "c",
      "d",
    ]);
  });
});

describe("createRunProgressView", () => {
  it("renders issue and flow start headers including parent and degraded run states", () => {
    const issueLines: string[] = [];

    const issueView = createRunProgressView({
      stdout: (line) => {
        issueLines.push(line);
      },
      isTTY: false,
    });

    issueView.renderStartHeader({
      issueNumber: 42,
      issueTitle: "Fix parser",
      issueUrl: "https://github.com/acme/hopper/issues/42",
      parentNumber: 10,
      parentTitle: "Parser epic",
      pipelineName: "work",
      conversation: "shared",
      runId: "run_abc123",
    });

    expect(issueLines).toEqual([
      "Issue #42: Fix parser",
      "https://github.com/acme/hopper/issues/42",
      "Parent: #10: Parser epic",
      "Pipeline: work (shared)",
      "Run: run_abc123",
      "",
    ]);

    const flowLines: string[] = [];

    const flowView = createRunProgressView({
      stdout: (line) => {
        flowLines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 2, total: 5 },
    });

    flowView.renderStartHeader({
      issueNumber: 43,
      issueTitle: "Add tests",
      issueUrl: "https://github.com/acme/hopper/issues/43",
      parentNumber: 10,
      parentTitle: null,
      pipelineName: "work",
      conversation: "isolated",
      runId: null,
    });

    expect(flowLines).toEqual([
      "[2/5] Issue #43: Add tests",
      "https://github.com/acme/hopper/issues/43",
      "Parent: #10",
      "Run: unavailable (Run Store degraded)",
      "",
    ]);
  });

  it("renders non-TTY step, summarization, retry attempt, outcome handler, and jump lines", () => {
    const lines: string[] = [];
    const redactor = createSecretRedactor({ literals: ["ghp_supersecret123"] });

    const view = createRunProgressView({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: false,
      redactor,
    });

    expect(
      view.renderStepStarted({
        stepType: "prompt",
        stepName: "plan",
        visit: 1,
        model: "claude-sonnet-4",
      })
    ).toBe("▸ plan (prompt · claude-sonnet-4)");

    expect(
      view.renderPromptSummarizationStarted({
        stepName: "plan",
        visit: 1,
        model: "claude-haiku-4",
      })
    ).toBe("  ▸ summarizing (claude-haiku-4)");

    view.renderStepFinished({
      stepType: "prompt",
      stepName: "plan",
      visit: 1,
      model: "claude-sonnet-4",
      status: "succeeded",
      durationMs: 2500,
      humanWaitMs: 1000,
      summarization: { status: "succeeded", model: "claude-haiku-4" },
    });

    view.renderStepStarted({
      stepType: "command",
      stepName: "test",
      visit: 2,
    });

    view.renderCommandAttemptStarted({
      stepName: "test",
      visit: 2,
      attempt: 1,
      maxAttempts: 2,
      command: "TOKEN=ghp_supersecret123 bun test",
    });

    view.renderCommandAttemptFinished({
      attempt: 1,
      maxAttempts: 2,
      result: {
        ok: false,
        status: "failed",
        command: "bun test",
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "fail",
      },
      durationMs: 450,
    });

    view.renderOutcomeHandlerStarted({
      handlerAction: "prompt",
      stepName: "test",
      visit: 2,
      branch: "onFail",
      model: "claude-sonnet-4",
    });

    view.renderOutcomeHandlerFinished({
      handlerAction: "prompt",
      branch: "onFail",
      model: "claude-sonnet-4",
      status: "succeeded",
      durationMs: 1200,
      humanWaitMs: 300,
    });

    view.renderStepFinished({
      stepType: "command",
      stepName: "test",
      visit: 2,
      status: "succeeded",
      durationMs: 1650,
      transition: {
        action: "jump",
        target: "plan",
        maxJumps: 3,
        branch: "onSuccess",
      },
    });

    expect(lines).toEqual([
      "▸ plan (prompt · claude-sonnet-4)",
      "  ▸ summarizing (claude-haiku-4)",
      "  ✓ summary (claude-haiku-4)",
      "✓ plan (prompt · claude-sonnet-4, 2.5s, 1.0s wait)",
      "▸ test (visit #2) (command)",
      "  ▸ attempt 1/2: $ TOKEN=[REDACTED] bun test",
      "  ✗ attempt 1/2 (exit 1, 450ms)",
      "  ▸ onFail (prompt · claude-sonnet-4)",
      "  ✓ onFail (prompt · claude-sonnet-4) (1.2s, 300ms wait)",
      "✓ test (visit #2) (command, 1.6s)",
      "  ↳ jump -> plan",
    ]);
  });

  it("omits attempt completion lines for single-attempt commands and formats all command outcomes", () => {
    const lines: string[] = [];

    const view = createRunProgressView({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: false,
    });

    view.renderCommandAttemptStarted({
      stepName: "lint",
      visit: 1,
      attempt: 1,
      maxAttempts: 1,
      command: "bun run check",
    });

    view.renderCommandAttemptFinished({
      attempt: 1,
      maxAttempts: 1,
      result: {
        ok: true,
        status: "succeeded",
        command: "bun run check",
        exitCode: 0,
        stdout: "",
        stderr: "",
      },
      durationMs: 120,
    });

    view.renderCommandAttemptFinished({
      attempt: 1,
      maxAttempts: 3,
      result: {
        ok: false,
        status: "failed",
        command: "bun run check",
        exitCode: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
      },
      durationMs: 200,
    });

    view.renderCommandAttemptFinished({
      attempt: 2,
      maxAttempts: 3,
      result: {
        ok: false,
        status: "timed_out",
        command: "bun run check",
        timeoutSeconds: 30,
        stdout: "",
        stderr: "",
      },
      durationMs: 30_000,
    });

    view.renderCommandAttemptFinished({
      attempt: 3,
      maxAttempts: 3,
      result: {
        ok: false,
        status: "interrupted",
        command: "bun run check",
        stdout: "",
        stderr: "",
      },
      durationMs: 50,
    });

    view.renderOutcomeHandlerStarted({
      handlerAction: "command",
      stepName: "lint",
      visit: 1,
      branch: "onSuccess",
    });

    view.renderOutcomeHandlerFinished({
      handlerAction: "command",
      branch: "onSuccess",
      status: "succeeded",
      durationMs: 80,
    });

    expect(lines).toEqual([
      "  ▸ $ bun run check",
      "  ✗ attempt 1/3 (signal SIGKILL, 200ms)",
      "  ✗ attempt 2/3 (timed out after 30s, 30.0s)",
      "  ⊘ attempt 3/3 (interrupted, 50ms)",
      "  ▸ onSuccess (command)",
      "  ✓ onSuccess (command) (80ms)",
    ]);
  });

  it("renders TTY spinner updates, empty-string pause, resume, and Agent Question headers", () => {
    const lines: string[] = [];
    const { calls, factory } = createFakeSpinnerFactory();
    const redactor = createSecretRedactor({ literals: ["secret_tok"] });

    const view = createRunProgressView({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: true,
      spinner: factory,
      redactor,
    });

    const stepText = view.renderStepStarted({
      stepType: "prompt",
      stepName: "implement",
      visit: 2,
      model: "claude-sonnet-4",
    });

    expect(stepText).toBe("implement (visit #2) (prompt · claude-sonnet-4)...");

    view.pauseSpinner();
    view.renderAgentQuestionAsked({
      target: { kind: "prompt-step" },
      stepName: "implement",
      visit: 2,
      round: 2,
      questionCount: 2,
      precedingContext: "  Found secret_tok in output  ",
    });

    view.resumeSpinner(stepText);
    view.stopSpinner();

    expect(calls).toEqual([
      {
        op: "create",
        text: "implement (visit #2) (prompt · claude-sonnet-4)...",
      },
      {
        op: "start",
        text: "implement (visit #2) (prompt · claude-sonnet-4)...",
      },
      { op: "stop", text: "" },
      {
        op: "create",
        text: "implement (visit #2) (prompt · claude-sonnet-4)...",
      },
      {
        op: "start",
        text: "implement (visit #2) (prompt · claude-sonnet-4)...",
      },
      { op: "stop", text: undefined },
    ]);

    expect(lines).toEqual([
      "Found [REDACTED] in output",
      "? implement (visit #2, round 2): Agent has 2 questions",
    ]);
  });

  it("renders outcome-handler Agent Question headers with attempt and round qualifiers", () => {
    const lines: string[] = [];

    const view = createRunProgressView({
      stdout: (line) => {
        lines.push(line);
      },
      isTTY: false,
    });

    view.renderAgentQuestionAsked({
      target: {
        kind: "outcome-handler",
        attempt: 2,
        maxAttempts: 3,
        branch: "onFail",
      },
      stepName: "verify",
      visit: 1,
      round: 1,
      questionCount: 1,
      precedingContext: null,
    });

    expect(lines).toEqual([
      "? verify › onFail (attempt 2/3): Agent has a question",
    ]);
  });

  it("renders issue and flow completion footers with redacted failure excerpts from AgyTurnFailure.excerpt", () => {
    const issueLines: string[] = [];
    const redactor = createSecretRedactor({ literals: ["secret_key_99"] });

    const issueView = createRunProgressView({
      stdout: (line) => {
        issueLines.push(line);
      },
      isTTY: false,
      redactor,
    });

    issueView.renderCompletionFooter(
      {
        ok: false,
        kind: "prompt-step-failed",
        stepName: "plan",
        message: "Permission denied for secret_key_99",
        failure: {
          ok: false,
          kind: "permission-denied",
          message: "Permission denied",
          exitCode: 0,
          status: "SUCCESS",
          finishedReason: null,
          agyError: null,
          deniedActions: [{ action: "bash", display_name: "Run command" }],
          stdout: "",
          stderr: "",
          excerpt: "Blocked secret_key_99 command",
          activeExecutionMs: 1200,
          humanWaitMs: 0,
        },
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 12_300,
        runId: "run_fail1",
        isDegraded: true,
      }
    );

    expect(issueLines).toEqual([
      "",
      "Failure: Permission denied for [REDACTED]",
      "  | Blocked [REDACTED] command",
      "",
      "Status: failed",
      "Step: plan",
      "Duration: 12.3s",
      "Run ID: run_fail1",
      "Inspect with: hopper runs show run_fail1",
      "Resume with: hopper issue 42 --resume",
      "Note: Run Store persistence was degraded for this Run; saved Run Store records may be incomplete or unavailable.",
    ]);

    const flowLines: string[] = [];

    const flowView = createRunProgressView({
      stdout: (line) => {
        flowLines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 1, total: 2 },
    });

    flowView.renderCompletionFooter(makeSuccessResult(), {
      totalDurationMs: 950,
      runId: "run_ok1",
      isDegraded: false,
    });

    expect(flowLines).toEqual(["", "✓ Run succeeded (950ms) [run_ok1]"]);
  });

  it("renders flow interrupted/failed footers and command or prompt failure excerpts", () => {
    const flowLines: string[] = [];

    const flowView = createRunProgressView({
      stdout: (line) => {
        flowLines.push(line);
      },
      isTTY: false,
      mode: { kind: "flow", index: 1, total: 3 },
    });

    flowView.renderCompletionFooter(
      {
        ok: false,
        kind: "interrupted",
        stepName: "check",
        message: "Interrupted",
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 500,
        runId: null,
        isDegraded: true,
      }
    );

    flowView.renderCompletionFooter(
      {
        ok: false,
        kind: "command-step-stopped",
        stepName: "check",
        branch: "onFail",
        attempts: 1,
        message: "Command failed",
        commandResult: {
          ok: false,
          status: "failed",
          command: "bun test",
          exitCode: 2,
          signal: null,
          stdout: "stdout fallback",
          stderr: "stderr line 1\nstderr line 2",
        },
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 1500,
        runId: "run_cmdfail",
        isDegraded: false,
      }
    );

    expect(flowLines).toEqual([
      "",
      "⊘ Run interrupted (500ms)",
      "",
      "Failure: Command failed",
      "  | stderr line 1",
      "  | stderr line 2",
      "",
      "✗ Run failed at check (1.5s) [run_cmdfail]",
      "Resume with: hopper issue 42 --resume",
    ]);

    const agyErrorLines: string[] = [];

    const agyErrorView = createRunProgressView({
      stdout: (line) => {
        agyErrorLines.push(line);
      },
      isTTY: false,
    });

    agyErrorView.renderCompletionFooter(
      {
        ok: false,
        kind: "outcome-handler-failed",
        stepName: "check",
        branch: "onFail",
        handlerAction: "prompt",
        message: "Prompt handler failed",
        failure: {
          ok: false,
          kind: "agy-error",
          message: "Rate limited",
          exitCode: 1,
          status: "ERROR",
          finishedReason: null,
          agyError: { short_error: "quota exceeded" },
          deniedActions: [],
          stdout: "",
          stderr: "raw stderr",
          excerpt: "quota exceeded",
          activeExecutionMs: 2000,
          humanWaitMs: 0,
        },
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 2000,
        runId: null,
        isDegraded: false,
      }
    );

    expect(agyErrorLines).toEqual([
      "",
      "Failure: Prompt handler failed",
      "  | quota exceeded",
      "",
      "Status: failed",
      "Step: check",
      "Duration: 2.0s",
    ]);
  });

  it("renders copy-pasteable recovery hints for interrupted Runs, pre-step workspace failures, and post-Run worktree hygiene failures", () => {
    const interruptedLines: string[] = [];

    const interruptedView = createRunProgressView({
      stdout: (line) => {
        interruptedLines.push(line);
      },
      isTTY: false,
    });

    interruptedView.renderCompletionFooter(
      {
        ok: false,
        kind: "interrupted",
        stepName: "implement",
        message: "Interrupted by SIGINT",
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 4200,
        runId: "run_int1",
        isDegraded: false,
      }
    );

    expect(interruptedLines).toContain("Resume with: hopper issue 42 --resume");

    const hygieneLines: string[] = [];

    const hygieneView = createRunProgressView({
      stdout: (line) => {
        hygieneLines.push(line);
      },
      isTTY: false,
    });

    hygieneView.renderCompletionFooter(
      {
        ok: false,
        kind: "workspace-failed",
        message: "Worktree hygiene check failed: uncommitted changes.",
        excerpt: " M src/app.ts",
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [
          {
            stepName: "implement",
            type: "prompt",
            conversationId: "conv-1",
            response: "done",
            stderr: "",
            includedPreamble: true,
          },
          {
            stepName: "ship",
            type: "prompt",
            conversationId: "conv-2",
            response: "done",
            stderr: "",
            includedPreamble: false,
          },
        ],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 9100,
        runId: "run_hygiene1",
        isDegraded: false,
      }
    );

    expect(hygieneLines).toContain(
      "Replay final step with: hopper issue 42 --resume --from-step ship"
    );

    const preStepWorkspaceLines: string[] = [];

    const preStepView = createRunProgressView({
      stdout: (line) => {
        preStepWorkspaceLines.push(line);
      },
      isTTY: false,
    });

    preStepView.renderCompletionFooter(
      {
        ok: false,
        kind: "workspace-failed",
        message: "Failed to provision worktree.",
        issueContext: TEST_ISSUE_CONTEXT,
        completedSteps: [],
        runContext: [],
        sharedConversationId: null,
      },
      {
        totalDurationMs: 300,
        runId: "run_prov1",
        isDegraded: false,
      }
    );

    expect(preStepWorkspaceLines).toContain(
      "Resume with: hopper issue 42 --resume"
    );

    const successLines: string[] = [];

    const successView = createRunProgressView({
      stdout: (line) => {
        successLines.push(line);
      },
      isTTY: false,
    });

    successView.renderCompletionFooter(makeSuccessResult(), {
      totalDurationMs: 1000,
      runId: "run_ok2",
      isDegraded: false,
    });

    expect(successLines.join("\n")).not.toContain("--resume");
  });

  it("displays non-empty slashCommands alongside the model for prompt steps and prompt outcome handlers and keeps empty/omitted output identical", () => {
    const nonEmptyLines: string[] = [];

    const nonEmptyView = createRunProgressView({
      stdout: (line) => {
        nonEmptyLines.push(line);
      },
      isTTY: false,
    });

    nonEmptyView.renderStepStarted({
      stepType: "prompt",
      stepName: "browser-verify",
      visit: 1,
      model: "gemini-2.5-pro",
      slashCommands: ["/tdd", "/browser"],
    });
    nonEmptyView.renderStepFinished({
      stepType: "prompt",
      stepName: "browser-verify",
      visit: 1,
      model: "gemini-2.5-pro",
      slashCommands: ["/tdd", "/browser"],
      status: "succeeded",
      durationMs: 1200,
      humanWaitMs: 0,
      summarization: null,
    });
    nonEmptyView.renderOutcomeHandlerStarted({
      handlerAction: "prompt",
      stepName: "web-build",
      visit: 1,
      branch: "onSuccess",
      model: "gemini-2.5-pro",
      slashCommands: ["/browser"],
    });
    nonEmptyView.renderOutcomeHandlerFinished({
      handlerAction: "prompt",
      branch: "onSuccess",
      model: "gemini-2.5-pro",
      slashCommands: ["/browser"],
      status: "succeeded",
      durationMs: 2500,
      humanWaitMs: 0,
    });

    expect(nonEmptyLines).toEqual([
      "▸ browser-verify (prompt · gemini-2.5-pro · /tdd /browser)",
      "✓ browser-verify (prompt · gemini-2.5-pro · /tdd /browser, 1.2s)",
      "  ▸ onSuccess (prompt · gemini-2.5-pro · /browser)",
      "  ✓ onSuccess (prompt · gemini-2.5-pro · /browser) (2.5s)",
    ]);

    const { calls: spinnerCalls, factory } = createFakeSpinnerFactory();
    const ttyLines: string[] = [];

    const ttyView = createRunProgressView({
      stdout: (line) => {
        ttyLines.push(line);
      },
      isTTY: true,
      spinner: factory,
    });

    ttyView.renderStepStarted({
      stepType: "prompt",
      stepName: "browser-verify",
      visit: 1,
      model: "gemini-2.5-pro",
      slashCommands: ["/browser"],
    });
    ttyView.renderOutcomeHandlerStarted({
      handlerAction: "prompt",
      stepName: "web-build",
      visit: 1,
      branch: "onFail",
      model: "gemini-2.5-pro",
      slashCommands: ["/tdd", "/browser"],
    });

    expect(spinnerCalls).toContainEqual({
      op: "start",
      text: "browser-verify (prompt · gemini-2.5-pro · /browser)...",
    });
    expect(spinnerCalls).toContainEqual({
      op: "update",
      text: "web-build: onFail (prompt · gemini-2.5-pro · /tdd /browser)...",
    });

    const omittedLines: string[] = [];
    const emptyLines: string[] = [];

    const omittedView = createRunProgressView({
      stdout: (line) => {
        omittedLines.push(line);
      },
      isTTY: false,
    });

    const emptyView = createRunProgressView({
      stdout: (line) => {
        emptyLines.push(line);
      },
      isTTY: false,
    });

    omittedView.renderStepStarted({
      stepType: "prompt",
      stepName: "plan",
      visit: 1,
      model: "gemini-2.5-pro",
    });
    omittedView.renderStepFinished({
      stepType: "prompt",
      stepName: "plan",
      visit: 1,
      model: "gemini-2.5-pro",
      status: "succeeded",
      durationMs: 1200,
      humanWaitMs: 0,
      summarization: null,
    });
    omittedView.renderOutcomeHandlerStarted({
      handlerAction: "prompt",
      stepName: "test",
      visit: 1,
      branch: "onFail",
      model: "gemini-2.5-pro",
    });
    omittedView.renderOutcomeHandlerFinished({
      handlerAction: "prompt",
      branch: "onFail",
      model: "gemini-2.5-pro",
      status: "succeeded",
      durationMs: 2500,
      humanWaitMs: 0,
    });

    emptyView.renderStepStarted({
      stepType: "prompt",
      stepName: "plan",
      visit: 1,
      model: "gemini-2.5-pro",
      slashCommands: [],
    });
    emptyView.renderStepFinished({
      stepType: "prompt",
      stepName: "plan",
      visit: 1,
      model: "gemini-2.5-pro",
      slashCommands: [],
      status: "succeeded",
      durationMs: 1200,
      humanWaitMs: 0,
      summarization: null,
    });
    emptyView.renderOutcomeHandlerStarted({
      handlerAction: "prompt",
      stepName: "test",
      visit: 1,
      branch: "onFail",
      model: "gemini-2.5-pro",
      slashCommands: [],
    });
    emptyView.renderOutcomeHandlerFinished({
      handlerAction: "prompt",
      branch: "onFail",
      model: "gemini-2.5-pro",
      slashCommands: [],
      status: "succeeded",
      durationMs: 2500,
      humanWaitMs: 0,
    });

    expect(emptyLines).toEqual(omittedLines);
    expect(emptyLines).toEqual([
      "▸ plan (prompt · gemini-2.5-pro)",
      "✓ plan (prompt · gemini-2.5-pro, 1.2s)",
      "  ▸ onFail (prompt · gemini-2.5-pro)",
      "  ✓ onFail (prompt · gemini-2.5-pro) (2.5s)",
    ]);
  });
});
