import { describe, expect, test } from "bun:test";

import type {
  CapturedText,
  RunStep,
  RunWithSteps,
} from "../../../core/src/run-store.ts";
import {
  buildAccordionRows,
  buildAllExpandedNodes,
  buildDefaultExpandedNodes,
  buildDetailDisplayLines,
  collapseOrJumpToParent,
  computeDetailScrollTop,
  expandNodeWithAutoChild,
  hopDetailNodeCursor,
  moveDetailLineCursor,
} from "./accordion.ts";
import { PALETTE } from "./layout.ts";

const makeText = (
  text: string,
  truncated = false,
  omittedChars = 0
): CapturedText => ({
  text,
  truncated,
  omittedChars,
});

const makeRun = (
  steps: RunStep[],
  status: RunWithSteps["status"] = "failed"
): RunWithSteps => ({
  id: "20261223-101500-abc123",
  repo: "Acme/Hopper",
  repoKey: "acme/hopper",
  projectRoot: "/workspace/hopper",
  pipelineName: "implement",
  conversation: "shared",
  sharedConversationId: "conv-shared-1",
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
    labels: ["cli", "tui"],
    issueType: "Feature",
    parentNumber: 65,
  },
  status,
  startedAt: "2026-12-23T10:15:00.000Z",
  finishedAt: status === "running" ? null : "2026-12-23T10:16:30.000Z",
  durationMs: status === "running" ? null : 90_000,
  humanWaitMs: 0,
  failure:
    status === "failed"
      ? {
          kind: "command-failed",
          stepName: "test",
          message: "Tests failed after retries",
        }
      : null,
  steps,
});

describe("buildDefaultExpandedNodes", () => {
  test("collapses succeeded steps and auto-expands failed command step with stderr and outcome handler", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "plan",
        stepType: "prompt",
        visit: 1,
        status: "succeeded",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:20.000Z",
        durationMs: 20_000,
        detail: {
          stepType: "prompt",
          model: "gemini-2.5-pro",
          permissions: "plan",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-1",
          response: makeText("Plan done"),
          stderr: makeText("minor warning"),
          humanWaitMs: 0,
          activeExecutionMs: 20_000,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      },
      {
        sequence: 2,
        stepName: "test",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:20.000Z",
        finishedAt: "2026-12-23T10:16:00.000Z",
        durationMs: 40_000,
        detail: {
          stepType: "command",
          maxRetries: 1,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 2,
              command: "bun test",
              startedAt: "2026-12-23T10:15:20.000Z",
              finishedAt: "2026-12-23T10:15:40.000Z",
              durationMs: 20_000,
              outcome: {
                status: "failed",
                exitCode: 1,
                signal: null,
                stdout: makeText("running tests..."),
                stderr: makeText("AssertionError: expected 1 to be 2"),
              },
              outcomeHandler: {
                handlerAction: "command",
                branch: "onFail",
                command: "bun run lint",
                startedAt: "2026-12-23T10:15:40.000Z",
                finishedAt: "2026-12-23T10:15:45.000Z",
                durationMs: 5000,
                outcome: {
                  status: "succeeded",
                  exitCode: 0,
                  stdout: makeText("lint ok"),
                  stderr: makeText(""),
                },
                nextAction: { action: "retry", maxRetries: 1 },
              },
            },
          ],
          transition: { action: "retry-exhausted", maxRetries: 1 },
        },
      },
    ]);

    const expanded = buildDefaultExpandedNodes(run);

    expect(expanded.has("step:1")).toBe(false);
    expect(expanded.has("step:2")).toBe(true);
    expect(expanded.has("step:2:att:1")).toBe(true);
    expect(expanded.has("step:2:att:1:stderr")).toBe(true);
    expect(expanded.has("step:2:att:1:stdout")).toBe(false);
    expect(expanded.has("step:2:att:1:handler")).toBe(true);
  });

  test("falls back to auto-expanding stdout when failing command stderr is empty", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "check",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:10.000Z",
        durationMs: 10_000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 1,
              command: "bun run check",
              startedAt: "2026-12-23T10:15:00.000Z",
              finishedAt: "2026-12-23T10:15:10.000Z",
              durationMs: 10_000,
              outcome: {
                status: "failed",
                exitCode: 1,
                signal: null,
                stdout: makeText("lint error on line 4"),
                stderr: makeText(""),
              },
              outcomeHandler: null,
            },
          ],
          transition: null,
        },
      },
    ]);

    const expanded = buildDefaultExpandedNodes(run);

    expect(expanded.has("step:1")).toBe(true);
    expect(expanded.has("step:1:att:1")).toBe(true);
    expect(expanded.has("step:1:att:1:stdout")).toBe(true);
  });

  test("auto-expands failing onSuccess outcome handler output even when command attempt succeeded", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "verify",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:10.000Z",
        durationMs: 10_000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 1,
              command: "bun test",
              startedAt: "2026-12-23T10:15:00.000Z",
              finishedAt: "2026-12-23T10:15:05.000Z",
              durationMs: 5000,
              outcome: {
                status: "succeeded",
                exitCode: 0,
                stdout: makeText("ok"),
                stderr: makeText(""),
              },
              outcomeHandler: {
                handlerAction: "command",
                branch: "onSuccess",
                command: "bun run check",
                startedAt: "2026-12-23T10:15:05.000Z",
                finishedAt: "2026-12-23T10:15:10.000Z",
                durationMs: 5000,
                outcome: {
                  status: "failed",
                  exitCode: 1,
                  signal: null,
                  stdout: makeText(""),
                  stderr: makeText("lint failed"),
                },
                nextAction: null,
              },
            },
          ],
          transition: {
            action: "outcome-handler-failed",
            branch: "onSuccess",
            handlerAction: "command",
          },
        },
      },
    ]);

    const expanded = buildDefaultExpandedNodes(run);

    expect(expanded.has("step:1")).toBe(true);
    expect(expanded.has("step:1:att:1")).toBe(true);
    expect(expanded.has("step:1:att:1:handler")).toBe(true);
    expect(expanded.has("step:1:att:1:handler:stderr")).toBe(true);
  });

  test("auto-expands failed summarization and preserved response on prompt step", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "implement",
        stepType: "prompt",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:30.000Z",
        durationMs: 30_000,
        detail: {
          stepType: "prompt",
          model: "gemini-2.5-pro",
          permissions: "accept-edits",
          promptSource: { source: "file", path: "prompts/implement.md" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-1",
          response: makeText("Implemented feature cleanly."),
          stderr: makeText(""),
          humanWaitMs: 0,
          activeExecutionMs: 30_000,
          agentQuestions: [],
          failure: null,
          summarization: {
            status: "failed",
            model: "gemini-2.5-flash",
            startedAt: "2026-12-23T10:15:25.000Z",
            finishedAt: "2026-12-23T10:15:30.000Z",
            failure: {
              kind: "agy-error",
              message: "Rate limit exceeded",
              exitCode: 1,
              status: "ERROR",
              finishedReason: null,
              agyError: null,
              deniedActions: [],
              stdout: makeText(""),
              stderr: makeText("429 Too Many Requests"),
            },
          },
        },
      },
    ]);

    const expanded = buildDefaultExpandedNodes(run);

    expect(expanded.has("step:1")).toBe(true);
    expect(expanded.has("step:1:summarization")).toBe(true);
    expect(expanded.has("step:1:response")).toBe(true);

    const rows = buildAccordionRows(run, expanded);
    const labels = rows.map((row) => row.label);

    expect(labels[0]).toBe("Step: implement");
    expect(labels[1]).toContain("meta:");
    expect(labels[2]).toContain("Summarization failed");
    expect(labels[3]).toContain("main turn preserved");
  });
});

describe("buildAccordionRows", () => {
  test("renders prompt sub-nodes in canonical order and head/tail truncation banners", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "review",
        stepType: "prompt",
        visit: 2,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:30.000Z",
        durationMs: 30_000,
        detail: {
          stepType: "prompt",
          model: "gemini-2.5-pro",
          permissions: "plan",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: false,
          conversationId: "conv-2",
          response: makeText("Full response", true, 500),
          stderr: makeText("stderr warning", true, 120),
          humanWaitMs: 0,
          activeExecutionMs: 30_000,
          agentQuestions: [],
          failure: {
            kind: "agy-error",
            message: "Turn failed",
            exitCode: 1,
            status: null,
            finishedReason: null,
            agyError: null,
            deniedActions: [],
            stdout: makeText(""),
            stderr: makeText(""),
          },
          summarization: {
            status: "succeeded",
            model: "gemini-2.5-flash",
            startedAt: "2026-12-23T10:15:20.000Z",
            finishedAt: "2026-12-23T10:15:25.000Z",
            summary: makeText("Concise summary", true, 80),
            stderr: makeText(""),
            durationSeconds: 5,
            numTurns: 1,
          },
        },
      },
    ]);

    const expanded = buildAllExpandedNodes(run);
    const rows = buildAccordionRows(run, expanded);

    expect(rows[0]?.label).toBe("Step: review (visit #2 via jump)");
    expect(rows[1]?.id).toBe("step:1:meta");
    expect(rows[2]?.id).toBe("step:1:summary");
    expect(rows[2]?.truncationMode).toBe("head");
    expect(rows[2]?.truncationBanner).toContain("first 64 KiB");
    expect(rows[3]?.id).toBe("step:1:response");
    expect(rows[3]?.truncationMode).toBe("head");
    expect(rows[3]?.truncationBanner).toContain("first 64 KiB");
    expect(rows[4]?.id).toBe("step:1:stderr");
    expect(rows[4]?.truncationMode).toBe("tail");
    expect(rows[4]?.truncationBanner).toContain("last 64 KiB");
    expect(rows[5]?.id).toBe("step:1:failure");
  });

  test("renders non-empty summarization stderr as a collapsible row and registers it in expand-all", () => {
    const run = makeRun(
      [
        {
          sequence: 1,
          stepName: "implement",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:30.000Z",
          durationMs: 30_000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-1",
            response: makeText("Full response"),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 30_000,
            agentQuestions: [],
            failure: null,
            summarization: {
              status: "succeeded",
              model: "gemini-2.5-flash",
              startedAt: "2026-12-23T10:15:20.000Z",
              finishedAt: "2026-12-23T10:15:25.000Z",
              summary: makeText("Concise summary"),
              stderr: makeText("summarizer warning line 1\nline 2", true, 42),
              durationSeconds: 5,
              numTurns: 1,
            },
          },
        },
      ],
      "succeeded"
    );

    const allExpanded = buildAllExpandedNodes(run);
    expect(allExpanded.has("step:1:summary")).toBe(true);
    expect(allExpanded.has("step:1:summarization-stderr")).toBe(true);

    const rows = buildAccordionRows(run, allExpanded);
    const summaryIndex = rows.findIndex((row) => row.id === "step:1:summary");

    const sumStderrIndex = rows.findIndex(
      (row) => row.id === "step:1:summarization-stderr"
    );

    expect(summaryIndex).toBeGreaterThan(-1);
    expect(sumStderrIndex).toBe(summaryIndex + 1);

    const sumStderrRow = rows[sumStderrIndex];
    expect(sumStderrRow?.parentId).toBe("step:1");
    expect(sumStderrRow?.depth).toBe(1);
    expect(sumStderrRow?.collapsible).toBe(true);
    expect(sumStderrRow?.expanded).toBe(true);
    expect(sumStderrRow?.label).toContain("stderr");
    expect(sumStderrRow?.label).toContain("2 lines");
    expect(sumStderrRow?.label).toContain("TRUNCATED");
    expect(sumStderrRow?.bodyText).toBe("summarizer warning line 1\nline 2");
    expect(sumStderrRow?.truncationMode).toBe("tail");
    expect(sumStderrRow?.truncationBanner).toContain("last 64 KiB");
    expect(sumStderrRow?.truncationBanner).toContain("42 chars omitted");
  });

  test("omits empty command streams and shows (no output) when both stdout and stderr are empty", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "silent",
        stepType: "command",
        visit: 1,
        status: "succeeded",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:01.000Z",
        durationMs: 1000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 1,
              command: "true",
              startedAt: "2026-12-23T10:15:00.000Z",
              finishedAt: "2026-12-23T10:15:01.000Z",
              durationMs: 1000,
              outcome: {
                status: "succeeded",
                exitCode: 0,
                stdout: makeText(""),
                stderr: makeText(""),
              },
              outcomeHandler: null,
            },
          ],
          transition: { action: "continue", branch: "onSuccess" },
        },
      },
    ]);

    const expanded = expandNodeWithAutoChild(new Set(), "step:1", run);

    // Manually expanding a single-attempt command step auto-expands Attempt 1/1
    expect(expanded.has("step:1")).toBe(true);
    expect(expanded.has("step:1:att:1")).toBe(true);

    const rows = buildAccordionRows(run, expanded);
    const labels = rows.map((row) => row.label);

    expect(labels).toContain("Attempt 1/1: $ true");
    expect(labels).toContain("(no output)");
    expect(labels.some((label) => label.startsWith("stdout"))).toBe(false);
    expect(labels.some((label) => label.startsWith("stderr"))).toBe(false);
  });

  test("formats non-exit-code command badges (signal, timeout, interrupted, error)", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "badges",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:10.000Z",
        durationMs: 10_000,
        detail: {
          stepType: "command",
          maxRetries: 3,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 4,
              command: "cmd1",
              startedAt: "2026-12-23T10:15:00.000Z",
              finishedAt: "2026-12-23T10:15:02.000Z",
              durationMs: 2000,
              outcome: {
                status: "failed",
                exitCode: null,
                signal: "SIGKILL",
                stdout: makeText(""),
                stderr: makeText(""),
              },
              outcomeHandler: null,
            },
            {
              attempt: 2,
              maxAttempts: 4,
              command: "cmd2",
              startedAt: "2026-12-23T10:15:02.000Z",
              finishedAt: "2026-12-23T10:15:05.000Z",
              durationMs: 3000,
              outcome: {
                status: "timed_out",
                timeoutSeconds: 30,
                stdout: makeText(""),
                stderr: makeText(""),
              },
              outcomeHandler: null,
            },
            {
              attempt: 3,
              maxAttempts: 4,
              command: "cmd3",
              startedAt: "2026-12-23T10:15:05.000Z",
              finishedAt: "2026-12-23T10:15:07.000Z",
              durationMs: 2000,
              outcome: {
                status: "interrupted",
                stdout: makeText(""),
                stderr: makeText(""),
              },
              outcomeHandler: null,
            },
            {
              attempt: 4,
              maxAttempts: 4,
              command: "cmd4",
              startedAt: "2026-12-23T10:15:07.000Z",
              finishedAt: "2026-12-23T10:15:10.000Z",
              durationMs: 3000,
              outcome: {
                status: "error",
                errorMessage: "ENOENT",
                stdout: makeText(""),
                stderr: makeText(""),
              },
              outcomeHandler: null,
            },
          ],
          transition: null,
        },
      },
    ]);

    const rows = buildAccordionRows(run, new Set(["step:1"]));

    const attemptMetas = rows
      .filter((row) => row.id.includes(":att:"))
      .map((row) => row.meta ?? "");

    expect(attemptMetas[0]).toContain("signal=SIGKILL");
    expect(attemptMetas[1]).toContain("timeout (30s)");
    expect(attemptMetas[2]).toContain("interrupted");
    expect(attemptMetas[3]).toContain("error (ENOENT)");
  });
});

describe("detail display lines and scroll-through navigation", () => {
  test("soft-wraps body lines under indented │ gutter and supports line scroll-through + node hopping", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "build",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:10.000Z",
        durationMs: 10_000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 1,
              command: "bun run build",
              startedAt: "2026-12-23T10:15:00.000Z",
              finishedAt: "2026-12-23T10:15:10.000Z",
              durationMs: 10_000,
              outcome: {
                status: "failed",
                exitCode: 1,
                signal: null,
                stdout: makeText(""),
                stderr: makeText(
                  "This is a very long error message that should soft-wrap cleanly under the vertical gutter"
                ),
              },
              outcomeHandler: null,
            },
          ],
          transition: { action: "stop", outcome: "fail", branch: "onFail" },
        },
      },
    ]);

    const expanded = buildDefaultExpandedNodes(run);
    const rows = buildAccordionRows(run, expanded);
    const lines = buildDetailDisplayLines(rows, 50);

    const bodyLines = lines.filter((line) => line.kind === "body");
    expect(bodyLines.length).toBeGreaterThan(1);

    for (const line of bodyLines) {
      expect(line.text).toContain("│ ");
      expect(line.text.length).toBeLessThanOrEqual(50);
    }

    // Scroll-through moves line-by-line
    expect(moveDetailLineCursor(0, 1, lines.length)).toBe(1);
    expect(moveDetailLineCursor(0, -1, lines.length)).toBe(0);

    // Node-hopping skips body lines to the next/previous header
    const stderrHeaderIdx = lines.findIndex(
      (line) => line.isRowHeader && line.rowId === "step:1:att:1:stderr"
    );

    const transitionHeaderIdx = lines.findIndex(
      (line) => line.isRowHeader && line.rowId === "step:1:transition"
    );

    expect(stderrHeaderIdx).toBeGreaterThan(0);
    expect(transitionHeaderIdx).toBeGreaterThan(stderrHeaderIdx + 1);
    expect(hopDetailNodeCursor(lines, stderrHeaderIdx, 1)).toBe(
      transitionHeaderIdx
    );
    expect(hopDetailNodeCursor(lines, transitionHeaderIdx, -1)).toBe(
      stderrHeaderIdx
    );

    // Left arrow collapses expanded node, then jumps to parent when already collapsed
    const collapsed = collapseOrJumpToParent(lines, stderrHeaderIdx, expanded);
    expect(collapsed.expanded.has("step:1:att:1:stderr")).toBe(false);

    const rowsAfterCollapse = buildAccordionRows(run, collapsed.expanded);
    const linesAfterCollapse = buildDetailDisplayLines(rowsAfterCollapse, 50);

    const collapsedIdx = linesAfterCollapse.findIndex(
      (line) => line.isRowHeader && line.rowId === "step:1:att:1:stderr"
    );

    const jumped = collapseOrJumpToParent(
      linesAfterCollapse,
      collapsedIdx,
      collapsed.expanded
    );

    expect(linesAfterCollapse[jumped.nextLineIndex]?.rowId).toBe(
      "step:1:att:1"
    );
  });

  test("computeDetailScrollTop keeps cursor line inside viewport", () => {
    expect(computeDetailScrollTop(0, 5, 10, 30)).toBe(0);
    expect(computeDetailScrollTop(15, 0, 10, 30)).toBe(6);
    expect(computeDetailScrollTop(5, 2, 10, 30)).toBe(2);
  });

  test("appends denied=<formatted actions> to details metadata in failure bodies across prompt Steps, summarization failures, and prompt Outcome Handlers", () => {
    const run = makeRun([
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
            message: "Denied command",
            exitCode: 0,
            status: "SUCCESS",
            finishedReason: null,
            agyError: null,
            deniedActions: [
              { action: "command", display_name: "Bash" },
              { action: "command", display_name: "Bash" },
            ],
            stdout: makeText('{"status":"SUCCESS"}'),
            stderr: makeText("permission stderr"),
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
          response: makeText("Main turn preserved"),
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
              stdout: makeText(""),
              stderr: makeText("summary stderr"),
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
                stdout: makeText(""),
                stderr: makeText("failing test"),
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
                  stdout: makeText('{"status":"SUCCESS"}'),
                  stderr: makeText(""),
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
    ]);

    const expanded = buildDefaultExpandedNodes(run);
    const rows = buildAccordionRows(run, expanded);

    const stepFailureRow = rows.find((row) => row.id === "step:1:failure");
    expect(stepFailureRow?.bodyText).toContain(
      "details: exit=0 | status=SUCCESS | denied=command (Bash) ×2"
    );
    expect(stepFailureRow?.bodyText).toContain("--- stdout ---");
    expect(stepFailureRow?.bodyText).toContain("--- stderr ---");

    const sumFailureRow = rows.find((row) => row.id === "step:2:summarization");
    expect(sumFailureRow?.bodyText).toContain(
      "details: exit=1 | status=ERROR | reason=ABORTED | agy=PERMISSION_BLOCKED | denied=read_file (ReadFile)"
    );

    const handlerFailureRow = rows.find(
      (row) => row.id === "step:3:att:1:handler:failure"
    );

    expect(handlerFailureRow?.bodyText).toContain(
      "details: exit=0 | status=SUCCESS | denied=write_file (WriteFile)"
    );
  });
});

describe("Agent Questions and wait/active duration accordion rendering", () => {
  test("renders prompt badge wait breakdown, ACP meta active/wait (without turns/agent), Depth 1 and Depth 3 :questions nodes, expand-all registration, and severity tinting", () => {
    const run = makeRun([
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
          conversationId: "conv-1",
          response: makeText("Done"),
          stderr: null,
          humanWaitMs: 45_000,
          activeExecutionMs: 8000,
          agentQuestions: [
            {
              round: 1,
              askedAt: "2026-12-23T10:15:05.000Z",
              resolvedAt: "2026-12-23T10:15:50.000Z",
              waitMs: 45_000,
              precedingContext: makeText("Considering options..."),
              outcome: "answered",
              questions: [
                {
                  prompt: "Which strategy?",
                  selectionMode: "single",
                  options: ["A", "B"],
                  allowOther: true,
                  answer: {
                    status: "answered",
                    selectedOptions: ["B"],
                    otherText: null,
                  },
                },
              ],
            },
          ],
          failure: null,
          summarization: null,
        },
      },
      {
        sequence: 2,
        stepName: "test",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:53.000Z",
        finishedAt: "2026-12-23T10:16:15.000Z",
        durationMs: 22_000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 1,
              command: "bun test",
              startedAt: "2026-12-23T10:15:53.000Z",
              finishedAt: "2026-12-23T10:15:55.000Z",
              durationMs: 2000,
              outcome: {
                status: "failed",
                exitCode: 1,
                signal: null,
                stdout: makeText(""),
                stderr: makeText("failed"),
              },
              outcomeHandler: {
                handlerAction: "prompt",
                branch: "onFail",
                model: "claude-sonnet-4",
                permissions: "accept-edits",
                promptSource: { source: "inline" },
                slashCommands: [],
                includedPreamble: false,
                conversationId: "conv-2",
                status: "failed",
                startedAt: "2026-12-23T10:15:55.000Z",
                finishedAt: "2026-12-23T10:16:15.000Z",
                durationMs: 20_000,
                response: null,
                stderr: null,
                humanWaitMs: 12_000,
                activeExecutionMs: 8000,
                agentQuestions: [
                  {
                    round: 1,
                    askedAt: "2026-12-23T10:16:00.000Z",
                    resolvedAt: "2026-12-23T10:16:12.000Z",
                    waitMs: 12_000,
                    precedingContext: null,
                    outcome: "interrupted",
                    questions: [
                      {
                        prompt: "Should I update snapshots?",
                        selectionMode: "single",
                        options: ["Yes", "No"],
                        allowOther: false,
                        answer: { status: "unanswered" },
                      },
                    ],
                  },
                ],
                failure: {
                  kind: "interrupted",
                  message: "Interrupted while waiting",
                  exitCode: null,
                  status: null,
                  finishedReason: "cancelled",
                  agyError: null,
                  deniedActions: [],
                  stdout: makeText(""),
                  stderr: makeText(""),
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
    ]);

    const allExpanded = buildAllExpandedNodes(run);
    expect(allExpanded.has("step:1:questions")).toBe(true);
    expect(allExpanded.has("step:2:att:1:handler:questions")).toBe(true);

    const rows = buildAccordionRows(run, allExpanded);

    // Step 1 badge and meta
    const step1 = rows.find((r) => r.id === "step:1");
    expect(step1?.meta).toBe("✓ prompt · claude-sonnet-4 · 53s (45s wait)");

    const step1Meta = rows.find((r) => r.id === "step:1:meta");
    expect(step1Meta?.label).toContain("active=8s · wait=45s");
    expect(step1Meta?.label).not.toContain("turns=");
    expect(step1Meta?.label).not.toContain("agent=");

    // Step 1 Depth 1 :questions node (accent tint for answered)
    const step1Questions = rows.find((r) => r.id === "step:1:questions");
    expect(step1Questions?.depth).toBe(1);
    expect(step1Questions?.color).toBe(PALETTE.accent);
    expect(step1Questions?.bodyText).toContain("Round 1 (answered, 45s wait):");
    expect(step1Questions?.bodyText).toContain("Context:");
    expect(step1Questions?.bodyText).toContain("Considering options...");
    expect(step1Questions?.bodyText).toContain(
      "Q1 (single-select): Which strategy?"
    );
    expect(step1Questions?.bodyText).toContain("Answer: B");

    // Step 2 prompt outcome handler badge, meta, and Depth 3 :questions node (warning tint for interrupted)
    const handlerRow = rows.find((r) => r.id === "step:2:att:1:handler");
    expect(handlerRow?.meta).toBe("✗ 20s (12s wait)");

    const handlerMeta = rows.find((r) => r.id === "step:2:att:1:handler:meta");
    expect(handlerMeta?.label).toContain("active=8s · wait=12s");
    expect(handlerMeta?.label).not.toContain("turns=");

    const handlerQuestions = rows.find(
      (r) => r.id === "step:2:att:1:handler:questions"
    );

    expect(handlerQuestions?.depth).toBe(3);
    expect(handlerQuestions?.color).toBe(PALETTE.warning);
    expect(handlerQuestions?.bodyText).toContain(
      "Round 1 (interrupted, 12s wait):"
    );
    expect(handlerQuestions?.bodyText).toContain("Answer: (unanswered)");
  });

  test("auto-expands :questions on unattended-agent-question failure and interrupted waiting/interrupted rounds across prompt Steps and prompt Outcome Handlers", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "unattended-step",
        stepType: "prompt",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:05.000Z",
        durationMs: 5000,
        detail: {
          stepType: "prompt",
          model: "claude-sonnet-4",
          permissions: "accept-edits",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-1",
          response: null,
          stderr: null,
          humanWaitMs: 0,
          activeExecutionMs: 5000,
          agentQuestions: [
            {
              round: 1,
              askedAt: "2026-12-23T10:15:04.000Z",
              resolvedAt: "2026-12-23T10:15:04.050Z",
              precedingContext: null,
              outcome: "unattended-rejected",
              questions: [
                {
                  prompt: "Confirm destructive change?",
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
            message: "Unattended agent question",
            exitCode: 1,
            status: null,
            finishedReason: "cancelled",
            agyError: null,
            deniedActions: [],
            stdout: makeText(""),
            stderr: makeText(""),
          },
          summarization: null,
        },
      },
      {
        sequence: 2,
        stepName: "interrupted-step",
        stepType: "prompt",
        visit: 1,
        status: "interrupted",
        startedAt: "2026-12-23T10:15:05.000Z",
        finishedAt: "2026-12-23T10:15:15.000Z",
        durationMs: 10_000,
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
          humanWaitMs: 4000,
          activeExecutionMs: 6000,
          agentQuestions: [
            {
              round: 1,
              askedAt: "2026-12-23T10:15:11.000Z",
              precedingContext: null,
              outcome: "waiting",
              questions: [
                {
                  prompt: "Pick target branch?",
                  selectionMode: "single",
                  options: ["main", "develop"],
                  allowOther: false,
                  answer: { status: "unanswered" },
                },
              ],
            },
          ],
          failure: null,
          summarization: null,
        },
      },
      {
        sequence: 3,
        stepName: "test",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:15.000Z",
        finishedAt: "2026-12-23T10:15:25.000Z",
        durationMs: 10_000,
        detail: {
          stepType: "command",
          maxRetries: 0,
          attempts: [
            {
              attempt: 1,
              maxAttempts: 1,
              command: "bun test",
              startedAt: "2026-12-23T10:15:15.000Z",
              finishedAt: "2026-12-23T10:15:20.000Z",
              durationMs: 5000,
              outcome: {
                status: "failed",
                exitCode: 1,
                signal: null,
                stdout: makeText(""),
                stderr: makeText("boom"),
              },
              outcomeHandler: {
                handlerAction: "prompt",
                branch: "onFail",
                model: "claude-sonnet-4",
                permissions: "accept-edits",
                promptSource: { source: "inline" },
                slashCommands: [],
                includedPreamble: false,
                conversationId: "conv-3",
                status: "failed",
                startedAt: "2026-12-23T10:15:20.000Z",
                finishedAt: "2026-12-23T10:15:25.000Z",
                durationMs: 5000,
                response: null,
                stderr: null,
                humanWaitMs: 0,
                activeExecutionMs: 5000,
                agentQuestions: [
                  {
                    round: 1,
                    askedAt: "2026-12-23T10:15:24.000Z",
                    resolvedAt: "2026-12-23T10:15:24.050Z",
                    precedingContext: null,
                    outcome: "unattended-rejected",
                    questions: [
                      {
                        prompt: "Reset fixtures?",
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
                  message: "Unattended handler question",
                  exitCode: 1,
                  status: null,
                  finishedReason: "cancelled",
                  agyError: null,
                  deniedActions: [],
                  stdout: makeText(""),
                  stderr: makeText(""),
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
    ]);

    const expanded = buildDefaultExpandedNodes(run);

    expect(expanded.has("step:1:questions")).toBe(true);
    expect(expanded.has("step:1:failure")).toBe(true);
    expect(expanded.has("step:2:questions")).toBe(true);
    expect(expanded.has("step:3:att:1:handler:questions")).toBe(true);
    expect(expanded.has("step:3:att:1:handler:failure")).toBe(true);

    const rows = buildAccordionRows(run, expanded);
    const step1Questions = rows.find((r) => r.id === "step:1:questions");
    expect(step1Questions?.color).toBe(PALETTE.failed);

    const step2Questions = rows.find((r) => r.id === "step:2:questions");
    expect(step2Questions?.color).toBe(PALETTE.warning);
  });

  test("auto-expands :questions on a multi-attempt command Step when attempt 1 failed and attempt 2's onSuccess prompt Outcome Handler failed with unattended-agent-question", () => {
    const run = makeRun([
      {
        sequence: 1,
        stepName: "test",
        stepType: "command",
        visit: 1,
        status: "failed",
        startedAt: "2026-12-23T10:15:00.000Z",
        finishedAt: "2026-12-23T10:15:20.000Z",
        durationMs: 20_000,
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
                stdout: makeText(""),
                stderr: makeText("flaky failure"),
              },
              outcomeHandler: null,
            },
            {
              attempt: 2,
              maxAttempts: 2,
              command: "bun test",
              startedAt: "2026-12-23T10:15:05.000Z",
              finishedAt: "2026-12-23T10:15:10.000Z",
              durationMs: 5000,
              outcome: {
                status: "succeeded",
                exitCode: 0,
                stdout: makeText("all passed"),
                stderr: makeText(""),
              },
              outcomeHandler: {
                handlerAction: "prompt",
                branch: "onSuccess",
                model: "claude-sonnet-4",
                permissions: "accept-edits",
                promptSource: { source: "inline" },
                slashCommands: [],
                includedPreamble: false,
                conversationId: "conv-on-success",
                status: "failed",
                startedAt: "2026-12-23T10:15:10.000Z",
                finishedAt: "2026-12-23T10:15:20.000Z",
                durationMs: 10_000,
                response: null,
                stderr: null,
                humanWaitMs: 0,
                activeExecutionMs: 10_000,
                agentQuestions: [
                  {
                    round: 1,
                    askedAt: "2026-12-23T10:15:15.000Z",
                    resolvedAt: "2026-12-23T10:15:15.050Z",
                    precedingContext: null,
                    outcome: "unattended-rejected",
                    questions: [
                      {
                        prompt: "Deploy now?",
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
                  message: "Unattended onSuccess question",
                  exitCode: 1,
                  status: null,
                  finishedReason: "cancelled",
                  agyError: null,
                  deniedActions: [],
                  stdout: makeText(""),
                  stderr: makeText(""),
                },
                nextAction: null,
              },
            },
          ],
          transition: {
            action: "outcome-handler-failed",
            branch: "onSuccess",
            handlerAction: "prompt",
          },
        },
      },
    ]);

    const expanded = buildDefaultExpandedNodes(run);

    expect(expanded.has("step:1:att:1")).toBe(true);
    expect(expanded.has("step:1:att:2")).toBe(true);
    expect(expanded.has("step:1:att:2:handler")).toBe(true);
    expect(expanded.has("step:1:att:2:handler:questions")).toBe(true);
    expect(expanded.has("step:1:att:2:handler:failure")).toBe(true);
  });

  test("renders Slash Commands metadata row on prompt Steps and prompt Outcome Handlers only when non-empty", () => {
    const run = makeRun(
      [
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
            promptSource: { source: "inline" },
            slashCommands: ["/tdd", "/browser"],
            includedPreamble: true,
            conversationId: "conv-1",
            response: makeText("Verified."),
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
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 10_000,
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
                  stdout: makeText("ok"),
                  stderr: makeText(""),
                },
                outcomeHandler: {
                  handlerAction: "prompt",
                  branch: "onSuccess",
                  model: "gemini-2.5-pro",
                  permissions: "auto",
                  promptSource: { source: "inline" },
                  slashCommands: ["/browser"],
                  startedAt: "2026-12-23T10:15:15.000Z",
                  finishedAt: "2026-12-23T10:15:20.000Z",
                  durationMs: 5000,
                  status: "succeeded",
                  includedPreamble: false,
                  conversationId: "conv-2",
                  response: makeText("Checked."),
                  stderr: null,
                  humanWaitMs: 0,
                  activeExecutionMs: 5000,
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
          startedAt: "2026-12-23T10:15:20.000Z",
          finishedAt: "2026-12-23T10:15:25.000Z",
          durationMs: 5000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: false,
            conversationId: null,
            response: makeText("Done."),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 5000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
      ],
      "succeeded"
    );

    const rows = buildAccordionRows(run, buildAllExpandedNodes(run));

    const step1SlashRow = rows.find((r) => r.id === "step:1:slash-commands");
    expect(step1SlashRow).toMatchObject({
      parentId: "step:1",
      depth: 1,
      collapsible: false,
      label: "Slash Commands: /tdd, /browser",
      color: PALETTE.textMuted,
    });

    const handlerSlashRow = rows.find(
      (r) => r.id === "step:2:att:1:handler:slash-commands"
    );

    expect(handlerSlashRow).toMatchObject({
      parentId: "step:2:att:1:handler",
      depth: 3,
      collapsible: false,
      label: "Slash Commands: /browser",
      color: PALETTE.textMuted,
    });

    expect(rows.find((r) => r.id === "step:3:slash-commands")).toBeUndefined();
    expect(
      rows.filter(
        (r) => r.parentId === "step:3" && r.label.includes("Slash Commands")
      )
    ).toHaveLength(0);
  });

  test("displays (isolated) on conv metadata only for isolated-override steps inside a shared Run", () => {
    const sharedRun = makeRun(
      [
        {
          sequence: 1,
          stepName: "verify",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:10.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            conversation: "shared",
            model: "gemini-2.5-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-shared-1",
            response: makeText("Verified."),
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
          stepName: "ship",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            conversation: "isolated",
            model: "gemini-2.5-flash",
            permissions: "auto",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-iso-2",
            response: makeText("Shipped."),
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
      ],
      "succeeded"
    );

    const sharedRows = buildAccordionRows(
      sharedRun,
      buildAllExpandedNodes(sharedRun)
    );

    const verifyMeta = sharedRows.find((r) => r.id === "step:1:meta");
    expect(verifyMeta?.label).toContain("conv=conv-shared-1");
    expect(verifyMeta?.label).not.toContain("(isolated)");

    const shipMeta = sharedRows.find((r) => r.id === "step:2:meta");
    expect(shipMeta?.label).toContain("conv=conv-iso-2 (isolated)");

    const [, isolatedStep] = sharedRun.steps;

    if (isolatedStep === undefined) {
      throw new Error("Expected isolated step");
    }

    const uniformIsolatedRun: RunWithSteps = {
      ...sharedRun,
      conversation: "isolated",
      sharedConversationId: null,
      steps: [isolatedStep],
    };

    const isoRows = buildAccordionRows(
      uniformIsolatedRun,
      buildAllExpandedNodes(uniformIsolatedRun)
    );

    const isoMeta = isoRows.find((r) => r.id === "step:2:meta");
    expect(isoMeta?.label).toContain("conv=conv-iso-2");
    expect(isoMeta?.label).not.toContain("(isolated)");
  });
});
