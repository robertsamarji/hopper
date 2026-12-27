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

  it("progressively upserts waiting rounds with 64 KiB tail-capped precedingContext and survives hard kills", async () => {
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

    recorder.onEvent({
      type: "step-started",
      at: "2026-05-01T12:00:00.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
    });

    const oversizedContext = `DROPPED_HEAD${"c".repeat(RUN_CAPTURE_MAX_CHARS)}KEPT_TAIL`;

    recorder.onEvent({
      type: "agent-question-asked",
      at: "2026-05-01T12:00:05.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      attended: true,
      round: {
        round: 1,
        askedAt: "2026-05-01T12:00:05.000Z",
        precedingContext: {
          text: oversizedContext,
          truncated: false,
          omittedChars: 0,
        },
        outcome: "waiting",
        questions: [
          {
            prompt: "Which database driver?",
            selectionMode: "single",
            options: ["bun:sqlite", "pg"],
            allowOther: true,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    // Concurrent reader sees live "waiting" round with 64 KiB truncateTail cap.
    const whileWaiting = store.getRun(runId);

    if (whileWaiting === null) {
      throw new Error("Expected run while waiting.");
    }

    expect(whileWaiting.humanWaitMs).toBe(0);
    const waitingDetail = whileWaiting.steps[0]?.detail;

    if (waitingDetail?.stepType !== "prompt") {
      throw new Error("Expected prompt step detail while waiting.");
    }

    expect(waitingDetail.agentQuestions).toHaveLength(1);
    const [round1] = waitingDetail.agentQuestions;

    if (round1 === undefined || round1.precedingContext === null) {
      throw new Error("Expected waiting round with precedingContext.");
    }

    expect(round1.outcome).toBe("waiting");
    expect(round1.precedingContext.truncated).toBe(true);
    expect(round1.precedingContext.text.length).toBe(RUN_CAPTURE_MAX_CHARS);
    expect(round1.precedingContext.text.endsWith("KEPT_TAIL")).toBe(true);
    expect(round1.precedingContext.text.startsWith("DROPPED_HEAD")).toBe(false);
    expect(round1.precedingContext.omittedChars).toBe(
      oversizedContext.length - RUN_CAPTURE_MAX_CHARS
    );
    expect(round1.questions[0]?.answer).toEqual({ status: "unanswered" });

    // Round 1 resolves -> immediately updates round, step humanWaitMs, and runs.human_wait_ms.
    recorder.onEvent({
      type: "agent-question-resolved",
      at: "2026-05-01T12:00:20.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      round: {
        round: 1,
        askedAt: "2026-05-01T12:00:05.000Z",
        resolvedAt: "2026-05-01T12:00:20.000Z",
        waitMs: 15_000,
        precedingContext: {
          text: oversizedContext,
          truncated: false,
          omittedChars: 0,
        },
        outcome: "answered",
        questions: [
          {
            prompt: "Which database driver?",
            selectionMode: "single",
            options: ["bun:sqlite", "pg"],
            allowOther: true,
            answer: {
              status: "answered",
              selectedOptions: ["bun:sqlite"],
              otherText: null,
            },
          },
        ],
      },
    });

    // Round 2 starts waiting, then simulate hard kill (no step-finished, no complete).
    recorder.onEvent({
      type: "agent-question-asked",
      at: "2026-05-01T12:00:25.000Z",
      sequence: 1,
      stepName: "implement",
      visit: 1,
      target: { kind: "prompt-step" },
      attended: true,
      round: {
        round: 2,
        askedAt: "2026-05-01T12:00:25.000Z",
        precedingContext: null,
        outcome: "waiting",
        questions: [
          {
            prompt: "Include migrations?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    // Re-open the database from disk to confirm crash survival of round 1 + live round 2.
    using reopenedStore = createRunStore({ dbPath });
    const afterCrash = reopenedStore.getRun(runId);

    if (afterCrash === null) {
      throw new Error("Expected persisted run after crash.");
    }

    expect(afterCrash.status).toBe("running");
    expect(afterCrash.humanWaitMs).toBe(15_000);

    const crashDetail = afterCrash.steps[0]?.detail;

    if (crashDetail?.stepType !== "prompt") {
      throw new Error("Expected prompt step detail after crash.");
    }

    expect(crashDetail.humanWaitMs).toBe(15_000);
    expect(crashDetail.activeExecutionMs).toBeNull();
    expect(crashDetail.agentQuestions).toHaveLength(2);
    const [persistedRound1, persistedRound2] = crashDetail.agentQuestions;

    if (
      persistedRound1 === undefined ||
      persistedRound1.precedingContext === null ||
      persistedRound2 === undefined
    ) {
      throw new Error("Expected both persisted rounds after crash.");
    }

    expect(persistedRound1.outcome).toBe("answered");
    expect(persistedRound1.precedingContext.truncated).toBe(true);
    expect(persistedRound1.precedingContext.text.length).toBe(
      RUN_CAPTURE_MAX_CHARS
    );
    expect(persistedRound1.questions[0]?.answer).toEqual({
      status: "answered",
      selectedOptions: ["bun:sqlite"],
      otherText: null,
    });
    expect(persistedRound2.outcome).toBe("waiting");
  });

  it("persists all resolved question outcomes, early conversationId on session/new failure, and final activeExecutionMs", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
    const now = (): Date => new Date(clockMs);

    using store = createRunStore({ dbPath, now });

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: "/tmp/hopper",
      pipelineName: "default",
      conversation: "isolated",
      trigger: "issue",
      issueContext,
      now,
    });

    const runId = recorder.runId ?? "";

    // Step 1: prompt step with early conversationId, declined round, then answered round -> succeeds.
    recorder.onEvent({
      type: "step-started",
      at: "2026-05-01T12:00:00.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet-4",
      permissions: "plan",
      promptSource: { source: "inline" },
    });

    recorder.onEvent({
      type: "prompt-session-established",
      at: "2026-05-01T12:00:00.500Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      target: { kind: "prompt-step" },
      conversationId: "conv-early-step-1",
    });

    const afterSessionNew = store.getRun(runId)?.steps[0]?.detail;

    if (afterSessionNew?.stepType !== "prompt") {
      throw new Error("Expected prompt step detail after session/new.");
    }

    expect(afterSessionNew.conversationId).toBe("conv-early-step-1");

    recorder.onEvent({
      type: "agent-question-resolved",
      at: "2026-05-01T12:00:10.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      target: { kind: "prompt-step" },
      round: {
        round: 1,
        askedAt: "2026-05-01T12:00:02.000Z",
        resolvedAt: "2026-05-01T12:00:10.000Z",
        waitMs: 8000,
        precedingContext: null,
        outcome: "declined",
        questions: [
          {
            prompt: "Need docs?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "skipped" },
          },
        ],
      },
    });

    recorder.onEvent({
      type: "step-finished",
      at: "2026-05-01T12:00:15.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      status: "failed",
      durationMs: 15_000,
      humanWaitMs: 8000,
      activeExecutionMs: 7000,
      includedPreamble: true,
      mainTurn: null,
      failure: {
        ok: false,
        kind: "agy-error",
        message: "Prompt failed after session/new",
        exitCode: 1,
        status: null,
        finishedReason: null,
        agyError: null,
        deniedActions: [],
        stdout: "",
        stderr: "boom",
      },
      summarization: null,
    });

    // Step 2: command step with prompt outcome handler -> early conversationId, unattended-rejected + interrupted rounds.
    recorder.onEvent({
      type: "step-started",
      at: "2026-05-01T12:00:15.000Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      stepType: "command",
      maxRetries: 1,
    });

    recorder.onEvent({
      type: "command-attempt-started",
      at: "2026-05-01T12:00:15.000Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      attempt: 1,
      maxAttempts: 2,
      command: "bun test",
    });

    recorder.onEvent({
      type: "command-attempt-finished",
      at: "2026-05-01T12:00:16.000Z",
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
        stdout: "",
        stderr: "failed",
      },
    });

    recorder.onEvent({
      type: "outcome-handler-started",
      at: "2026-05-01T12:00:16.000Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      attempt: 1,
      branch: "onFail",
      handlerAction: "prompt",
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
    });

    recorder.onEvent({
      type: "prompt-session-established",
      at: "2026-05-01T12:00:16.200Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 1,
        maxAttempts: 2,
      },
      conversationId: "conv-handler-early",
    });

    recorder.onEvent({
      type: "agent-question-resolved",
      at: "2026-05-01T12:00:20.000Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 1,
        maxAttempts: 2,
      },
      round: {
        round: 1,
        askedAt: "2026-05-01T12:00:17.000Z",
        resolvedAt: "2026-05-01T12:00:20.000Z",
        waitMs: 3000,
        precedingContext: null,
        outcome: "interrupted",
        questions: [
          {
            prompt: "Keep existing fixture?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    // Also test unattended-rejected round (no waitMs field).
    recorder.onEvent({
      type: "agent-question-resolved",
      at: "2026-05-01T12:00:21.000Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 1,
        maxAttempts: 2,
      },
      round: {
        round: 2,
        askedAt: "2026-05-01T12:00:21.000Z",
        resolvedAt: "2026-05-01T12:00:21.000Z",
        precedingContext: null,
        outcome: "unattended-rejected",
        questions: [
          {
            prompt: "Proceed without tty?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "unanswered" },
          },
        ],
      },
    });

    recorder.onEvent({
      type: "outcome-handler-finished",
      at: "2026-05-01T12:00:22.000Z",
      sequence: 2,
      stepName: "test",
      visit: 1,
      attempt: 1,
      branch: "onFail",
      handlerAction: "prompt",
      durationMs: 6000,
      humanWaitMs: 3000,
      activeExecutionMs: 3000,
      includedPreamble: false,
      result: {
        ok: false,
        kind: "interrupted",
        message: "Interrupted",
        exitCode: null,
        status: null,
        finishedReason: "cancelled",
        agyError: null,
        deniedActions: [],
        stdout: "",
        stderr: "",
      },
    });

    clockMs = Date.parse("2026-05-01T12:00:22.000Z");

    recorder.complete({
      ok: false,
      kind: "interrupted",
      stepName: "test",
      message: "Interrupted",
      issueContext,
      sharedConversationId: null,
      completedSteps: [],
      runContext: [],
    });

    const saved = store.getRun(runId);

    if (saved === null) {
      throw new Error("Expected saved run.");
    }

    expect(saved.status).toBe("interrupted");
    expect(saved.humanWaitMs).toBe(11_000);

    const step1 = saved.steps[0]?.detail;

    if (step1?.stepType !== "prompt") {
      throw new Error("Expected prompt step 1.");
    }

    expect(step1.conversationId).toBe("conv-early-step-1");
    expect(step1.humanWaitMs).toBe(8000);
    expect(step1.activeExecutionMs).toBe(7000);
    expect(step1.agentQuestions[0]?.outcome).toBe("declined");

    const step2 = saved.steps[1]?.detail;

    if (step2?.stepType !== "command") {
      throw new Error("Expected command step 2.");
    }

    const handler = step2.attempts[0]?.outcomeHandler;

    if (handler?.handlerAction !== "prompt") {
      throw new Error("Expected prompt outcome handler.");
    }

    expect(handler.conversationId).toBe("conv-handler-early");
    expect(handler.humanWaitMs).toBe(3000);
    expect(handler.activeExecutionMs).toBe(3000);
    expect(handler.agentQuestions.map((round) => round.outcome)).toEqual([
      "interrupted",
      "unattended-rejected",
    ]);
  });

  it("propagates reconciled humanWaitMs deltas to runs.human_wait_ms and ignores unknown prompt targets", async () => {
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

    recorder.onEvent({
      type: "step-started",
      at: "2026-05-01T12:00:00.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      model: "claude-sonnet-4",
      permissions: "plan",
      promptSource: { source: "inline" },
    });

    // Event targeting mismatched outcome-handler on a prompt step must not drift runs.human_wait_ms.
    recorder.onEvent({
      type: "agent-question-resolved",
      at: "2026-05-01T12:00:05.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      target: {
        kind: "outcome-handler",
        branch: "onFail",
        attempt: 1,
        maxAttempts: 1,
      },
      round: {
        round: 1,
        askedAt: "2026-05-01T12:00:01.000Z",
        resolvedAt: "2026-05-01T12:00:05.000Z",
        waitMs: 4000,
        precedingContext: null,
        outcome: "declined",
        questions: [],
      },
    });

    expect(store.getRun(runId)?.humanWaitMs).toBe(0);

    // Step finishes with a higher reconciled humanWaitMs -> runs.human_wait_ms reflects it.
    recorder.onEvent({
      type: "step-finished",
      at: "2026-05-01T12:00:10.000Z",
      sequence: 1,
      stepName: "plan",
      visit: 1,
      stepType: "prompt",
      status: "succeeded",
      durationMs: 10_000,
      humanWaitMs: 6000,
      activeExecutionMs: 4000,
      includedPreamble: true,
      mainTurn: {
        conversationId: "conv-1",
        response: "Done",
        stderr: "",
        humanWaitMs: 6000,
        activeExecutionMs: 4000,
      },
      failure: null,
      summarization: null,
    });

    expect(store.getRun(runId)?.humanWaitMs).toBe(6000);
  });

  it("integrates with runPipeline to expose live waiting rounds mid-prompt and finalize wait/active timings", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const issueContext = makeIssueContext();

    let clockMs = Date.parse("2026-05-01T12:00:00.000Z");
    const now = (): Date => new Date(clockMs);

    using store = createRunStore({ dbPath, now });

    const recorder = createRunRecorder({
      store,
      repo: "Acme/Hopper",
      projectRoot: dir,
      pipelineName: "aq-live",
      conversation: "isolated",
      trigger: "issue",
      issueContext,
      now,
    });

    const runId = recorder.runId ?? "";

    const observedSnapshots: {
      waitingOutcome: string | null;
      earlyConversationId: string | null;
    }[] = [];

    const result = await runPipeline({
      pipeline: {
        conversation: "isolated",
        steps: [
          {
            name: "implement",
            type: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Implement #{{issueNumber}}" },
            addToContext: { mode: "none" },
          },
        ],
      },
      issueNumber: 68,
      repo: { owner: "Acme", repo: "Hopper" },
      auth: { kind: "gh-cli" },
      projectRoot: dir,
      promptSnapshot: new Map(),
      issueContext,
      now,
      onEvent: recorder.onEvent,
      agentQuestionPolicy: {
        mode: "attended",
        promptQuestions: async (promptOptions) => {
          // Inspect SQLite while the user is answering the question.
          const liveRun = store.getRun(runId);
          const liveDetail = liveRun?.steps[0]?.detail;

          if (liveDetail?.stepType === "prompt") {
            observedSnapshots.push({
              earlyConversationId: liveDetail.conversationId,
              waitingOutcome: liveDetail.agentQuestions[0]?.outcome ?? null,
            });
          }

          clockMs += 12_000;

          return await Promise.resolve({
            status: "completed",
            answers: promptOptions.questions.map((question) => ({
              status: "answered" as const,
              question,
              selectedConstValues: ["SQLite"],
              otherText: null,
            })),
            wireResponse: {
              action: "accept",
              content: { q1: "SQLite" },
            },
            scrollbackLines: ["  Q1: Which store? -> SQLite"],
          });
        },
      },
      runAgyAcpTurn: async (options) => {
        clockMs += 1000;
        await options.onSessionEstablished?.("conv-live-aq");
        clockMs += 2000;
        await options.onAskQuestion?.({
          id: 1,
          sessionId: "conv-live-aq",
          toolCallId: "tool-1",
          message: "Which store?",
          round: 1,
          precedingContext: "Need storage choice before editing.",
          questions: [
            {
              index: 1,
              key: "q1",
              otherKey: null,
              prompt: "Which store?",
              selectionMode: "single",
              options: [{ constValue: "SQLite", title: "SQLite" }],
            },
          ],
        });
        clockMs += 3000;

        return {
          ok: true,
          conversationId: "conv-live-aq",
          response: "Implemented with SQLite.",
          stderr: "",
          humanWaitMs: 12_000,
          activeExecutionMs: 6000,
        };
      },
    });

    recorder.complete(result);

    expect(result.ok).toBe(true);
    expect(observedSnapshots).toEqual([
      {
        earlyConversationId: "conv-live-aq",
        waitingOutcome: "waiting",
      },
    ]);

    const saved = store.getRun(runId);
    expect(saved?.status).toBe("succeeded");
    expect(saved?.humanWaitMs).toBe(12_000);
    expect(saved?.durationMs).toBe(18_000);

    const detail = saved?.steps[0]?.detail;
    expect(detail?.stepType).toBe("prompt");

    if (detail?.stepType === "prompt") {
      expect(detail.conversationId).toBe("conv-live-aq");
      expect(detail.humanWaitMs).toBe(12_000);
      expect(detail.activeExecutionMs).toBe(6000);
      expect(detail.agentQuestions).toHaveLength(1);
      expect(detail.agentQuestions[0]?.outcome).toBe("answered");
    }
  });
});
