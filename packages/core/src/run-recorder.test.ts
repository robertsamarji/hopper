import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type { PipelineEvent, RunPipelineResult } from "./pipeline-runner.ts";
import {
  createRunIssueSnapshot,
  createRunRecorder,
  RUN_CAPTURE_MAX_CHARS,
  truncateHead,
  truncateTail,
} from "./run-recorder.ts";
import { createRunStore } from "./run-store.ts";

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "hopper-run-recorder-test-")
  );

  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map(async (dir) => {
      await chmod(dir, 0o755).catch(() => {
        // Ignore if already removed or inaccessible.
      });
      await rm(dir, { recursive: true, force: true });
    })
  );
});

const makeIssueContext = (): GitHubIssueContext => ({
  issue: {
    number: 68,
    url: "https://github.com/Acme/Hopper/issues/68",
    title: "Implement Run Store",
    state: "OPEN",
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    labels: ["ready-for-agent"],
    body: "Very long issue body that must NOT be persisted in the snapshot",
    comments: [
      {
        author: "alice",
        timestamp: "2026-05-01T00:00:00Z",
        body: "Comment body that must NOT be persisted",
      },
    ],
  },
  parent: {
    number: 65,
    url: "https://github.com/Acme/Hopper/issues/65",
    title: "Parent Spec",
    state: "OPEN",
    issueType: "Feature",
    subIssuesSummary: { total: 6 },
    issueDependenciesSummary: { blockedBy: 0 },
    labels: [],
    body: "Parent body",
    comments: [],
  },
});

describe("truncation helpers", () => {
  it("applies 64 KiB head truncation keeping the beginning", () => {
    expect(RUN_CAPTURE_MAX_CHARS).toBe(65_536);

    const exact = "a".repeat(RUN_CAPTURE_MAX_CHARS);
    expect(truncateHead(exact)).toEqual({
      text: exact,
      truncated: false,
      omittedChars: 0,
    });

    const over = `START${"x".repeat(RUN_CAPTURE_MAX_CHARS)}END`;
    const result = truncateHead(over);
    expect(result.truncated).toBe(true);
    expect(result.omittedChars).toBe(8);
    expect(result.text.length).toBe(RUN_CAPTURE_MAX_CHARS);
    expect(result.text.startsWith("START")).toBe(true);
    expect(result.text.endsWith("END")).toBe(false);
  });

  it("applies 64 KiB tail truncation keeping the end", () => {
    const exact = "b".repeat(RUN_CAPTURE_MAX_CHARS);
    expect(truncateTail(exact)).toEqual({
      text: exact,
      truncated: false,
      omittedChars: 0,
    });

    const over = `START${"y".repeat(RUN_CAPTURE_MAX_CHARS)}END`;
    const result = truncateTail(over);
    expect(result.truncated).toBe(true);
    expect(result.omittedChars).toBe(8);
    expect(result.text.length).toBe(RUN_CAPTURE_MAX_CHARS);
    expect(result.text.endsWith("END")).toBe(true);
    expect(result.text.startsWith("START")).toBe(false);
  });
});

describe("createRunIssueSnapshot", () => {
  it("captures lightweight issue metadata without body or comments", () => {
    const snapshot = createRunIssueSnapshot(makeIssueContext());
    expect(snapshot).toEqual({
      number: 68,
      title: "Implement Run Store",
      url: "https://github.com/Acme/Hopper/issues/68",
      labels: ["ready-for-agent"],
      issueType: "Task",
      parentNumber: 65,
    });
    expect("body" in snapshot).toBe(false);
    expect("comments" in snapshot).toBe(false);
  });
});

const emitCommandRetryWithPromptHandler = (
  onEvent: (event: PipelineEvent) => void
): void => {
  onEvent({
    type: "step-started",
    at: "2026-05-01T12:00:05.000Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    stepType: "command",
    maxRetries: 1,
  });

  onEvent({
    type: "command-attempt-started",
    at: "2026-05-01T12:00:05.100Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    attempt: 1,
    maxAttempts: 2,
    command: "bun test",
  });

  onEvent({
    type: "command-attempt-finished",
    at: "2026-05-01T12:00:06.100Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    attempt: 1,
    durationMs: 1000,
    result: {
      ok: false,
      status: "failed",
      command: "bun test",
      exitCode: 1,
      signal: null,
      stdout: "1 fail",
      stderr: "AssertionError",
    },
  });

  onEvent({
    type: "outcome-handler-started",
    at: "2026-05-01T12:00:06.200Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    attempt: 1,
    branch: "onFail",
    handlerAction: "prompt",
    model: "claude-sonnet",
    permissions: "accept-edits",
    promptSource: { source: "inline" },
  });

  onEvent({
    type: "outcome-handler-finished",
    at: "2026-05-01T12:00:07.200Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    attempt: 1,
    branch: "onFail",
    handlerAction: "prompt",
    includedPreamble: false,
    durationMs: 1000,
    humanWaitMs: 0,
    activeExecutionMs: 1000,
    result: {
      ok: true,
      conversationId: "conv-shared-1",
      response: "Fixed the test",
      stderr: "",
    },
    nextAction: { action: "retry", maxRetries: 1 },
  });

  onEvent({
    type: "command-attempt-started",
    at: "2026-05-01T12:00:07.300Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    attempt: 2,
    maxAttempts: 2,
    command: "bun test",
  });

  onEvent({
    type: "command-attempt-finished",
    at: "2026-05-01T12:00:08.300Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    attempt: 2,
    durationMs: 1000,
    result: {
      ok: true,
      status: "succeeded",
      command: "bun test",
      exitCode: 0,
      stdout: "all pass",
      stderr: "",
    },
  });

  onEvent({
    type: "step-finished",
    at: "2026-05-01T12:00:08.400Z",
    sequence: 2,
    stepName: "test",
    visit: 1,
    stepType: "command",
    status: "succeeded",
    durationMs: 3400,
    attempts: 2,
    transition: { action: "continue", branch: "onSuccess" },
  });
};

describe("createRunRecorder", () => {
  it("progressively persists prompt steps, summarization, command retries, and nested outcome handlers", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
    const now = (): Date => new Date(clockMs);

    using store = createRunStore({ dbPath, now });
    const warnings: string[] = [];

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "shared",
      trigger: "issue",
      issueContext,
      now,
      onWarning: (message) => {
        warnings.push(message);
      },
    });

    expect(recorder.runId).not.toBeNull();
    expect(recorder.isDegraded()).toBe(false);
    const runId = recorder.runId ?? "";

    // Step 1: prompt with summarization
    recorder.onEvent({
      type: "step-started",
      at: "2026-05-01T12:00:01.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet",
      permissions: "plan",
      promptSource: { source: "file", path: "prompts/plan.md" },
    });

    // Mid-step check: step 1 is persisted as running
    expect(store.getRun(runId)?.steps[0]?.status).toBe("running");

    recorder.onEvent({
      type: "shared-conversation-established",
      at: "2026-05-01T12:00:02.000Z",
      conversationId: "conv-shared-1",
    });

    expect(store.getRun(runId)?.sharedConversationId).toBe("conv-shared-1");

    recorder.onEvent({
      type: "prompt-summarization-started",
      at: "2026-05-01T12:00:03.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      model: "claude-haiku",
      mainTurn: {
        conversationId: "conv-shared-1",
        response: "Full plan response",
        stderr: "agy info",
        humanWaitMs: 0,
        activeExecutionMs: 1500,
      },
    });

    const midSummaryRun = store.getRun(runId);
    const midSummaryDetail = midSummaryRun?.steps[0]?.detail;
    expect(midSummaryDetail?.stepType).toBe("prompt");

    if (midSummaryDetail?.stepType === "prompt") {
      expect(midSummaryDetail.response?.text).toBe("Full plan response");
      expect(midSummaryDetail.summarization?.status).toBe("running");
    }

    recorder.onEvent({
      type: "step-finished",
      at: "2026-05-01T12:00:04.000Z",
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
        conversationId: "conv-shared-1",
        response: "Full plan response",
        stderr: "agy info",
        humanWaitMs: 0,
        activeExecutionMs: 1500,
      },
      failure: null,
      summarization: {
        status: "succeeded",
        model: "claude-haiku",
        summary: "Concise summary",
        stderr: "",
        durationSeconds: 0.5,
        numTurns: 1,
      },
    });

    // Step 2: command with retry + prompt outcome handler
    emitCommandRetryWithPromptHandler(recorder.onEvent);

    clockMs = Date.parse("2026-05-01T12:00:10.000Z");

    const pipelineResult: RunPipelineResult = {
      ok: true,
      conversation: "shared",
      sharedConversationId: "conv-shared-1",
      issueContext,
      steps: [],
      runContext: [],
    };

    recorder.complete(pipelineResult);

    expect(warnings).toEqual([]);
    expect(recorder.isDegraded()).toBe(false);

    const saved = store.getRun(runId);

    if (saved === null) {
      throw new Error("Expected saved run to exist.");
    }

    expect(saved.status).toBe("succeeded");
    expect(saved.durationMs).toBe(10_000);
    expect(saved.failure).toBeNull();
    expect(saved.steps).toHaveLength(2);

    const step2Detail = saved.steps[1]?.detail;

    if (step2Detail?.stepType !== "command") {
      throw new Error("Expected command step detail.");
    }

    expect(step2Detail.attempts).toHaveLength(2);
    expect(step2Detail.attempts[0]?.outcomeHandler?.handlerAction).toBe(
      "prompt"
    );
    expect(step2Detail.attempts[0]?.outcomeHandler?.nextAction).toEqual({
      action: "retry",
      maxRetries: 1,
    });
    expect(step2Detail.transition).toEqual({
      action: "continue",
      branch: "onSuccess",
    });
  });

  it("preserves mainTurn on prompt-summarization-failed and applies head vs tail 64 KiB truncation", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    using store = createRunStore({ dbPath });

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "isolated",
      trigger: "issue",
      issueContext,
    });

    const runId = recorder.runId ?? "";
    const bigResponse = `HEAD_MARKER${"r".repeat(RUN_CAPTURE_MAX_CHARS)}TAIL_DROPPED`;
    const bigStderr = `HEAD_DROPPED${"e".repeat(RUN_CAPTURE_MAX_CHARS)}TAIL_MARKER`;

    recorder.onEvent({
      type: "step-started",
      at: "2026-05-01T12:00:00.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet",
      permissions: "auto",
      promptSource: { source: "inline" },
    });

    recorder.onEvent({
      type: "prompt-summarization-started",
      at: "2026-05-01T12:00:01.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      model: "claude-haiku",
      mainTurn: {
        conversationId: "conv-main-1",
        response: bigResponse,
        stderr: bigStderr,
        humanWaitMs: 0,
        activeExecutionMs: 2000,
      },
    });

    recorder.onEvent({
      type: "step-finished",
      at: "2026-05-01T12:00:02.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      stepType: "prompt",
      status: "failed",
      durationMs: 2000,
      humanWaitMs: 0,
      activeExecutionMs: 2000,
      includedPreamble: true,
      mainTurn: {
        conversationId: "conv-main-1",
        response: bigResponse,
        stderr: bigStderr,
        humanWaitMs: 0,
        activeExecutionMs: 2000,
      },
      failure: null,
      summarization: {
        status: "failed",
        model: "claude-haiku",
        failure: {
          ok: false,
          kind: "agy-error",
          message: "Summarization timed out",
          exitCode: 1,
          status: "error",
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          stdout: bigStderr,
          stderr: bigStderr,
        },
      },
    });

    recorder.complete({
      ok: false,
      kind: "prompt-summarization-failed",
      stepName: "implement",
      conversationId: "conv-main-1",
      mainTurn: {
        conversationId: "conv-main-1",
        response: bigResponse,
        stderr: bigStderr,
        humanWaitMs: 0,
        activeExecutionMs: 2000,
      },
      message: "Summarization failed",
      failure: {
        ok: false,
        kind: "agy-error",
        message: "Summarization timed out",
        exitCode: 1,
        status: "error",
        finishedReason: null,
        agyError: null,
        deniedActions: [],
        stdout: bigStderr,
        stderr: bigStderr,
      },
      issueContext,
      sharedConversationId: null,
      completedSteps: [],
      runContext: [],
    });

    const saved = store.getRun(runId);
    expect(saved?.status).toBe("failed");
    expect(saved?.failure?.kind).toBe("prompt-summarization-failed");

    const detail = saved?.steps[0]?.detail;
    expect(detail?.stepType).toBe("prompt");

    if (detail?.stepType === "prompt") {
      expect(detail.conversationId).toBe("conv-main-1");
      expect(detail.response?.truncated).toBe(true);
      expect(detail.response?.text.startsWith("HEAD_MARKER")).toBe(true);
      expect(detail.stderr?.truncated).toBe(true);
      expect(detail.stderr?.text.endsWith("TAIL_MARKER")).toBe(true);
      expect(detail.summarization?.status).toBe("failed");

      if (detail.summarization?.status === "failed") {
        expect(detail.summarization.failure.stderr.truncated).toBe(true);
        expect(
          detail.summarization.failure.stderr.text.endsWith("TAIL_MARKER")
        ).toBe(true);
      }
    }
  });

  it("transitions to degraded mode with a single warning if the run is externally deleted mid-run", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    using store = createRunStore({ dbPath });
    const warnings: string[] = [];

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "isolated",
      trigger: "issue",
      issueContext,
      onWarning: (message) => {
        warnings.push(message);
      },
    });

    const runId = recorder.runId ?? "";
    expect(store.deleteRuns([runId])).toEqual({
      deleted: true,
      deletedCount: 1,
    });

    const event: PipelineEvent = {
      type: "step-started",
      at: "2026-05-01T12:00:01.000Z",
      sequence: 1,
      stepName: "build",
      visit: 1,
      stepType: "command",
      maxRetries: 0,
    };

    recorder.onEvent(event);
    expect(recorder.isDegraded()).toBe(true);
    expect(warnings).toHaveLength(1);

    // Subsequent events and completion must remain silent no-ops.
    recorder.onEvent({
      type: "step-finished",
      at: "2026-05-01T12:00:02.000Z",
      sequence: 1,
      stepName: "build",
      visit: 1,
      stepType: "command",
      status: "succeeded",
      durationMs: 1000,
      attempts: 1,
      transition: { action: "continue", branch: "onSuccess" },
    });

    recorder.complete({
      ok: true,
      conversation: "isolated",
      issueContext,
      steps: [],
      runContext: [],
    });

    expect(warnings).toHaveLength(1);
  });

  it("starts in degraded mode without throwing when RunStore is corrupt", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    await writeFile(dbPath, "corrupt-bytes", "utf-8");

    using store = createRunStore({ dbPath });
    const warnings: string[] = [];

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "isolated",
      trigger: "issue",
      issueContext: makeIssueContext(),
      onWarning: (message) => {
        warnings.push(message);
      },
    });

    expect(recorder.runId).toBeNull();
    expect(recorder.isDegraded()).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "Run Store persistence disabled for this Run"
    );
    expect(warnings[0]).toContain(dbPath);
  });

  it("adapts degradation warning wording for flow-triggered Runs", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    await writeFile(dbPath, "corrupt-bytes", "utf-8");

    using store = createRunStore({ dbPath });
    const warnings: string[] = [];

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "isolated",
      trigger: "flow",
      flowId: "flow-20260509-070809-a1b2c3",
      issueContext: makeIssueContext(),
      onWarning: (message) => {
        warnings.push(message);
      },
    });

    expect(recorder.runId).toBeNull();
    expect(recorder.isDegraded()).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "Run Store persistence disabled for this Flow (corrupt-database):"
    );
    expect(warnings[0]).toContain(dbPath);
  });

  it("records interrupted status with null failure on interrupted pipeline result", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    using store = createRunStore({ dbPath });

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "isolated",
      trigger: "issue",
      issueContext,
    });

    const runId = recorder.runId ?? "";

    recorder.complete({
      ok: false,
      kind: "interrupted",
      stepName: "plan",
      message: 'Pipeline Run was interrupted during step "plan".',
      issueContext,
      sharedConversationId: null,
      completedSteps: [],
      runContext: [],
    });

    const saved = store.getRun(runId);
    expect(saved?.status).toBe("interrupted");
    expect(saved?.failure).toBeNull();
  });

  it("integrates with runPipeline to persist jump visits and command outcome handlers", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    using store = createRunStore({ dbPath });

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: dir,
      pipelineName: "jump-flow",
      conversation: "isolated",
      trigger: "issue",
      issueContext,
    });

    let commandRuns = 0;

    const result = await runPipeline({
      pipeline: {
        conversation: "isolated",
        steps: [
          {
            name: "draft",
            type: "prompt",
            model: "claude-sonnet",
            permissions: "plan",
            timeoutSeconds: 30,
            prompt: { source: "inline", text: "Work on #{{issueNumber}}" },
            addToContext: { mode: "none" },
          },
          {
            name: "verify",
            type: "command",
            command: "echo check",
            timeoutSeconds: 30,
            addToContext: { mode: "none" },
            onSuccess: { action: "continue" },
            onFail: {
              action: "command",
              command: "echo cleanup",
              timeoutSeconds: 30,
              // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler uses `then` as its schema key.
              then: { action: "jump", target: "draft", maxJumps: 2 },
            },
          },
        ],
      },
      issueNumber: 68,
      repo: { owner: "Acme", repo: "Hopper" },
      auth: { kind: "gh-cli" },
      projectRoot: dir,
      promptSnapshot: new Map(),
      issueContext,
      onEvent: recorder.onEvent,
      runAgyAcpTurn: async (options) => {
        await options.onSessionEstablished?.("conv-jump");

        return {
          ok: true,
          conversationId: "conv-jump",
          response: "Draft done",
          stderr: "",
          activeExecutionMs: 1000,
          humanWaitMs: 0,
        };
      },
      runCommandProcess: async (command) => {
        if (command === "echo cleanup") {
          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "cleaned",
            stderr: "",
          });
        }

        commandRuns += 1;

        if (commandRuns === 1) {
          return await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "first try failed",
          });
        }

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "second try ok",
          stderr: "",
        });
      },
    });

    recorder.complete(result);

    expect(result.ok).toBe(true);
    const saved = store.getRun(recorder.runId ?? "");
    expect(saved?.status).toBe("succeeded");
    expect(saved?.steps.map((s) => `${s.stepName}#${s.visit}`)).toEqual([
      "draft#1",
      "verify#1",
      "draft#2",
      "verify#2",
    ]);

    const firstVerify = saved?.steps[1]?.detail;
    expect(firstVerify?.stepType).toBe("command");

    if (firstVerify?.stepType === "command") {
      expect(firstVerify.transition).toEqual({
        action: "jump",
        target: "draft",
        maxJumps: 2,
        branch: "onFail",
      });
      expect(firstVerify.attempts[0]?.outcomeHandler?.handlerAction).toBe(
        "command"
      );
    }
  });
});
