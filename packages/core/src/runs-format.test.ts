import { describe, expect, test } from "bun:test";

import type { CapturedText, RunHeader, RunWithSteps } from "./run-store.ts";
import {
  formatLocalTimestamp,
  formatRunShowDocument,
  formatRunsTable,
  shouldUseAnsiColor,
} from "./runs-format.ts";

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
  failure: null,
  ...overrides,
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

    // When all runs have flowId === null, FLOW column collapses to header width (4 chars) + 2-space gap.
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

    // Columns should align across header and rows.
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
            includedPreamble: true,
            conversationId: "conv-shared-1",
            response: captured("Main turn plan text", true, 120),
            stderr: captured("agent debug warning", true, 45),
            durationSeconds: 18.5,
            numTurns: 3,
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

    // Header block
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

    // Prompt step canonical ordering & preserved main turn
    expect(doc).toContain("Step: plan");
    const sumFailedIdx = doc.indexOf("Summarization failed");
    const responseIdx = doc.indexOf("Response (main turn preserved):");

    const stderrIdx = doc.indexOf(
      "  Stderr:\n    [truncated: showing last 64 KiB"
    );

    expect(sumFailedIdx).toBeGreaterThan(-1);
    expect(responseIdx).toBeGreaterThan(sumFailedIdx);
    expect(stderrIdx).toBeGreaterThan(responseIdx);

    // Explicit head vs tail 64 KiB truncation banners
    expect(doc).toContain(
      "[truncated: showing first 64 KiB; 120 chars omitted from end]"
    );
    expect(doc).toContain(
      "[truncated: showing last 64 KiB; 45 chars omitted from start]"
    );

    // Jump visit heading
    expect(doc).toContain("Step: test (visit #2 via jump)");

    // Uniform Attempt k/N + non-exit-code badges + empty stream omission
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
            includedPreamble: true,
            conversationId: null,
            response: null,
            stderr: null,
            durationSeconds: null,
            numTurns: null,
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
            includedPreamble: true,
            conversationId: "conv-2",
            response: captured("Main turn output"),
            stderr: null,
            durationSeconds: 8,
            numTurns: 2,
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
                  includedPreamble: false,
                  conversationId: null,
                  status: "failed",
                  startedAt: "2026-12-23T10:15:25.000Z",
                  finishedAt: "2026-12-23T10:15:30.000Z",
                  durationMs: 5000,
                  response: null,
                  stderr: null,
                  durationSeconds: null,
                  numTurns: null,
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
});
