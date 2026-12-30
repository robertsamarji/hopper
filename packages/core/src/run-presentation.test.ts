import { describe, expect, test } from "bun:test";

import {
  commandOutcomeToRunStatus,
  formatAgentQuestionAnswer,
  formatAgentQuestionRoundsLines,
  formatCommandOutcomeBadge,
  formatCommandTransition,
  formatDurationMs,
  formatDurationWithActiveWait,
  formatDurationWithWait,
  formatLocalTimestamp,
  formatNextAction,
  formatOptionalDurationMs,
  formatPromptFailureDetails,
  formatPromptSource,
  formatRunShowDocument,
  formatRunsTable,
  formatTruncationBanner,
  hasCapturedContent,
  presentRunDetail,
  shouldUseAnsiColor,
} from "./run-presentation.ts";
import type { CapturedText, RunHeader, RunWithSteps } from "./run-store.ts";

const hasAnsiEscape = (text: string): boolean => text.includes("\u001B[");

const captured = (
  text: string,
  truncated = false,
  omittedChars = 0
): CapturedText => ({
  text,
  truncated,
  omittedChars,
});

const makeRunHeader = (overrides: Partial<RunHeader> = {}): RunHeader => ({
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
    title: "Add runs CLI",
    url: "https://github.com/Acme/Hopper/issues/42",
    labels: ["ready-for-agent", "cli"],
    issueType: "Feature",
    parentNumber: 10,
  },
  status: "succeeded",
  startedAt: "2026-12-23T10:15:00.000Z",
  finishedAt: "2026-12-23T10:16:05.000Z",
  durationMs: 65_000,
  humanWaitMs: 0,
  failure: null,
  ...overrides,
});

describe("unified duration policy", () => {
  test("formats standard durations across ms, seconds, minutes, and boundary rounding", () => {
    expect(formatDurationMs(0)).toBe("0ms");
    expect(formatDurationMs(-50)).toBe("0ms");
    expect(formatDurationMs(450)).toBe("450ms");
    expect(formatDurationMs(1250)).toBe("1.3s");
    expect(formatDurationMs(59_940)).toBe("59.9s");
    expect(formatDurationMs(65_000)).toBe("1m 5s");
    expect(formatDurationMs(119_600)).toBe("2m 0s");
  });

  test("formats compact durations across ms, seconds, minutes, and zero-padded seconds", () => {
    expect(formatDurationMs(0, "compact")).toBe("0ms");
    expect(formatDurationMs(-10, "compact")).toBe("0ms");
    expect(formatDurationMs(450, "compact")).toBe("450ms");
    expect(formatDurationMs(45_000, "compact")).toBe("45s");
    expect(formatDurationMs(45_400, "compact")).toBe("45s");
    expect(formatDurationMs(45_600, "compact")).toBe("46s");
    expect(formatDurationMs(60_000, "compact")).toBe("1m00s");
    expect(formatDurationMs(128_000, "compact")).toBe("2m08s");
  });

  test("formats nullable durations with configurable null labels", () => {
    expect(formatOptionalDurationMs(null)).toBe("-");
    expect(formatOptionalDurationMs(null, { nullLabel: "-" })).toBe("-");
    expect(formatOptionalDurationMs(null, { nullLabel: "running" })).toBe(
      "running"
    );
    expect(formatOptionalDurationMs(1250, { style: "standard" })).toBe("1.3s");
    expect(formatOptionalDurationMs(128_000, { style: "compact" })).toBe(
      "2m08s"
    );
  });

  test("formats wall duration with wait breakdown only when humanWaitMs > 0", () => {
    expect(formatDurationWithWait(53_000, 0)).toBe("53.0s");
    expect(formatDurationWithWait(53_000, 45_000)).toBe("53.0s (45.0s wait)");
    expect(
      formatDurationWithWait(128_000, 45_000, {
        style: "compact",
        nullLabel: "running",
      })
    ).toBe("2m08s (45s wait)");
    expect(
      formatDurationWithWait(null, 12_000, {
        style: "compact",
        nullLabel: "running",
      })
    ).toBe("running (12s wait)");
  });

  test("formats active and wait breakdown only when humanWaitMs > 0", () => {
    expect(formatDurationWithActiveWait(53_000, 53_000, 0)).toBe("53.0s");
    expect(formatDurationWithActiveWait(53_000, 8000, 45_000)).toBe(
      "53.0s (8.0s active, 45.0s wait)"
    );
    expect(
      formatDurationWithActiveWait(null, null, 15_000, {
        style: "compact",
        nullLabel: "running",
      })
    ).toBe("running (running active, 15s wait)");
  });
});

describe("shared leaf formatters", () => {
  test("detects captured content and formats head/tail truncation banners", () => {
    expect(hasCapturedContent(null)).toBe(false);
    expect(hasCapturedContent(captured(""))).toBe(false);
    expect(hasCapturedContent(captured("ok"))).toBe(true);
    expect(hasCapturedContent(captured("", true, 12))).toBe(true);

    expect(formatTruncationBanner(captured("x", true, 120), "head")).toBe(
      "[truncated: showing first 64 KiB; 120 chars omitted from end]"
    );
    expect(formatTruncationBanner(captured("x", true, 45), "tail")).toBe(
      "[truncated: showing last 64 KiB; 45 chars omitted from start]"
    );
  });

  test("formats prompt source, command badges/status, next actions, transitions, failure details, and agent question answers", () => {
    expect(formatPromptSource({ source: "inline" })).toBe("inline");
    expect(formatPromptSource({ source: "file", path: "prompts/a.md" })).toBe(
      "file:prompts/a.md"
    );

    expect(formatCommandOutcomeBadge({ status: "running" })).toBe("running");
    expect(
      formatCommandOutcomeBadge({
        status: "succeeded",
        exitCode: 0,
        stdout: captured(""),
        stderr: captured(""),
      })
    ).toBe("exit=0");
    expect(
      formatCommandOutcomeBadge({
        status: "failed",
        exitCode: 2,
        signal: "SIGTERM",
        stdout: captured(""),
        stderr: captured(""),
      })
    ).toBe("signal=SIGTERM, exit=2");
    expect(
      commandOutcomeToRunStatus({
        status: "timed_out",
        timeoutSeconds: 10,
        stdout: captured(""),
        stderr: captured(""),
      })
    ).toBe("failed");

    expect(formatNextAction({ action: "continue" })).toBe("continue");
    expect(formatNextAction({ action: "retry", maxRetries: 2 })).toBe("retry");
    expect(
      formatNextAction({ action: "jump", target: "plan", maxJumps: 1 })
    ).toBe("jump -> plan");
    expect(formatNextAction({ action: "stop", outcome: "fail" })).toBe(
      "stop (fail)"
    );

    expect(
      formatCommandTransition({
        action: "retry-exhausted",
        maxRetries: 3,
      })
    ).toBe("retry-exhausted (maxRetries=3)");
    expect(
      formatCommandTransition({
        action: "jump-limit-exceeded",
        target: "plan",
        branch: "onFail",
        maxJumps: 2,
      })
    ).toBe("jump-limit-exceeded -> plan (onFail, maxJumps=2)");
    expect(
      formatCommandTransition({
        action: "invalid-jump-target",
        target: "missing",
        branch: "onFail",
      })
    ).toBe("invalid-jump-target -> missing (onFail)");
    expect(formatCommandTransition({ action: "interrupted" })).toBe(
      "interrupted"
    );

    expect(
      formatPromptFailureDetails({
        kind: "agy-error",
        message: "boom",
        exitCode: 1,
        status: "ERROR",
        finishedReason: "ABORTED",
        agyError: { short_error: "QUOTA" },
        deniedActions: [{ action: "command", display_name: "Bash" }],
        stdout: captured(""),
        stderr: captured(""),
      })
    ).toEqual([
      "exit=1",
      "status=ERROR",
      "reason=ABORTED",
      "agy=QUOTA",
      "denied=command (Bash)",
    ]);

    expect(formatAgentQuestionAnswer({ status: "skipped" })).toBe("(skipped)");
    expect(formatAgentQuestionAnswer({ status: "unanswered" })).toBe(
      "(unanswered)"
    );
    expect(
      formatAgentQuestionAnswer({
        status: "answered",
        selectedOptions: [],
        otherText: null,
      })
    ).toBe("(none)");
    expect(
      formatAgentQuestionAnswer({
        status: "answered",
        selectedOptions: ["A"],
        otherText: "Custom",
      })
    ).toBe("A, Other: Custom");

    const compactLines = formatAgentQuestionRoundsLines(
      [
        {
          round: 1,
          askedAt: "2026-12-23T10:15:00.000Z",
          resolvedAt: "2026-12-23T10:17:08.000Z",
          waitMs: 128_000,
          precedingContext: null,
          outcome: "answered",
          questions: [
            {
              prompt: "Proceed?",
              selectionMode: "single",
              options: ["Yes"],
              allowOther: false,
              answer: {
                status: "answered",
                selectedOptions: ["Yes"],
                otherText: null,
              },
            },
          ],
        },
      ],
      { formatDuration: (ms) => formatDurationMs(ms, "compact") }
    );

    expect(compactLines[0]).toBe("Round 1 (answered, 2m08s wait):");
  });
});

describe("presentRunDetail", () => {
  test("surfaces non-empty summarization.stderr and omits empty summarization.stderr", () => {
    const run: RunWithSteps = {
      ...makeRunHeader(),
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
            model: "claude-sonnet-4",
            permissions: "plan",
            promptSource: { source: "file", path: "prompts/plan.md" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-1",
            response: captured("Detailed plan"),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: {
              status: "succeeded",
              model: "gemini-3-flash",
              startedAt: "2026-12-23T10:15:08.000Z",
              finishedAt: "2026-12-23T10:15:10.000Z",
              summary: captured("Concise summary\nline 2"),
              stderr: captured("summarizer warning", true, 12),
              durationSeconds: 2,
              numTurns: 1,
            },
          },
        },
        {
          sequence: 2,
          stepName: "implement",
          stepType: "prompt",
          visit: 1,
          status: "running",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: null,
          durationMs: null,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: false,
            conversationId: null,
            response: null,
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: null,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
        {
          sequence: 3,
          stepName: "verify",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:20.000Z",
          finishedAt: "2026-12-23T10:15:25.000Z",
          durationMs: 5000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: false,
            conversationId: "conv-3",
            response: captured("Verified"),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 5000,
            agentQuestions: [],
            failure: null,
            summarization: {
              status: "succeeded",
              model: "gemini-3-flash",
              startedAt: "2026-12-23T10:15:24.000Z",
              finishedAt: "2026-12-23T10:15:25.000Z",
              summary: captured("Clean summary"),
              stderr: captured(""),
              durationSeconds: 1,
              numTurns: 1,
            },
          },
        },
      ],
    };

    const presented = presentRunDetail(run);
    expect(presented.steps).toHaveLength(3);

    const [step1, step2, step3] = presented.steps;
    expect(step1?.nodeId).toBe("step:1");
    expect(step1?.detail.stepType).toBe("prompt");

    if (step1?.detail.stepType === "prompt") {
      expect(step1.detail.summarization?.status).toBe("succeeded");

      if (step1.detail.summarization?.status === "succeeded") {
        expect(step1.detail.summarization.summary.lineCount).toBe(2);
        expect(step1.detail.summarization.stderr).not.toBeNull();
        expect(step1.detail.summarization.stderr?.nodeId).toBe(
          "step:1:summarization-stderr"
        );
        expect(step1.detail.summarization.stderr?.captured.text).toBe(
          "summarizer warning"
        );
        expect(step1.detail.summarization.stderr?.truncationBanner).toBe(
          "[truncated: showing last 64 KiB; 12 chars omitted from start]"
        );
      }
    }

    expect(step2?.detail.stepType).toBe("prompt");

    if (step2?.detail.stepType === "prompt") {
      expect(step2.detail.response).toEqual({
        kind: "in-progress",
        nodeId: "step:2:in-progress",
      });
    }

    expect(step3?.detail.stepType).toBe("prompt");

    if (step3?.detail.stepType === "prompt") {
      expect(step3.detail.summarization?.status).toBe("succeeded");

      if (step3.detail.summarization?.status === "succeeded") {
        expect(step3.detail.summarization.stderr).toBeNull();
      }
    }

    const doc = formatRunShowDocument(run, { useColor: false });
    expect(doc).toContain("  Summarization Stderr:");
    expect(doc).toContain(
      "    [truncated: showing last 64 KiB; 12 chars omitted from start]"
    );
    expect(doc).toContain("    summarizer warning");
    const step3Doc = doc.slice(doc.indexOf("Step: verify"));
    expect(step3Doc).not.toContain("Summarization Stderr:");
  });

  test("marks preserved main-turn responses on failed or interrupted summarizations and classifies Agent Questions severity", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({ status: "interrupted" }),
      steps: [
        {
          sequence: 1,
          stepName: "plan",
          stepType: "prompt",
          visit: 1,
          status: "interrupted",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 20_000,
          detail: {
            stepType: "prompt",
            model: "gemini-3-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-1",
            response: captured("Preserved main turn"),
            stderr: null,
            humanWaitMs: 5000,
            activeExecutionMs: 15_000,
            agentQuestions: [
              {
                round: 1,
                askedAt: "2026-12-23T10:15:05.000Z",
                resolvedAt: "2026-12-23T10:15:10.000Z",
                waitMs: 5000,
                precedingContext: null,
                outcome: "interrupted",
                questions: [
                  {
                    prompt: "Continue?",
                    selectionMode: "single",
                    options: ["Yes", "No"],
                    allowOther: false,
                    answer: { status: "unanswered" },
                  },
                ],
              },
            ],
            failure: null,
            summarization: {
              status: "interrupted",
              model: "gemini-3-flash",
              startedAt: "2026-12-23T10:15:18.000Z",
              finishedAt: "2026-12-23T10:15:20.000Z",
              failure: {
                kind: "interrupted",
                message: "Cancelled by user",
                exitCode: null,
                status: null,
                finishedReason: "cancelled",
                agyError: null,
                deniedActions: [],
                stdout: captured(""),
                stderr: captured(""),
              },
            },
          },
        },
      ],
    };

    const presented = presentRunDetail(run);
    const [step] = presented.steps;

    expect(step?.detail.stepType).toBe("prompt");

    if (step?.detail.stepType === "prompt") {
      expect(step.detail.summarization?.status).toBe("interrupted");
      expect(step.detail.response?.kind).toBe("captured");

      if (step.detail.response?.kind === "captured") {
        expect(step.detail.response.mainTurnPreserved).toBe(true);
      }

      expect(step.detail.agentQuestions?.severity).toBe("warning");
      expect(step.detail.agentQuestions?.autoExpand).toBe(true);
      expect(step.detail.agentQuestions?.roundCount).toBe(1);
      expect(step.detail.agentQuestions?.questionCount).toBe(1);
    }
  });
});

describe("shouldUseAnsiColor", () => {
  test("enables color only on TTY when NO_COLOR is unset", () => {
    expect(shouldUseAnsiColor({ stdoutIsTTY: true, env: {} })).toBe(true);
    expect(shouldUseAnsiColor({ stdoutIsTTY: false, env: {} })).toBe(false);
    expect(
      shouldUseAnsiColor({ stdoutIsTTY: true, env: { NO_COLOR: "1" } })
    ).toBe(false);
    expect(
      shouldUseAnsiColor({ stdoutIsTTY: true, env: { NO_COLOR: "" } })
    ).toBe(false);
  });
});

describe("formatRunsTable", () => {
  test("emits an uncolored aligned 9-column table collapsing FLOW width for issue-only runs", () => {
    const run1 = makeRunHeader();

    const run2 = makeRunHeader({
      id: "20261223-090000-def456",
      repo: "Org/Other-Repo",
      repoKey: "org/other-repo",
      pipelineName: "review",
      issue: {
        number: 7,
        title: "Fix flaky test",
        url: "https://github.com/Org/Other-Repo/issues/7",
        labels: [],
        issueType: null,
        parentNumber: null,
      },
      status: "running",
      startedAt: "2026-12-23T09:00:00.000Z",
      finishedAt: null,
      durationMs: null,
    });

    const table = formatRunsTable([run1, run2]);
    const lines = table.split("\n");

    expect(hasAnsiEscape(table)).toBe(false);
    expect(lines).toHaveLength(3);

    const header = lines[0] ?? "";
    expect(header).toMatch(
      /^STATUS\s+RUN ID\s+FLOW\s+REPO\s+ISSUE\s+PIPELINE\s+DURATION\s+STARTED\s+TITLE$/u
    );

    const flowIdx = header.indexOf("FLOW");
    const repoIdx = header.indexOf("REPO");
    expect(repoIdx - flowIdx).toBe("FLOW  ".length);

    const expectedStarted1 = formatLocalTimestamp(run1.startedAt);
    const expectedStarted2 = formatLocalTimestamp(run2.startedAt);

    expect(lines[1]).toContain("succeeded");
    expect(lines[1]).toContain("20261223-101500-abc123");
    expect(lines[1]?.slice(flowIdx, repoIdx)).toBe("-     ");
    expect(lines[1]).toContain("Acme/Hopper");
    expect(lines[1]).toContain("#42");
    expect(lines[1]).toContain("implement");
    expect(lines[1]).toContain("1m 5s");
    expect(lines[1]).toContain(expectedStarted1);
    expect(lines[1]).toEndWith("Add runs CLI");

    expect(lines[2]).toContain("running");
    expect(lines[2]?.slice(flowIdx, repoIdx)).toBe("-     ");
    expect(lines[2]).toContain("Org/Other-Repo");
    expect(lines[2]).toContain("#7");
    expect(lines[2]).toContain("-");
    expect(lines[2]).toContain(expectedStarted2);
    expect(lines[2]).toEndWith("Fix flaky test");

    expect(lines[0]?.indexOf("REPO")).toBe(lines[1]?.indexOf("Acme/Hopper"));
    expect(lines[0]?.indexOf("REPO")).toBe(lines[2]?.indexOf("Org/Other-Repo"));
    expect(lines[0]?.indexOf("TITLE")).toBe(lines[1]?.indexOf("Add runs CLI"));
    expect(lines[0]?.indexOf("TITLE")).toBe(
      lines[2]?.indexOf("Fix flaky test")
    );
  });

  test("renders flowId in FLOW column for Flow runs and - for issue runs", () => {
    const flowRun = makeRunHeader({
      id: "20261223-101500-abc123",
      trigger: "flow",
      flowId: "flow-20261223-101500-ff00aa",
    });

    const issueRun = makeRunHeader({
      id: "20261223-090000-def456",
      trigger: "issue",
      flowId: null,
    });

    const table = formatRunsTable([flowRun, issueRun]);
    const lines = table.split("\n");
    const header = lines[0] ?? "";
    const flowIdx = header.indexOf("FLOW");
    const repoIdx = header.indexOf("REPO");

    expect(lines[1]?.slice(flowIdx, repoIdx).trim()).toBe(
      "flow-20261223-101500-ff00aa"
    );
    expect(lines[2]?.slice(flowIdx, repoIdx).trim()).toBe("-");
    expect(lines[0]?.indexOf("REPO")).toBe(lines[1]?.indexOf("Acme/Hopper"));
    expect(lines[0]?.indexOf("REPO")).toBe(lines[2]?.indexOf("Acme/Hopper"));
  });
});

describe("formatRunShowDocument", () => {
  test("formats header, prompt canonical order with preserved main turn, command attempts, badges, nested outcome handlers, jumps, and 64 KiB head/tail truncation banners", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({
        status: "failed",
        conversation: "shared",
        sharedConversationId: "conv-shared-1",
        failure: {
          kind: "prompt-summarization-failed",
          stepName: "plan",
          message: "Summarization timed out",
        },
      }),
      steps: [
        {
          sequence: 1,
          stepName: "plan",
          stepType: "prompt",
          visit: 1,
          status: "failed",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 20_000,
          detail: {
            stepType: "prompt",
            model: "gemini-3-pro",
            permissions: "plan",
            promptSource: { source: "file", path: "prompts/plan.md" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-shared-1",
            response: captured("Main turn plan text", true, 120),
            stderr: captured("agent debug warning", true, 45),
            humanWaitMs: 0,
            activeExecutionMs: 20_000,
            agentQuestions: [],
            failure: null,
            summarization: {
              status: "failed",
              model: "gemini-3-flash",
              startedAt: "2026-12-23T10:15:18.000Z",
              finishedAt: "2026-12-23T10:15:20.000Z",
              failure: {
                kind: "agy-error",
                message: "Summarizer crashed",
                exitCode: 1,
                status: "error",
                finishedReason: null,
                agyError: { short_error: "quota exceeded" },
                deniedActions: [],
                stdout: captured(""),
                stderr: captured("rate limit hit"),
              },
            },
          },
        },
        {
          sequence: 2,
          stepName: "test",
          stepType: "command",
          visit: 2,
          status: "failed",
          startedAt: "2026-12-23T10:15:21.000Z",
          finishedAt: "2026-12-23T10:15:40.000Z",
          durationMs: 19_000,
          detail: {
            stepType: "command",
            maxRetries: 3,
            attempts: [
              {
                attempt: 1,
                maxAttempts: 4,
                command: "bun test",
                startedAt: "2026-12-23T10:15:21.000Z",
                finishedAt: "2026-12-23T10:15:25.000Z",
                durationMs: 4000,
                outcome: {
                  status: "failed",
                  exitCode: null,
                  signal: "SIGTERM",
                  stdout: captured(""),
                  stderr: captured(""),
                },
                outcomeHandler: {
                  handlerAction: "command",
                  branch: "onFail",
                  command: "bun run cleanup",
                  startedAt: "2026-12-23T10:15:25.000Z",
                  finishedAt: "2026-12-23T10:15:26.000Z",
                  durationMs: 1000,
                  outcome: {
                    status: "succeeded",
                    exitCode: 0,
                    stdout: captured("cleaned up", true, 300),
                    stderr: captured(""),
                  },
                  nextAction: { action: "retry", maxRetries: 3 },
                },
              },
              {
                attempt: 2,
                maxAttempts: 4,
                command: "bun test",
                startedAt: "2026-12-23T10:15:27.000Z",
                finishedAt: "2026-12-23T10:15:32.000Z",
                durationMs: 5000,
                outcome: {
                  status: "timed_out",
                  timeoutSeconds: 5,
                  stdout: captured("partial output"),
                  stderr: captured(""),
                },
                outcomeHandler: null,
              },
              {
                attempt: 3,
                maxAttempts: 4,
                command: "bun test",
                startedAt: "2026-12-23T10:15:33.000Z",
                finishedAt: "2026-12-23T10:15:36.000Z",
                durationMs: 3000,
                outcome: {
                  status: "interrupted",
                  stdout: captured(""),
                  stderr: captured("cancelled"),
                },
                outcomeHandler: null,
              },
              {
                attempt: 4,
                maxAttempts: 4,
                command: "bun test",
                startedAt: "2026-12-23T10:15:37.000Z",
                finishedAt: "2026-12-23T10:15:40.000Z",
                durationMs: 3000,
                outcome: {
                  status: "error",
                  errorMessage: "ENOENT",
                  stdout: captured(""),
                  stderr: captured(""),
                },
                outcomeHandler: null,
              },
            ],
            transition: {
              action: "jump",
              target: "plan",
              maxJumps: 2,
              branch: "onFail",
            },
          },
        },
      ],
    };

    const doc = formatRunShowDocument(run, { useColor: false });

    expect(hasAnsiEscape(doc)).toBe(false);

    expect(doc).toContain("Run: 20261223-101500-abc123");
    expect(doc).toContain("Status: failed");
    expect(doc).toContain("Repo: Acme/Hopper");
    expect(doc).toContain("Issue: #42 Add runs CLI");
    expect(doc).toContain("Parent: #10");
    expect(doc).toContain("Type: Feature");
    expect(doc).toContain("Labels: ready-for-agent, cli");
    expect(doc).toContain("Pipeline: implement (shared)");
    expect(doc).toContain("Shared Conversation: conv-shared-1");
    expect(doc).toContain(
      "Failure: prompt-summarization-failed (step: plan): Summarization timed out"
    );

    expect(doc).toContain("Step: plan");
    const sumFailedIdx = doc.indexOf("Summarization failed");
    const responseIdx = doc.indexOf("Response (main turn preserved):");

    const stderrIdx = doc.indexOf(
      "  Stderr:\n    [truncated: showing last 64 KiB"
    );

    expect(sumFailedIdx).toBeGreaterThan(-1);
    expect(responseIdx).toBeGreaterThan(sumFailedIdx);
    expect(stderrIdx).toBeGreaterThan(responseIdx);

    expect(doc).toContain(
      "[truncated: showing first 64 KiB; 120 chars omitted from end]"
    );
    expect(doc).toContain(
      "[truncated: showing last 64 KiB; 45 chars omitted from start]"
    );

    expect(doc).toContain("Step: test (visit #2 via jump)");

    expect(doc).toContain("Attempt 1/4: $ bun test");
    expect(doc).toContain("signal=SIGTERM");
    expect(doc).toContain("(no output)");
    expect(doc).toContain("Outcome Handler (onFail · command):");
    expect(doc).toContain("$ bun run cleanup");
    expect(doc).toContain(
      "[truncated: showing last 64 KiB; 300 chars omitted from start]"
    );
    expect(doc).toContain("Attempt 2/4: $ bun test");
    expect(doc).toContain("timeout");
    expect(doc).toContain("Attempt 3/4: $ bun test");
    expect(doc).toContain("interrupted");
    expect(doc).toContain("Attempt 4/4: $ bun test");
    expect(doc).toContain("error");
    expect(doc).toContain("Transition: jump -> plan");
  });

  test("applies subtle ANSI status colors only when useColor is true", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({ status: "succeeded" }),
      steps: [],
    };

    const colored = formatRunShowDocument(run, { useColor: true });
    const plain = formatRunShowDocument(run, { useColor: false });

    expect(hasAnsiEscape(colored)).toBe(true);
    expect(hasAnsiEscape(plain)).toBe(false);
    expect(colored).toContain("\u001B[32msucceeded\u001B[0m");
  });

  test("appends denied=<formatted actions> to Details across prompt Steps, summarization failures, and prompt Outcome Handlers", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({
        status: "failed",
        failure: {
          kind: "prompt-step-failed",
          stepName: "implement",
          message: "Denied actions",
        },
      }),
      steps: [
        {
          sequence: 1,
          stepName: "implement",
          stepType: "prompt",
          visit: 1,
          status: "failed",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:10.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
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
            failure: {
              kind: "permission-denied",
              message:
                '`agy` prompt turn denied actions under `permissions: "plan"`: command (Bash) ×2.',
              exitCode: 0,
              status: "SUCCESS",
              finishedReason: null,
              agyError: null,
              deniedActions: [
                { action: "command", display_name: "Bash" },
                { action: "command", display_name: "Bash" },
              ],
              stdout: captured('{"status":"SUCCESS","denied_actions":[]}'),
              stderr: captured("permission warning"),
            },
            summarization: null,
          },
        },
        {
          sequence: 2,
          stepName: "plan",
          stepType: "prompt",
          visit: 1,
          status: "failed",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "auto",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-2",
            response: captured("Main turn output"),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: {
              status: "failed",
              model: "gemini-3-flash",
              startedAt: "2026-12-23T10:15:18.000Z",
              finishedAt: "2026-12-23T10:15:20.000Z",
              failure: {
                kind: "agy-error",
                message: "Summarizer failed with denied actions",
                exitCode: 1,
                status: "ERROR",
                finishedReason: "ABORTED",
                agyError: { short_error: "PERMISSION_BLOCKED" },
                deniedActions: [
                  { action: "read_file", display_name: "ReadFile" },
                ],
                stdout: captured(""),
                stderr: captured("summary stderr"),
              },
            },
          },
        },
        {
          sequence: 3,
          stepName: "test",
          stepType: "command",
          visit: 1,
          status: "failed",
          startedAt: "2026-12-23T10:15:20.000Z",
          finishedAt: "2026-12-23T10:15:30.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "command",
            maxRetries: 0,
            attempts: [
              {
                attempt: 1,
                maxAttempts: 1,
                command: "bun test",
                startedAt: "2026-12-23T10:15:20.000Z",
                finishedAt: "2026-12-23T10:15:25.000Z",
                durationMs: 5000,
                outcome: {
                  status: "failed",
                  exitCode: 1,
                  signal: null,
                  stdout: captured(""),
                  stderr: captured("failing test"),
                },
                outcomeHandler: {
                  handlerAction: "prompt",
                  branch: "onFail",
                  model: "claude-sonnet-4",
                  permissions: "accept-edits",
                  promptSource: { source: "inline" },
                  slashCommands: [],
                  includedPreamble: false,
                  conversationId: null,
                  status: "failed",
                  startedAt: "2026-12-23T10:15:25.000Z",
                  finishedAt: "2026-12-23T10:15:30.000Z",
                  durationMs: 5000,
                  response: null,
                  stderr: null,
                  humanWaitMs: 0,
                  activeExecutionMs: 5000,
                  agentQuestions: [],
                  failure: {
                    kind: "permission-denied",
                    message: "Handler denied",
                    exitCode: 0,
                    status: "SUCCESS",
                    finishedReason: null,
                    agyError: null,
                    deniedActions: [
                      { action: "write_file", display_name: "WriteFile" },
                    ],
                    stdout: captured('{"status":"SUCCESS"}'),
                    stderr: captured(""),
                  },
                  nextAction: null,
                },
              },
            ],
            transition: {
              action: "outcome-handler-failed",
              branch: "onFail",
              handlerAction: "prompt",
            },
          },
        },
      ],
    };

    const doc = formatRunShowDocument(run, { useColor: false });

    expect(doc).toContain(
      "    Details: exit=0 | status=SUCCESS | denied=command (Bash) ×2"
    );
    expect(doc).toContain("    Stdout:");
    expect(doc).toContain('      {"status":"SUCCESS","denied_actions":[]}');
    expect(doc).toContain("    Stderr:");
    expect(doc).toContain("      permission warning");
    expect(doc).toContain(
      "    Details: exit=1 | status=ERROR | reason=ABORTED | agy=PERMISSION_BLOCKED | denied=read_file (ReadFile)"
    );
    expect(doc).toContain(
      "        Details: exit=0 | status=SUCCESS | denied=write_file (WriteFile)"
    );
  });

  test("renders wait/active duration breakdowns only when humanWaitMs > 0, omits dead ACP Turns/Agent Duration while keeping summarization stats, and renders chronological Agent Questions", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({
        durationMs: 53_000,
        humanWaitMs: 45_000,
      }),
      steps: [
        {
          sequence: 1,
          stepName: "implement",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:53.000Z",
          durationMs: 53_000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-acp-1",
            response: captured("Implemented with JWT auth."),
            stderr: null,
            humanWaitMs: 45_000,
            activeExecutionMs: 8000,
            agentQuestions: [
              {
                round: 1,
                askedAt: "2026-12-23T10:15:05.000Z",
                resolvedAt: "2026-12-23T10:15:50.000Z",
                waitMs: 45_000,
                precedingContext: captured("Checking auth options..."),
                outcome: "answered",
                questions: [
                  {
                    prompt: "Which auth strategy?",
                    selectionMode: "single",
                    options: ["JWT", "Session cookies"],
                    allowOther: true,
                    answer: {
                      status: "answered",
                      selectedOptions: ["JWT"],
                      otherText: null,
                    },
                  },
                  {
                    prompt: "Which checks should run?",
                    selectionMode: "multi",
                    options: ["Lint", "Typecheck"],
                    allowOther: true,
                    answer: {
                      status: "answered",
                      selectedOptions: ["Lint"],
                      otherText: "Custom check",
                    },
                  },
                  {
                    prompt: "Include rate limiting?",
                    selectionMode: "single",
                    options: ["Yes", "No"],
                    allowOther: false,
                    answer: { status: "skipped" },
                  },
                ],
              },
            ],
            failure: null,
            summarization: {
              status: "succeeded",
              model: "gemini-3-flash",
              startedAt: "2026-12-23T10:15:53.000Z",
              finishedAt: "2026-12-23T10:15:55.000Z",
              summary: captured("Implemented JWT auth per user decision."),
              stderr: captured(""),
              durationSeconds: 2,
              numTurns: 1,
            },
          },
        },
      ],
    };

    const doc = formatRunShowDocument(run, { useColor: false });

    expect(doc).toContain("Duration: 53.0s (45.0s wait)");
    expect(doc).toContain(
      "  Status: succeeded | Type: prompt | Duration: 53.0s (8.0s active, 45.0s wait)"
    );
    expect(doc).not.toContain("Turns:");
    expect(doc).not.toContain("Agent Duration:");
    expect(doc).toContain("Summary (gemini-3-flash, 1 turns, 2s):");

    const metaIdx = doc.indexOf("Model: claude-sonnet-4");
    const questionsIdx = doc.indexOf("  Agent Questions:");
    const summaryIdx = doc.indexOf("  Summary (gemini-3-flash, 1 turns, 2s):");
    expect(questionsIdx).toBeGreaterThan(metaIdx);
    expect(summaryIdx).toBeGreaterThan(questionsIdx);

    expect(doc).toContain("    Round 1 (answered, 45.0s wait):");
    expect(doc).toContain("      Context:");
    expect(doc).toContain("        Checking auth options...");
    expect(doc).toContain("      Q1 (single-select): Which auth strategy?");
    expect(doc).toContain(
      "        Options: JWT, Session cookies, Other (free text)"
    );
    expect(doc).toContain("        Answer: JWT");
    expect(doc).toContain("      Q2 (multi-select): Which checks should run?");
    expect(doc).toContain("        Answer: Lint, Other: Custom check");
    expect(doc).toContain("      Q3 (single-select): Include rate limiting?");
    expect(doc).toContain("        Answer: (skipped)");
  });

  test("omits Agent Questions when empty and renders unattended-agent-question failure cleanly", () => {
    const zeroWaitRun: RunWithSteps = {
      ...makeRunHeader({
        durationMs: 12_000,
        humanWaitMs: 0,
        status: "failed",
      }),
      steps: [
        {
          sequence: 1,
          stepName: "plan",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:05.000Z",
          durationMs: 5000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-1",
            response: captured("Plan ready"),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 5000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
        {
          sequence: 2,
          stepName: "implement",
          stepType: "prompt",
          visit: 1,
          status: "failed",
          startedAt: "2026-12-23T10:15:05.000Z",
          finishedAt: "2026-12-23T10:15:12.000Z",
          durationMs: 7000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: false,
            conversationId: "conv-2",
            response: null,
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 7000,
            agentQuestions: [
              {
                round: 1,
                askedAt: "2026-12-23T10:15:11.000Z",
                resolvedAt: "2026-12-23T10:15:11.050Z",
                precedingContext: null,
                outcome: "unattended-rejected",
                questions: [
                  {
                    prompt: "Should I overwrite existing migrations?",
                    selectionMode: "single",
                    options: ["Yes", "No"],
                    allowOther: false,
                    answer: { status: "unanswered" },
                  },
                ],
              },
            ],
            failure: {
              kind: "unattended-agent-question",
              message:
                "Agent asked a question in unattended mode. Re-run interactively with `hopper issue 42`.",
              exitCode: 1,
              status: null,
              finishedReason: "cancelled",
              agyError: null,
              deniedActions: [{ action: "command", display_name: "Bash" }],
              stdout: captured(""),
              stderr: captured(""),
            },
            summarization: null,
          },
        },
      ],
    };

    const doc = formatRunShowDocument(zeroWaitRun, { useColor: false });

    expect(doc).toContain("Duration: 12.0s\n");
    expect(doc).not.toContain("wait)");
    expect(doc).not.toContain("active,");

    const step1Section = doc.slice(
      doc.indexOf("Step: plan"),
      doc.indexOf("Step: implement")
    );

    expect(step1Section).not.toContain("Agent Questions:");

    const step2Section = doc.slice(doc.indexOf("Step: implement"));
    const qIdx = step2Section.indexOf("  Agent Questions:");

    const fIdx = step2Section.indexOf(
      "  Failure (unattended-agent-question): Agent asked a question in unattended mode."
    );

    expect(qIdx).toBeGreaterThan(-1);
    expect(fIdx).toBeGreaterThan(qIdx);
    expect(step2Section).toContain("    Round 1 (unattended-rejected):");
    expect(step2Section).toContain("        Answer: (unanswered)");
    expect(step2Section).toContain("denied=command (Bash)");
  });

  test("renders wait/active breakdown and Agent Questions on prompt Outcome Handlers", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({
        durationMs: 30_000,
        humanWaitMs: 12_000,
      }),
      steps: [
        {
          sequence: 1,
          stepName: "test",
          stepType: "command",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:30.000Z",
          durationMs: 30_000,
          detail: {
            stepType: "command",
            maxRetries: 1,
            attempts: [
              {
                attempt: 1,
                maxAttempts: 2,
                command: "bun test",
                startedAt: "2026-12-23T10:15:00.000Z",
                finishedAt: "2026-12-23T10:15:05.000Z",
                durationMs: 5000,
                outcome: {
                  status: "failed",
                  exitCode: 1,
                  signal: null,
                  stdout: captured(""),
                  stderr: captured("test failed"),
                },
                outcomeHandler: {
                  handlerAction: "prompt",
                  branch: "onFail",
                  model: "claude-sonnet-4",
                  permissions: "accept-edits",
                  promptSource: { source: "inline" },
                  slashCommands: [],
                  startedAt: "2026-12-23T10:15:05.000Z",
                  finishedAt: "2026-12-23T10:15:25.000Z",
                  durationMs: 20_000,
                  status: "succeeded",
                  includedPreamble: false,
                  conversationId: "conv-handler-1",
                  response: captured("Fixed failing assertion."),
                  stderr: null,
                  humanWaitMs: 12_000,
                  activeExecutionMs: 8000,
                  agentQuestions: [
                    {
                      round: 1,
                      askedAt: "2026-12-23T10:15:08.000Z",
                      resolvedAt: "2026-12-23T10:15:20.000Z",
                      waitMs: 12_000,
                      precedingContext: null,
                      outcome: "declined",
                      questions: [
                        {
                          prompt: "Update snapshot?",
                          selectionMode: "single",
                          options: ["Yes", "No"],
                          allowOther: false,
                          answer: { status: "skipped" },
                        },
                      ],
                    },
                  ],
                  failure: null,
                  nextAction: { action: "retry", maxRetries: 1 },
                },
              },
            ],
            transition: { action: "continue", branch: "onSuccess" },
          },
        },
      ],
    };

    const doc = formatRunShowDocument(run, { useColor: false });

    expect(doc).toContain("Duration: 30.0s (12.0s wait)");
    expect(doc).toContain("Duration: 20.0s (8.0s active, 12.0s wait)");
    const qIdx = doc.indexOf("      Agent Questions:");
    const rIdx = doc.indexOf("      Response:");
    expect(qIdx).toBeGreaterThan(-1);
    expect(rIdx).toBeGreaterThan(qIdx);
    expect(doc).toContain("        Round 1 (declined, 12.0s wait):");
    expect(doc).toContain("          Q1 (single-select): Update snapshot?");
    expect(doc).toContain("            Answer: (skipped)");
  });

  test("renders Slash Commands metadata row on prompt Steps and prompt Outcome Handlers only when non-empty", () => {
    const run: RunWithSteps = {
      ...makeRunHeader({ durationMs: 35_000 }),
      steps: [
        {
          sequence: 1,
          stepName: "browser-verify",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:10.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "auto",
            promptSource: { source: "file", path: "prompts/verify.md" },
            slashCommands: ["/tdd", "/browser"],
            includedPreamble: true,
            conversationId: "conv-verify",
            response: captured("Verified UI."),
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
          stepName: "web-build",
          stepType: "command",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: "2026-12-23T10:15:25.000Z",
          durationMs: 15_000,
          detail: {
            stepType: "command",
            maxRetries: 0,
            attempts: [
              {
                attempt: 1,
                maxAttempts: 1,
                command: "bun run build",
                startedAt: "2026-12-23T10:15:10.000Z",
                finishedAt: "2026-12-23T10:15:15.000Z",
                durationMs: 5000,
                outcome: {
                  status: "succeeded",
                  exitCode: 0,
                  stdout: captured("built"),
                  stderr: captured(""),
                },
                outcomeHandler: {
                  handlerAction: "prompt",
                  branch: "onSuccess",
                  model: "gemini-2.5-pro",
                  permissions: "auto",
                  promptSource: { source: "inline" },
                  slashCommands: ["/browser"],
                  startedAt: "2026-12-23T10:15:15.000Z",
                  finishedAt: "2026-12-23T10:15:25.000Z",
                  durationMs: 10_000,
                  status: "succeeded",
                  includedPreamble: false,
                  conversationId: "conv-handler",
                  response: captured("Smoke checked."),
                  stderr: null,
                  humanWaitMs: 0,
                  activeExecutionMs: 10_000,
                  agentQuestions: [],
                  failure: null,
                  nextAction: { action: "continue" },
                },
              },
            ],
            transition: { action: "continue", branch: "onSuccess" },
          },
        },
        {
          sequence: 3,
          stepName: "plain-step",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:25.000Z",
          finishedAt: "2026-12-23T10:15:35.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: false,
            conversationId: null,
            response: captured("Done."),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
      ],
    };

    const presented = presentRunDetail(run);
    const [step1, step2, step3] = presented.steps;

    expect(step1?.detail.stepType).toBe("prompt");

    if (step1?.detail.stepType === "prompt") {
      expect(step1.detail.slashCommands).toEqual(["/tdd", "/browser"]);
    }

    expect(step2?.detail.stepType).toBe("command");

    if (step2?.detail.stepType === "command") {
      const handler = step2.detail.attempts[0]?.outcomeHandler;
      expect(handler?.handlerAction).toBe("prompt");

      if (handler?.handlerAction === "prompt") {
        expect(handler.slashCommands).toEqual(["/browser"]);
      }
    }

    expect(step3?.detail.stepType).toBe("prompt");

    if (step3?.detail.stepType === "prompt") {
      expect(step3.detail.slashCommands).toEqual([]);
    }

    const doc = formatRunShowDocument(run, { useColor: false });

    expect(doc).toContain("  Slash Commands: /tdd, /browser");
    expect(doc).toContain("      Slash Commands: /browser");

    const plainSection = doc.slice(doc.indexOf("Step: plain-step"));
    expect(plainSection).not.toContain("Slash Commands:");
  });
});
