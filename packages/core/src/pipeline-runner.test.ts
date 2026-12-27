import { describe, expect, it } from "bun:test";

import type {
  AgyAcpTurnFailure,
  AgyAcpTurnSuccess,
  RunAgyAcpTurnOptions,
} from "./agy-acp.ts";
import type { AgyPromptProcessOptions } from "./agy-runner.ts";
import type {
  ShellCommandProcessOptions,
  ShellCommandProcessRunner,
} from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type {
  FetchGitHubIssueContextResult,
  GitHubIssueContext,
} from "./github-issue-preamble.ts";
import type {
  IsolatedPipeline,
  SharedPipeline,
} from "./hopper-config-schema.ts";
import { runPipeline } from "./pipeline-runner.ts";
import type { AgyAcpTurnRunner, PipelineEvent } from "./pipeline-runner.ts";
import { createSecretRedactor } from "./redaction.ts";
import { HOPPER_STEP_SUMMARIZATION_PROMPT } from "./run-context.ts";

const TEST_REPO = { owner: "robertsamarji", repo: "hopper" };

const TOKEN_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_pipeline_runner_secret_token",
  source: "hopper-env",
};

const makeIssueContext = (withParent: boolean): GitHubIssueContext => ({
  issue: {
    number: 44,
    url: "https://github.com/robertsamarji/hopper/issues/44",
    title: "Implement prompt steps ({{issue.number}} stays literal)",
    state: "OPEN",
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    labels: ["ready-for-agent"],
    body: "Untrusted body mentioning {{issue.number}}.",
    comments: [
      {
        author: "reviewer",
        timestamp: "2026-12-22T18:00:00Z",
        body: "Comment mentioning {{issue.number}}.",
      },
    ],
  },
  parent: withParent
    ? {
        number: 38,
        url: "https://github.com/robertsamarji/hopper/issues/38",
        title: "Parent Spec",
        state: "OPEN",
        issueType: "Feature",
        subIssuesSummary: { total: 0 },
        issueDependenciesSummary: { blockedBy: 0 },
        labels: ["spec"],
        body: "Parent spec requirements.",
        comments: [],
      }
    : null,
});

const createStaticIssueContextFetcher =
  (withParent: boolean) => async (): Promise<FetchGitHubIssueContextResult> =>
    await Promise.resolve({
      ok: true,
      context: makeIssueContext(withParent),
    });

interface RecordedAgyCall {
  args: string[];
  options: AgyPromptProcessOptions;
}

const succeedAcpTurn = async (
  options: RunAgyAcpTurnOptions,
  result: {
    conversationId: string;
    response: string;
    stderr?: string;
    activeExecutionMs?: number;
    humanWaitMs?: number;
  }
): Promise<AgyAcpTurnSuccess> => {
  await options.onSessionEstablished?.(result.conversationId);

  const stderr = result.stderr ?? "";

  if (stderr.length > 0) {
    options.onStderr?.(stderr);
  }

  return {
    ok: true,
    conversationId: result.conversationId,
    response: result.response,
    stderr,
    activeExecutionMs: result.activeExecutionMs ?? 100,
    humanWaitMs: result.humanWaitMs ?? 0,
  };
};

describe("runPipeline (Prompt Steps)", () => {
  it("runs isolated multi-step prompt Pipeline with fresh conversation and XML preamble on every turn", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Plan",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: {
            source: "inline",
            text: "Plan issue #{{issue.number}} ({{other.var}}).",
          },
          addToContext: { mode: "none" },
        },
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-xhigh",
          permissions: "auto",
          timeoutSeconds: 600,
          prompt: { source: "file", path: ".hopper/prompts/implement.md" },
          addToContext: { mode: "none" },
        },
      ],
    };

    const calls: RunAgyAcpTurnOptions[] = [];
    let turnIndex = 0;

    const runAgyAcpTurn: AgyAcpTurnRunner = async (options) => {
      calls.push(options);
      turnIndex += 1;

      return await succeedAcpTurn(options, {
        conversationId: `isolated-conv-${turnIndex}`,
        response: `Done turn ${turnIndex}`,
      });
    };

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map([
        [".hopper/prompts/implement.md", "Implement #{{issue.number}} now."],
      ]),
      fetchIssueContext: createStaticIssueContextFetcher(true),
      runAgyAcpTurn,
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);

    // Neither isolated turn passes conversationId
    expect(calls[0]?.conversationId).toBeUndefined();
    expect(calls[1]?.conversationId).toBeUndefined();

    // Each turn uses its own model, permissions, and timeout
    expect(calls[0]?.model).toBe("gemini-4-neon-high");
    expect(calls[0]?.permissions).toBe("plan");
    expect(calls[0]?.timeoutSeconds).toBe(120);
    expect(calls[1]?.model).toBe("gemini-4-neon-xhigh");
    expect(calls[1]?.permissions).toBe("auto");
    expect(calls[1]?.timeoutSeconds).toBe(600);

    // Both turns receive the XML preamble with target + parent issue
    expect(calls[0]?.promptText).toContain('<hopper-issue number="44"');
    expect(calls[0]?.promptText).toContain('<hopper-parent-issue number="38"');
    expect(calls[0]?.promptText).toContain("Plan issue #44 ({{other.var}}).");

    // Untrusted issue fields keep literal {{issue.number}} untouched
    expect(calls[0]?.promptText).toContain(
      "Untrusted body mentioning {{issue.number}}."
    );

    expect(calls[1]?.promptText).toContain('<hopper-issue number="44"');
    expect(calls[1]?.promptText).toContain('<hopper-parent-issue number="38"');
    expect(calls[1]?.promptText).toContain("Implement #44 now.");

    if (result.ok) {
      expect(result.conversation).toBe("isolated");
      expect(result.steps).toEqual([
        {
          stepName: "Plan",
          type: "prompt",
          conversationId: "isolated-conv-1",
          response: "Done turn 1",
          stderr: "",
          includedPreamble: true,
        },
        {
          stepName: "Implement",
          type: "prompt",
          conversationId: "isolated-conv-2",
          response: "Done turn 2",
          stderr: "",
          includedPreamble: true,
        },
      ]);
    }
  });

  it("runs shared multi-step prompt Pipeline capturing conversation_id on turn 1 and omitting preamble on turn 2+", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Analyze",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 180,
          prompt: { source: "inline", text: "Analyze #{{issue.number}}" },
        },
        {
          name: "Edit",
          type: "prompt",
          model: "gemini-helium-low",
          permissions: "accept-edits",
          timeoutSeconds: 300,
          prompt: { source: "inline", text: "Edit #{{issue.number}}" },
        },
        {
          name: "Finalize",
          type: "prompt",
          model: "gemini-4-neon-xhigh",
          permissions: "dangerously-skip",
          timeoutSeconds: 600,
          prompt: { source: "inline", text: "Finalize #{{issue.number}}" },
        },
      ],
    };

    const calls: RunAgyAcpTurnOptions[] = [];

    const runAgyAcpTurn: AgyAcpTurnRunner = async (options) => {
      calls.push(options);

      return await succeedAcpTurn(options, {
        conversationId: "shared-conv-99",
        response: "ok",
      });
    };

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn,
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);

    // Turn 1: fresh conversation + XML preamble
    expect(calls[0]?.conversationId).toBeUndefined();
    expect(calls[0]?.model).toBe("gemini-4-neon-high");
    expect(calls[0]?.permissions).toBe("plan");
    expect(calls[0]?.promptText).toContain('<hopper-issue number="44"');
    expect(calls[0]?.promptText).toContain("Analyze #44");

    // Turn 2: conversationId shared-conv-99, own model & permissions, NO preamble
    expect(calls[1]?.conversationId).toBe("shared-conv-99");
    expect(calls[1]?.model).toBe("gemini-helium-low");
    expect(calls[1]?.permissions).toBe("accept-edits");
    expect(calls[1]?.promptText).toBe("Edit #44");

    // Turn 3: conversationId shared-conv-99, dangerously-skip, NO preamble
    expect(calls[2]?.conversationId).toBe("shared-conv-99");
    expect(calls[2]?.model).toBe("gemini-4-neon-xhigh");
    expect(calls[2]?.permissions).toBe("dangerously-skip");
    expect(calls[2]?.promptText).toBe("Finalize #44");

    if (result.ok && result.conversation === "shared") {
      expect(result.sharedConversationId).toBe("shared-conv-99");
      expect(
        result.steps.map((step) =>
          step.type === "prompt" ? step.includedPreamble : null
        )
      ).toEqual([true, false, false]);
    }
  });

  it("fails fast on first agy error without executing subsequent steps", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "First",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Step 1 #{{issue.number}}" },
        },
        {
          name: "Second",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Step 2 #{{issue.number}}" },
        },
      ],
    };

    const calls: RunAgyAcpTurnOptions[] = [];

    const runAgyAcpTurn: AgyAcpTurnRunner = async (options) => {
      calls.push(options);

      const failure: AgyAcpTurnFailure = {
        ok: false,
        kind: "agy-error",
        message: "Quota exceeded",
        conversationId: "conv-err",
        exitCode: 3,
        status: null,
        finishedReason: "error",
        agyError: {
          short_error: "Quota exceeded",
          status: "RESOURCE_EXHAUSTED",
          error_code: 429,
        },
        deniedActions: [],
        stdout: null,
        stderr:
          'AGY_ERROR: {"short_error":"Quota exceeded","status":"RESOURCE_EXHAUSTED","error_code":429}',
        activeExecutionMs: 120,
        humanWaitMs: 0,
      };

      return await Promise.resolve(failure);
    };

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn,
    });

    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("prompt-step-failed");

      if (result.kind === "prompt-step-failed") {
        expect(result.stepName).toBe("First");
        expect(result.failure.agyError?.status).toBe("RESOURCE_EXHAUSTED");
        expect(result.completedSteps).toHaveLength(0);
      }
    }
  });

  it("fails immediately when GitHub issue context fetch fails", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Work on #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    };

    let agyInvoked = false;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: async () =>
        await Promise.resolve({
          ok: false,
          reason: "not-found",
          message: "Issue #44 was not found.",
          httpStatus: 404,
        }),
      runAgyAcpTurn: async (options) => {
        agyInvoked = true;

        return await succeedAcpTurn(options, {
          conversationId: "unused",
          response: "",
        });
      },
    });

    expect(agyInvoked).toBe(false);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("issue-fetch-failed");
      expect(result.message).toContain("#44");
    }
  });

  it("surfaces non-empty stderr on exit 0 via onAgyStderr with stepName context", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Review",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Review #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    };

    const stderrEvents: { stderr: string; stepName: string }[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn: async (options) =>
        await succeedAcpTurn(options, {
          conversationId: "conv-review",
          response: "LGTM",
          stderr: "soft-deny warning\n",
        }),
      onAgyStderr: (stderr, context) => {
        stderrEvents.push({ stderr, stepName: context.stepName });
      },
    });

    expect(result.ok).toBe(true);
    expect(stderrEvents).toEqual([
      { stderr: "soft-deny warning\n", stepName: "Review" },
    ]);
  });
});

interface RecordedCommandCall {
  command: string;
  options: ShellCommandProcessOptions;
}

const makeStopPipeline = (outcome: "success" | "fail"): IsolatedPipeline => ({
  conversation: "isolated",
  steps: [
    {
      name: "Gate",
      type: "command",
      command: "check-gate",
      timeoutSeconds: 10,
      addToContext: { mode: "none" },
      onSuccess: { action: "stop", outcome },
      onFail: { action: "stop", outcome: "fail" },
    },
    {
      name: "Unreached",
      type: "command",
      command: "should-not-run",
      timeoutSeconds: 10,
      addToContext: { mode: "none" },
      onSuccess: { action: "continue" },
      onFail: { action: "stop", outcome: "fail" },
    },
  ],
});

describe("runPipeline (Command Steps & Outcome Handlers)", () => {
  it("executes command steps with {{issue.number}} substitution and completes on continue", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Check",
          type: "command",
          command: 'echo "issue={{issue.number}} keep={{other.var}}"',
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Publish",
          type: "command",
          command: 'echo "publish #{{issue.number}}"',
          timeoutSeconds: 45,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const commandCalls: RecordedCommandCall[] = [];

    const runCommandProcess: ShellCommandProcessRunner = async (
      command,
      options
    ) => {
      commandCalls.push({ command, options });

      return await Promise.resolve({
        status: "exited",
        exitCode: 0,
        stdout: `ran: ${command}\n`,
        stderr: "",
      });
    };

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess,
    });

    expect(result.ok).toBe(true);
    expect(commandCalls).toHaveLength(2);
    expect(commandCalls[0]?.command).toBe('echo "issue=44 keep={{other.var}}"');
    expect(commandCalls[0]?.options.cwd).toBe("/repo");
    expect(commandCalls[0]?.options.env.GH_TOKEN).toBe(TOKEN_AUTH.token);
    expect(commandCalls[0]?.options.timeoutMs).toBe(30_000);
    expect(commandCalls[1]?.command).toBe('echo "publish #44"');

    if (result.ok) {
      expect(result.steps).toHaveLength(2);
      expect(result.steps[0]?.type).toBe("command");
      expect(result.steps[1]?.type).toBe("command");
    }
  });

  it("terminates immediately on stop with outcome success or fail", async () => {
    const executedSuccess: string[] = [];

    const successResult = await runPipeline({
      pipeline: makeStopPipeline("success"),
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command) => {
        executedSuccess.push(command);

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      },
    });

    expect(successResult.ok).toBe(true);
    expect(executedSuccess).toEqual(["check-gate"]);

    const executedFail: string[] = [];

    const failResult = await runPipeline({
      pipeline: makeStopPipeline("fail"),
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command) => {
        executedFail.push(command);

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      },
    });

    expect(failResult.ok).toBe(false);
    expect(executedFail).toEqual(["check-gate"]);

    if (!failResult.ok) {
      expect(failResult.kind).toBe("command-step-stopped");
    }
  });

  it("exhausts maxRetries without running an (maxRetries + 1)-th handler pass", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Verify",
          type: "command",
          command: "bun run test",
          timeoutSeconds: 60,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: { source: "inline", text: "Fix #{{issue.number}}" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "retry", maxRetries: 2 },
          },
        },
      ],
    };

    const events: string[] = [];
    let attempt = 0;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async () => {
        attempt += 1;
        events.push(`cmd-fail-${attempt}`);

        return await Promise.resolve({
          status: "exited",
          exitCode: 1,
          stdout: `out-${attempt}`,
          stderr: `err-${attempt}`,
        });
      },
      runAgyAcpTurn: async (options) => {
        events.push(`handler-${attempt}`);

        return await succeedAcpTurn(options, {
          conversationId: `fix-conv-${attempt}`,
          response: "attempted fix",
        });
      },
    });

    expect(events).toEqual([
      "cmd-fail-1",
      "handler-1",
      "cmd-fail-2",
      "handler-2",
      "cmd-fail-3",
    ]);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("retry-exhausted");

      if (result.kind === "retry-exhausted") {
        expect(result.stepName).toBe("Verify");
        expect(result.attempts).toBe(3);
        expect(result.maxRetries).toBe(2);
      }
    }
  });

  it("resets per-visit retries across jumps and enforces cumulative per-edge maxJumps", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Build",
          type: "command",
          command: "build",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Test",
          type: "command",
          command: "test",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "jump", target: "Build", maxJumps: 2 },
          onFail: { action: "retry", maxRetries: 1 },
        },
      ],
    };

    const log: string[] = [];
    let testRunsInVisit = 0;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command) => {
        if (command === "build") {
          log.push("build");
          testRunsInVisit = 0;

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "",
            stderr: "",
          });
        }

        // Fail attempt 1 of every visit, succeed on attempt 2 (proves retry resets per visit)
        testRunsInVisit += 1;
        const exitCode = testRunsInVisit === 1 ? 1 : 0;
        log.push(`test-${testRunsInVisit}-${exitCode === 0 ? "ok" : "fail"}`);

        return await Promise.resolve({
          status: "exited",
          exitCode,
          stdout: "",
          stderr: "",
        });
      },
    });

    // Visit 1: build -> test(fail) -> test(ok) -> jump 1 to build
    // Visit 2: build -> test(fail) -> test(ok) -> jump 2 to build
    // Visit 3: build -> test(fail) -> test(ok) -> jump 3 exceeds maxJumps(2) -> stop & fail
    expect(log).toEqual([
      "build",
      "test-1-fail",
      "test-2-ok",
      "build",
      "test-1-fail",
      "test-2-ok",
      "build",
      "test-1-fail",
      "test-2-ok",
    ]);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("jump-limit-exceeded");

      if (result.kind === "jump-limit-exceeded") {
        expect(result.stepName).toBe("Test");
        expect(result.branch).toBe("onSuccess");
        expect(result.target).toBe("Build");
        expect(result.maxJumps).toBe(2);
      }
    }
  });

  it("runs command Outcome Handler with substitution/env and fails fast on handler error", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Lint",
          type: "command",
          command: "lint",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "command",
            command: "autofix --issue {{issue.number}}",
            timeoutSeconds: 20,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "retry", maxRetries: 1 },
          },
        },
      ],
    };

    const calls: RecordedCommandCall[] = [];
    let lintAttempts = 0;

    const okResult = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command, options) => {
        calls.push({ command, options });

        if (command === "lint") {
          lintAttempts += 1;

          return await Promise.resolve({
            status: "exited",
            exitCode: lintAttempts === 1 ? 1 : 0,
            stdout: "",
            stderr: "",
          });
        }

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "fixed",
          stderr: "",
        });
      },
    });

    expect(okResult.ok).toBe(true);
    expect(calls.map((c) => c.command)).toEqual([
      "lint",
      "autofix --issue 44",
      "lint",
    ]);
    expect(calls[1]?.options.cwd).toBe("/repo");
    expect(calls[1]?.options.env.GH_TOKEN).toBe(TOKEN_AUTH.token);
    expect(calls[1]?.options.timeoutMs).toBe(20_000);

    // Now verify fail-fast when the command Outcome Handler times out
    const failResult = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command) => {
        if (command === "lint") {
          return await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "lint failed",
          });
        }

        return await Promise.resolve({
          status: "timed_out",
          stdout: "",
          stderr: "",
        });
      },
    });

    expect(failResult.ok).toBe(false);

    if (!failResult.ok) {
      expect(failResult.kind).toBe("outcome-handler-failed");

      if (
        failResult.kind === "outcome-handler-failed" &&
        failResult.handlerAction === "command"
      ) {
        expect(failResult.stepName).toBe("Lint");
        expect(failResult.branch).toBe("onFail");
        expect(failResult.commandResult.status).toBe("timed_out");
      }
    }
  });

  it("runs prompt Outcome Handler in shared mode capturing conversation_id on first turn and attaching redacted truncated <hopper-trigger-command>", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Verify",
          type: "command",
          command: "bun run test",
          timeoutSeconds: 60,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: {
              source: "inline",
              text: "Fix test failure for #{{issue.number}}",
            },
            maxOutputChars: 12,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
        },
        {
          name: "Summary",
          type: "prompt",
          model: "gemini-helium-low",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Wrap up #{{issue.number}}" },
        },
      ],
    };

    const agyCalls: RunAgyAcpTurnOptions[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 1,
          stdout: `prefix-${TOKEN_AUTH.token}-TAIL_OUT_123`,
          stderr: "ERR_SHORT",
        }),
      runAgyAcpTurn: async (options) => {
        agyCalls.push(options);

        return await succeedAcpTurn(options, {
          conversationId: "shared-from-handler",
          response: "done",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(agyCalls).toHaveLength(2);

    // First prompt turn was the prompt Outcome Handler: fresh conversation + preamble + trigger XML + prompt
    expect(agyCalls[0]?.conversationId).toBeUndefined();
    const handlerPrompt = agyCalls[0]?.promptText ?? "";
    expect(handlerPrompt).toContain('<hopper-issue number="44"');
    expect(handlerPrompt).toContain(
      '<hopper-trigger-command status="failed" exit-code="1">'
    );
    expect(handlerPrompt).toContain("<command>bun run test</command>");
    expect(handlerPrompt).toContain("TAIL_OUT_123");
    expect(handlerPrompt).toContain("[... truncated");
    expect(handlerPrompt).not.toContain(TOKEN_AUTH.token);
    expect(handlerPrompt).toContain("<stderr>\nERR_SHORT\n</stderr>");
    expect(handlerPrompt).toContain("Fix test failure for #44");

    // Ordering: preamble -> trigger-command -> prompt
    expect(handlerPrompt.indexOf("<hopper-issue")).toBeLessThan(
      handlerPrompt.indexOf("<hopper-trigger-command")
    );
    expect(handlerPrompt.indexOf("<hopper-trigger-command")).toBeLessThan(
      handlerPrompt.indexOf("Fix test failure for #44")
    );

    // Second prompt turn (Summary step): reuses shared conversation_id, NO preamble
    expect(agyCalls[1]?.conversationId).toBe("shared-from-handler");
    expect(agyCalls[1]?.promptText).toBe("Wrap up #44");

    if (result.ok && result.conversation === "shared") {
      expect(result.sharedConversationId).toBe("shared-from-handler");
    }
  });

  it("fails fast when a prompt Outcome Handler encounters an agy error", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Verify",
          type: "command",
          command: "bun run test",
          timeoutSeconds: 60,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: { source: "inline", text: "Fix #{{issue.number}}" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
        },
      ],
    };

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 1,
          stdout: "",
          stderr: "failed",
        }),
      runAgyAcpTurn: async () => {
        const failure: AgyAcpTurnFailure = {
          ok: false,
          kind: "agy-error",
          message: "Timed out",
          conversationId: null,
          exitCode: 3,
          status: null,
          finishedReason: "timeout",
          agyError: {
            short_error: "Timed out",
            status: "DEADLINE_EXCEEDED",
          },
          deniedActions: [],
          stdout: null,
          stderr:
            'AGY_ERROR: {"short_error":"Timed out","status":"DEADLINE_EXCEEDED"}',
          activeExecutionMs: 120_000,
          humanWaitMs: 0,
        };

        return await Promise.resolve(failure);
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("outcome-handler-failed");

      if (
        result.kind === "outcome-handler-failed" &&
        result.handlerAction === "prompt"
      ) {
        expect(result.stepName).toBe("Verify");
        expect(result.branch).toBe("onFail");
        expect(result.failure.agyError?.status).toBe("DEADLINE_EXCEEDED");
      }
    }
  });

  it("supports forward jumps skipping intermediate steps and isolated onSuccess prompt handlers", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Check",
          type: "command",
          command: "check",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: {
            action: "prompt",
            model: "gemini-helium-low",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: {
              source: "inline",
              text: "Note check passed #{{issue.number}}",
            },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "jump", target: "Finish", maxJumps: 1 },
          },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Skipped",
          type: "command",
          command: "should-skip",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Finish",
          type: "command",
          command: "finish",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const ranCommands: string[] = [];
    const agyCalls: RunAgyAcpTurnOptions[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command) => {
        ranCommands.push(command);

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "all good",
          stderr: "",
        });
      },
      runAgyAcpTurn: async (options) => {
        agyCalls.push(options);

        return await succeedAcpTurn(options, {
          conversationId: "iso-handler-conv",
          response: "noted",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(ranCommands).toEqual(["check", "finish"]);
    expect(agyCalls).toHaveLength(1);
    expect(agyCalls[0]?.conversationId).toBeUndefined();
    expect(agyCalls[0]?.model).toBe("gemini-helium-low");
    expect(agyCalls[0]?.permissions).toBe("plan");
    expect(agyCalls[0]?.promptText).toContain('<hopper-issue number="44"');
    expect(agyCalls[0]?.promptText).toContain(
      '<hopper-trigger-command status="succeeded" exit-code="0">'
    );
  });

  it("forwards permissions modes to ACP turns on onSuccess and onFail prompt Outcome Handlers", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "FailPlan",
          type: "command",
          command: "fail-plan",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-helium-low",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Diagnose failure" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
        },
        {
          name: "PassAcceptEdits",
          type: "command",
          command: "pass-accept-edits",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: {
            action: "prompt",
            model: "gemini-helium-low",
            permissions: "accept-edits",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Follow up accept-edits" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "FailAuto",
          type: "command",
          command: "fail-auto",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-helium-low",
            permissions: "auto",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Fix with auto" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
        },
        {
          name: "PassDangerouslySkip",
          type: "command",
          command: "pass-dangerously-skip",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: {
            action: "prompt",
            model: "gemini-helium-low",
            permissions: "dangerously-skip",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Finalize with skip" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const agyCalls: RunAgyAcpTurnOptions[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async (command) =>
        await Promise.resolve({
          status: "exited",
          exitCode: command.startsWith("fail-") ? 1 : 0,
          stdout: command,
          stderr: "",
        }),
      runAgyAcpTurn: async (options) => {
        agyCalls.push(options);

        return await succeedAcpTurn(options, {
          conversationId: `handler-conv-${agyCalls.length}`,
          response: "handled",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(agyCalls).toHaveLength(4);
    expect(agyCalls[0]?.permissions).toBe("plan");
    expect(agyCalls[1]?.permissions).toBe("accept-edits");
    expect(agyCalls[2]?.permissions).toBe("auto");
    expect(agyCalls[3]?.permissions).toBe("dangerously-skip");
  });

  it("reuses existing shared conversation_id in prompt Outcome Handler without duplicating issue preamble", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
        },
        {
          name: "Verify",
          type: "command",
          command: "bun run test",
          timeoutSeconds: 60,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: { source: "inline", text: "Fix #{{issue.number}}" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
        },
      ],
    };

    const agyCalls: RunAgyAcpTurnOptions[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 1,
          stdout: "",
          stderr: "boom",
        }),
      runAgyAcpTurn: async (options) => {
        agyCalls.push(options);

        return await succeedAcpTurn(options, {
          conversationId: "shared-existing-conv",
          response: "ok",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(agyCalls).toHaveLength(2);
    expect(agyCalls[1]?.conversationId).toBe("shared-existing-conv");
    expect(agyCalls[1]?.promptText).not.toContain("<hopper-issue");
    expect(agyCalls[1]?.promptText).toContain(
      '<hopper-trigger-command status="failed" exit-code="1">'
    );
    expect(agyCalls[1]?.promptText).toContain("Fix #44");
  });
});

describe("runPipeline (Run Context, Summarization & XML stdin)", () => {
  it("summarizes isolated prompt steps via --mode auto follow-up with --disable-slash-commands (including the last step) and forwards chronological Run Context", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Plan",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 180,
          prompt: { source: "inline", text: "Plan #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 90,
          },
        },
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 600,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 120,
          },
        },
      ],
    };

    const acpCalls: RunAgyAcpTurnOptions[] = [];
    const summaryCalls: RecordedAgyCall[] = [];

    const acpResponses = [
      {
        conversationId: "conv-plan",
        response: "Planned work.",
      },
      {
        conversationId: "conv-impl",
        response: "Implemented work.",
      },
    ];

    const summaryResponses = [
      {
        conversation_id: "conv-plan",
        status: "SUCCESS",
        response: "  Summary: designed Run Context module.  ",
      },
      {
        conversation_id: "conv-impl",
        status: "SUCCESS",
        response: "Summary: implemented and verified #44.",
      },
    ];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(true),
      runAgyAcpTurn: async (options) => {
        const callIndex = acpCalls.length;
        acpCalls.push(options);
        const turn = acpResponses[callIndex];

        return await succeedAcpTurn(options, {
          conversationId: turn?.conversationId ?? `conv-${callIndex}`,
          response: turn?.response ?? "",
        });
      },
      runAgyProcess: async (args, options) => {
        const callIndex = summaryCalls.length;
        summaryCalls.push({ args, options });

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify(summaryResponses[callIndex]),
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(acpCalls).toHaveLength(2);
    expect(summaryCalls).toHaveLength(2);

    // Turn 1: Plan prompt (no <hopper-run-context> yet)
    expect(acpCalls[0]?.permissions).toBe("plan");
    expect(acpCalls[0]?.promptText).toContain('<hopper-issue number="44"');
    expect(acpCalls[0]?.promptText).not.toContain("<hopper-run-context>");

    // Turn 2: Plan summarization follow-up on conv-plan with --mode auto and --disable-slash-commands
    expect(summaryCalls[0]?.args).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-helium-low",
      "--print-timeout",
      "90s",
      "--mode",
      "auto",
      "--conversation",
      "conv-plan",
    ]);
    expect(summaryCalls[0]?.options.stdin).toBe(
      HOPPER_STEP_SUMMARIZATION_PROMPT
    );

    // Turn 3: Implement prompt receives exact ordering: issue -> parent -> run-context -> prompt
    expect(acpCalls[1]?.permissions).toBe("auto");
    const implPrompt = acpCalls[1]?.promptText ?? "";
    const issueIdx = implPrompt.indexOf("<hopper-issue ");
    const parentIdx = implPrompt.indexOf("<hopper-parent-issue ");
    const runContextIdx = implPrompt.indexOf("<hopper-run-context>");
    const promptIdx = implPrompt.indexOf("Implement #44");

    expect(issueIdx).toBeGreaterThanOrEqual(0);
    expect(parentIdx).toBeGreaterThan(issueIdx);
    expect(runContextIdx).toBeGreaterThan(parentIdx);
    expect(promptIdx).toBeGreaterThan(runContextIdx);
    expect(implPrompt).toContain(
      '<step-context name="Plan" type="prompt" visit="1">\nSummary: designed Run Context module.\n</step-context>'
    );

    // Turn 4: Last step still runs summarization follow-up on conv-impl with --mode auto and --disable-slash-commands
    expect(summaryCalls[1]?.args).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-helium-low",
      "--print-timeout",
      "120s",
      "--mode",
      "auto",
      "--conversation",
      "conv-impl",
    ]);
    expect(summaryCalls[1]?.options.stdin).toBe(
      HOPPER_STEP_SUMMARIZATION_PROMPT
    );

    if (result.ok) {
      expect(result.runContext).toEqual([
        {
          type: "prompt",
          stepName: "Plan",
          visit: 1,
          summary: "Summary: designed Run Context module.",
        },
        {
          type: "prompt",
          stepName: "Implement",
          visit: 1,
          summary: "Summary: implemented and verified #44.",
        },
      ]);
      expect(result.steps[0]?.type).toBe("prompt");

      if (result.steps[0]?.type === "prompt") {
        expect(result.steps[0].summary).toBe(
          "Summary: designed Run Context module."
        );
      }
    }
  });

  it("fails fast when isolated prompt summarization returns a blank response or fails the 3-part check", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Plan",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 180,
          prompt: { source: "inline", text: "Plan #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 60,
          },
        },
        {
          name: "After",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 180,
          prompt: { source: "inline", text: "Should not run" },
          addToContext: { mode: "none" },
        },
      ],
    };

    let callCount = 0;

    const blankResult = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn: async (options) => {
        callCount += 1;

        return await succeedAcpTurn(options, {
          conversationId: "conv-1",
          response: "Step output",
        });
      },
      runAgyProcess: async () => {
        callCount += 1;

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-1",
            status: "SUCCESS",
            response: "   \n  ",
          }),
          stderr: "",
        });
      },
    });

    expect(callCount).toBe(2);
    expect(blankResult.ok).toBe(false);

    if (!blankResult.ok) {
      expect(blankResult.kind).toBe("prompt-summarization-failed");

      if (blankResult.kind === "prompt-summarization-failed") {
        expect(blankResult.stepName).toBe("Plan");
        expect(blankResult.conversationId).toBe("conv-1");
        expect(blankResult.failure.kind).toBe("empty-response");
      }
    }

    let agyFailCount = 0;

    const agyErrorResult = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn: async (options) => {
        agyFailCount += 1;

        return await succeedAcpTurn(options, {
          conversationId: "conv-2",
          response: "Step output",
        });
      },
      runAgyProcess: async () => {
        agyFailCount += 1;

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-2",
            status: "SUCCESS",
            finished_reason: "MAX_TURNS",
            response: "Truncated summary",
          }),
          stderr: "",
        });
      },
    });

    expect(agyFailCount).toBe(2);
    expect(agyErrorResult.ok).toBe(false);

    if (!agyErrorResult.ok) {
      expect(agyErrorResult.kind).toBe("prompt-summarization-failed");

      if (agyErrorResult.kind === "prompt-summarization-failed") {
        expect(agyErrorResult.stepName).toBe("Plan");
        expect(agyErrorResult.conversationId).toBe("conv-2");
        expect(agyErrorResult.failure.kind).toBe("agy-error");
      }
    }
  });

  it("commits command Run Context only on visit settlement (terminal retry attempt, never before own handlers) and tracks chronological multi-visit numbering across jumps", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 300,
          prompt: { source: "inline", text: "Work on #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 60,
          },
        },
        {
          name: "Verify",
          type: "command",
          command: "bun test --issue {{issue.number}}",
          timeoutSeconds: 60,
          addToContext: { mode: "full", maxOutputChars: 14 },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: {
              source: "inline",
              text: "Fix failure for #{{issue.number}}",
            },
            maxOutputChars: 20,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "retry", maxRetries: 1 },
          },
        },
        {
          name: "Gate",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "jump", target: "Implement", maxJumps: 1 },
        },
        {
          name: "Finalize",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Finalize #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    };

    const acpCalls: RunAgyAcpTurnOptions[] = [];
    let agyTurn = 0;
    let verifyAttempt = 0;
    let gateAttempt = 0;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn: async (options) => {
        acpCalls.push(options);
        agyTurn += 1;

        return await succeedAcpTurn(options, {
          conversationId: `conv-${agyTurn}`,
          response: `response-${agyTurn}`,
        });
      },
      runAgyProcess: async () => {
        agyTurn += 1;

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: `conv-${agyTurn}`,
            status: "SUCCESS",
            response: `response-${agyTurn}`,
          }),
          stderr: "",
        });
      },
      runCommandProcess: async (command) => {
        if (command.startsWith("bun test")) {
          verifyAttempt += 1;

          if (verifyAttempt === 1) {
            return await Promise.resolve({
              status: "exited",
              exitCode: 1,
              stdout: `attempt1 ${TOKEN_AUTH.token}`,
              stderr: "first failure",
            });
          }

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: `prefix ${TOKEN_AUTH.token} PASS_VISIT_${verifyAttempt}!`,
            stderr: "",
          });
        }

        gateAttempt += 1;

        return await Promise.resolve({
          status: "exited",
          exitCode: gateAttempt === 1 ? 1 : 0,
          stdout: "",
          stderr: gateAttempt === 1 ? "lint fail" : "",
        });
      },
    });

    expect(result.ok).toBe(true);

    // acpCalls[1] is Verify's onFail prompt Outcome Handler (after Implement main turn)
    const handlerPrompt = acpCalls[1]?.promptText ?? "";
    const hIssueIdx = handlerPrompt.indexOf("<hopper-issue ");
    const hCtxIdx = handlerPrompt.indexOf("<hopper-run-context>");
    const hTriggerIdx = handlerPrompt.indexOf("<hopper-trigger-command ");
    const hPromptIdx = handlerPrompt.indexOf("Fix failure for #44");

    // Verify exact 4-part XML ordering on prompt Outcome Handler
    expect(hIssueIdx).toBeGreaterThanOrEqual(0);
    expect(hCtxIdx).toBeGreaterThan(hIssueIdx);
    expect(hTriggerIdx).toBeGreaterThan(hCtxIdx);
    expect(hPromptIdx).toBeGreaterThan(hTriggerIdx);

    // Verify Verify has NOT committed to <hopper-run-context> before running its own handler
    const handlerRunContextBlock = handlerPrompt.slice(hCtxIdx, hTriggerIdx);
    expect(handlerRunContextBlock).toContain('name="Implement"');
    expect(handlerRunContextBlock).not.toContain('name="Verify"');

    // Finalize (last ACP call) receives all chronological visits:
    // Implement(v1) -> Verify(v1, attempts=2, succeeded) -> Gate(v1, failed) -> Implement(v2) -> Verify(v2, attempts=1, succeeded) -> Gate(v2, succeeded)
    const finalizePrompt = acpCalls.at(-1)?.promptText ?? "";

    const markers = [
      '<step-context name="Implement" type="prompt" visit="1">',
      '<step-context name="Verify" type="command" visit="1" attempts="2" status="succeeded" exit-code="0">',
      '<step-context name="Gate" type="command" visit="1" attempts="1" status="failed" exit-code="1">',
      '<step-context name="Implement" type="prompt" visit="2">',
      '<step-context name="Verify" type="command" visit="2" attempts="1" status="succeeded" exit-code="0">',
      '<step-context name="Gate" type="command" visit="2" attempts="1" status="succeeded" exit-code="0">',
    ];

    let prevIndex = -1;

    for (const marker of markers) {
      const idx = finalizePrompt.indexOf(marker);
      expect(idx).toBeGreaterThan(prevIndex);
      prevIndex = idx;
    }

    // Secret token was redacted and stdout tail-truncated
    expect(finalizePrompt).not.toContain(TOKEN_AUTH.token);
    expect(finalizePrompt).toContain("PASS_VISIT_2!");
    expect(finalizePrompt).not.toContain("first failure");
  });

  it("forwards only unseen command deltas in shared mode and deduplicates prompt Outcome Handler deliveries on continue/jump while forwarding subsequent retry attempts", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Prep",
          type: "command",
          command: "echo prep",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Start",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Start #{{issue.number}}" },
        },
        {
          name: "Second",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Second #{{issue.number}}" },
        },
        {
          name: "Lint",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "full", maxOutputChars: 100 },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: { source: "inline", text: "Handle lint #{{issue.number}}" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
        },
        {
          name: "AfterLint",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "After lint #{{issue.number}}" },
        },
        {
          name: "Test",
          type: "command",
          command: "bun test",
          timeoutSeconds: 30,
          addToContext: { mode: "full", maxOutputChars: 100 },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: { source: "inline", text: "Fix tests #{{issue.number}}" },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "retry", maxRetries: 1 },
          },
        },
        {
          name: "AfterTest",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "After test #{{issue.number}}" },
        },
      ],
    };

    const agyCalls: RunAgyAcpTurnOptions[] = [];
    let testAttempts = 0;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn: async (options) => {
        agyCalls.push(options);

        return await succeedAcpTurn(options, {
          conversationId: "shared-conv-1",
          response: "ok",
        });
      },
      runCommandProcess: async (command) => {
        if (command === "echo prep") {
          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "prep",
            stderr: "",
          });
        }

        if (command === "bun run check") {
          return await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "lint error",
          });
        }

        testAttempts += 1;

        return await Promise.resolve({
          status: "exited",
          exitCode: testAttempts === 1 ? 1 : 0,
          stdout: testAttempts === 1 ? "1 fail" : "all tests pass",
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    // Prompt turns: Start, Second, Lint handler, AfterLint, Test handler, AfterTest
    expect(agyCalls).toHaveLength(6);

    // 0: Start receives Prep (unseen)
    expect(agyCalls[0]?.promptText).toContain('name="Prep"');

    // 1: Second receives NO <hopper-run-context> (Prep already seen)
    expect(agyCalls[1]?.promptText).not.toContain("<hopper-run-context>");

    // 2: Lint onFail handler receives Lint via <hopper-trigger-command> and NO <hopper-run-context>
    expect(agyCalls[2]?.promptText).not.toContain("<hopper-run-context>");
    expect(agyCalls[2]?.promptText).toContain("<hopper-trigger-command ");

    // 3: AfterLint does NOT receive Lint a second time (deduplicated after continue without retry!)
    expect(agyCalls[3]?.promptText).not.toContain("<hopper-run-context>");
    expect(agyCalls[3]?.promptText).not.toContain('name="Lint"');

    // 4: Test onFail handler receives attempt 1 via <hopper-trigger-command>
    expect(agyCalls[4]?.promptText).toContain("<hopper-trigger-command ");
    expect(agyCalls[4]?.promptText).toContain("1 fail");

    // 5: AfterTest DOES receive Test attempt 2 (retry succeeded -> new unseen settled result!)
    expect(agyCalls[5]?.promptText).toContain("<hopper-run-context>");
    expect(agyCalls[5]?.promptText).toContain(
      '<step-context name="Test" type="command" visit="1" attempts="2" status="succeeded" exit-code="0">'
    );
    expect(agyCalls[5]?.promptText).toContain("all tests pass");
    expect(agyCalls[5]?.promptText).not.toContain('name="Prep"');
    expect(agyCalls[5]?.promptText).not.toContain('name="Lint"');
  });

  it("deduplicates shared prompt Outcome Handler delivery on jump without retrying and commits command step on stop", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Check",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 120,
            prompt: {
              source: "inline",
              text: "Fix and jump #{{issue.number}}",
            },
            maxOutputChars: 100,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "jump", target: "Review", maxJumps: 1 },
          },
        },
        {
          name: "Skipped",
          type: "command",
          command: "echo skipped",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Review",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Review #{{issue.number}}" },
        },
        {
          name: "StopStep",
          type: "command",
          command: "echo done",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "stop", outcome: "success" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const agyCalls: RunAgyAcpTurnOptions[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      runAgyAcpTurn: async (options) => {
        agyCalls.push(options);

        return await succeedAcpTurn(options, {
          conversationId: "shared-jump-conv",
          response: "ok",
        });
      },
      runCommandProcess: async (command) =>
        await Promise.resolve({
          status: "exited",
          exitCode: command === "bun run check" ? 1 : 0,
          stdout: "",
          stderr: command === "bun run check" ? "bad" : "",
        }),
    });

    expect(result.ok).toBe(true);
    expect(agyCalls).toHaveLength(2);
    // Review (turn 2) does NOT receive Check again because Check's handler delivered it and exited via jump
    expect(agyCalls[1]?.promptText).not.toContain("<hopper-run-context>");
    expect(agyCalls[1]?.promptText).not.toContain('name="Check"');

    if (result.ok) {
      expect(result.runContext.map((entry) => entry.stepName)).toEqual([
        "Check",
        "StopStep",
      ]);
    }
  });
});

const createDeterministicClock = (startIso: string, stepMs = 100) => {
  let currentMs = Date.parse(startIso);

  return (): Date => {
    const date = new Date(currentMs);
    currentMs += stepMs;

    return date;
  };
};

describe("runPipeline (PipelineEvent Observer, Preloaded Context, Redaction & Cancellation)", () => {
  it("emits all 8 PipelineEvent variants in exact order across shared Outcome Handlers, retries, and prompt steps", async () => {
    const secret = "pipeline_custom_secret_77777";
    const redactor = createSecretRedactor({ literals: [secret] });
    const events: PipelineEvent[] = [];
    const preloadedContext = makeIssueContext(false);
    let fetchCalled = false;

    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Check",
          type: "command",
          command: `echo "run ${secret} #{{issue.number}}"`,
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: {
            action: "command",
            command: `echo "cleanup ${secret}"`,
            timeoutSeconds: 10,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Outcome Handler schema uses `then`.
            then: { action: "continue" },
          },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Fix the check failure." },
            maxOutputChars: 1000,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Outcome Handler schema uses `then`.
            then: { action: "retry", maxRetries: 1 },
          },
        },
        {
          name: "Review",
          type: "prompt",
          model: "gemini-4-neon-xhigh",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "file", path: ".hopper/prompts/review.md" },
        },
      ],
    };

    let checkAttempts = 0;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map([
        [".hopper/prompts/review.md", "Review changes for #{{issue.number}}."],
      ]),
      issueContext: preloadedContext,
      redactor,
      now: createDeterministicClock("2026-12-23T12:00:00.000Z", 50),
      onEvent: (event) => {
        events.push(event);
      },
      fetchIssueContext: async () => {
        fetchCalled = true;

        return await createStaticIssueContextFetcher(false)();
      },
      runCommandProcess: async (command) => {
        if (command.startsWith('echo "run ')) {
          checkAttempts += 1;

          return await Promise.resolve({
            status: "exited",
            exitCode: checkAttempts === 1 ? 1 : 0,
            stdout: `out ${secret}`,
            stderr: checkAttempts === 1 ? `err ${secret}` : "",
          });
        }

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "cleaned",
          stderr: "",
        });
      },
      runAgyAcpTurn: async (options) =>
        await succeedAcpTurn(options, {
          conversationId: "shared-conv-001",
          response: `Fixed ${secret}`,
          activeExecutionMs: 1500,
          humanWaitMs: 0,
        }),
    });

    expect(fetchCalled).toBe(false);
    expect(result.ok).toBe(true);

    expect(events.map((event) => event.type)).toEqual([
      "step-started",
      "command-attempt-started",
      "command-attempt-finished",
      "outcome-handler-started",
      "shared-conversation-established",
      "prompt-session-established",
      "outcome-handler-finished",
      "command-attempt-started",
      "command-attempt-finished",
      "outcome-handler-started",
      "outcome-handler-finished",
      "step-finished",
      "step-started",
      "prompt-session-established",
      "step-finished",
    ]);

    // All events carry ISO-8601 UTC timestamps from injected clock
    expect(events[0]?.at).toBe("2026-12-23T12:00:00.000Z");

    // Redacted command in command-attempt-started and outcome-handler-started
    const attempt1Start = events.at(1);
    const onSuccessStart = events.at(9);
    const reviewStart = events.at(12);

    expect(attempt1Start?.type).toBe("command-attempt-started");

    if (attempt1Start?.type === "command-attempt-started") {
      expect(attempt1Start.command).toBe('echo "run [REDACTED] #44"');
      expect(attempt1Start.maxAttempts).toBe(2);
    }

    expect(onSuccessStart?.type).toBe("outcome-handler-started");

    if (
      onSuccessStart?.type === "outcome-handler-started" &&
      onSuccessStart.handlerAction === "command"
    ) {
      expect(onSuccessStart.command).toBe('echo "cleanup [REDACTED]"');
    }

    expect(reviewStart?.type).toBe("step-started");

    if (
      reviewStart?.type === "step-started" &&
      reviewStart.stepType === "prompt"
    ) {
      expect(reviewStart.promptSource).toEqual({
        source: "file",
        path: ".hopper/prompts/review.md",
      });
    }
  });

  it("preserves succeeded mainTurn on prompt-summarization-failed and emits prompt-summarization-started", async () => {
    const events: PipelineEvent[] = [];
    const preloadedContext = makeIssueContext(false);

    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 60,
          },
        },
      ],
    };

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      now: createDeterministicClock("2026-12-23T12:00:00.000Z"),
      onEvent: (event) => {
        events.push(event);
      },
      runAgyAcpTurn: async (options) =>
        await succeedAcpTurn(options, {
          conversationId: "conv-main-1",
          response: "Implemented feature completely.",
          stderr: "minor warning",
          activeExecutionMs: 12_400,
          humanWaitMs: 0,
        }),
      runAgyProcess: async () =>
        await Promise.resolve({
          exitCode: 2,
          stdout: "",
          stderr: "summarizer error",
        }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok && result.kind === "prompt-summarization-failed") {
      expect(result.issueContext).toBe(preloadedContext);
      expect(result.sharedConversationId).toBeNull();
      expect(result.mainTurn).toEqual({
        conversationId: "conv-main-1",
        response: "Implemented feature completely.",
        stderr: "minor warning",
        humanWaitMs: 0,
        activeExecutionMs: 12_400,
      });
    } else {
      throw new Error("Expected prompt-summarization-failed");
    }

    expect(events.map((event) => event.type)).toEqual([
      "step-started",
      "prompt-session-established",
      "prompt-summarization-started",
      "step-finished",
    ]);

    const sumStarted = events.at(2);
    const stepFinished = events.at(3);

    if (sumStarted?.type === "prompt-summarization-started") {
      expect(sumStarted.mainTurn.conversationId).toBe("conv-main-1");
      expect(sumStarted.mainTurn.response).toBe(
        "Implemented feature completely."
      );
    }

    if (
      stepFinished?.type === "step-finished" &&
      stepFinished.stepType === "prompt"
    ) {
      expect(stepFinished.status).toBe("failed");
      expect(stepFinished.mainTurn?.response).toBe(
        "Implemented feature completely."
      );
      expect(stepFinished.summarization?.status).toBe("failed");
    }
  });

  it("emits step-finished AFTER jump-limit-exceeded and invalid-jump-target checks with status failed", async () => {
    const preloadedContext = makeIssueContext(false);

    // 1. jump-limit-exceeded
    const jumpLimitEvents: PipelineEvent[] = [];

    const jumpLimitPipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Loop",
          type: "command",
          command: "echo loop",
          timeoutSeconds: 10,
          addToContext: { mode: "none" },
          onSuccess: { action: "jump", target: "Loop", maxJumps: 1 },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const jumpLimitResult = await runPipeline({
      pipeline: jumpLimitPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      onEvent: (event) => {
        jumpLimitEvents.push(event);
      },
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "loop",
          stderr: "",
        }),
    });

    expect(jumpLimitResult.ok).toBe(false);

    if (!jumpLimitResult.ok) {
      expect(jumpLimitResult.kind).toBe("jump-limit-exceeded");

      if (jumpLimitResult.kind === "jump-limit-exceeded") {
        expect(jumpLimitResult.issueContext).toBe(preloadedContext);
        expect(jumpLimitResult.sharedConversationId).toBeNull();
      }
    }

    const finishedEvents = jumpLimitEvents.filter(
      (event) => event.type === "step-finished"
    );

    expect(finishedEvents).toHaveLength(2);

    const [visit1Finished, visit2Finished] = finishedEvents;

    if (
      visit1Finished?.type === "step-finished" &&
      visit1Finished.stepType === "command"
    ) {
      expect(visit1Finished.status).toBe("succeeded");
      expect(visit1Finished.transition.action).toBe("jump");
    }

    if (
      visit2Finished?.type === "step-finished" &&
      visit2Finished.stepType === "command"
    ) {
      expect(visit2Finished.status).toBe("failed");
      expect(visit2Finished.transition.action).toBe("jump-limit-exceeded");
    }

    // 2. invalid-jump-target
    const invalidTargetEvents: PipelineEvent[] = [];

    const invalidTargetPipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "JumpBad",
          type: "command",
          command: "echo bad",
          timeoutSeconds: 10,
          addToContext: { mode: "none" },
          onSuccess: { action: "jump", target: "NonExistent", maxJumps: 1 },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const invalidTargetResult = await runPipeline({
      pipeline: invalidTargetPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      onEvent: (event) => {
        invalidTargetEvents.push(event);
      },
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "bad",
          stderr: "",
        }),
    });

    expect(invalidTargetResult.ok).toBe(false);

    if (!invalidTargetResult.ok) {
      expect(invalidTargetResult.kind).toBe("invalid-jump-target");
    }

    const lastEvent = invalidTargetEvents.at(-1);
    expect(lastEvent?.type).toBe("step-finished");

    if (
      lastEvent?.type === "step-finished" &&
      lastEvent.stepType === "command"
    ) {
      expect(lastEvent.status).toBe("failed");
      expect(lastEvent.transition.action).toBe("invalid-jump-target");
    }
  });

  it("checks signal.aborted before new steps, summarization turns, retry attempts, and Outcome Handlers", async () => {
    const preloadedContext = makeIssueContext(false);

    // 1. Abort before starting step 2 (between steps)
    const betweenStepsController = new AbortController();
    const betweenStepsEvents: PipelineEvent[] = [];
    let step2Called = false;

    const twoStepPipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Step1",
          type: "command",
          command: "echo 1",
          timeoutSeconds: 10,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Step2",
          type: "command",
          command: "echo 2",
          timeoutSeconds: 10,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const betweenResult = await runPipeline({
      pipeline: twoStepPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      signal: betweenStepsController.signal,
      onEvent: (event) => {
        betweenStepsEvents.push(event);

        if (event.type === "step-finished" && event.stepName === "Step1") {
          betweenStepsController.abort();
        }
      },
      runCommandProcess: async (command) => {
        if (command === "echo 2") {
          step2Called = true;
        }

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      },
    });

    expect(step2Called).toBe(false);
    expect(betweenResult.ok).toBe(false);

    if (!betweenResult.ok && betweenResult.kind === "interrupted") {
      expect(betweenResult.stepName).toBeNull();
      expect(betweenResult.issueContext).toBe(preloadedContext);
      expect(betweenResult.completedSteps).toHaveLength(1);
    } else {
      throw new Error("Expected interrupted between steps");
    }

    expect(
      betweenStepsEvents.some(
        (event) => event.type === "step-started" && event.stepName === "Step2"
      )
    ).toBe(false);

    // 2. Abort after main turn succeeds, before summarization turn starts
    const beforeSumController = new AbortController();
    const beforeSumEvents: PipelineEvent[] = [];
    let agyCalls = 0;

    const sumPipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Plan",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Plan" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 30,
          },
        },
      ],
    };

    const sumInterrupted = await runPipeline({
      pipeline: sumPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      signal: beforeSumController.signal,
      onEvent: (event) => {
        beforeSumEvents.push(event);
      },
      onAgyStderr: () => {
        // Triggered on exit 0 after main turn completes, before summarization begins
        beforeSumController.abort();
      },
      runAgyAcpTurn: async (options) => {
        agyCalls += 1;

        return await succeedAcpTurn(options, {
          conversationId: "conv-1",
          response: "Plan done",
          stderr: "non-fatal warning",
        });
      },
      runAgyProcess: async () => {
        agyCalls += 1;

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-1",
            status: "SUCCESS",
            response: "Should not run",
          }),
          stderr: "",
        });
      },
    });

    expect(agyCalls).toBe(1);
    expect(sumInterrupted.ok).toBe(false);

    if (!sumInterrupted.ok) {
      expect(sumInterrupted.kind).toBe("interrupted");
    }

    expect(
      beforeSumEvents.some(
        (event) => event.type === "prompt-summarization-started"
      )
    ).toBe(false);
    const sumFinished = beforeSumEvents.at(-1);
    expect(sumFinished?.type).toBe("step-finished");

    if (
      sumFinished?.type === "step-finished" &&
      sumFinished.stepType === "prompt"
    ) {
      expect(sumFinished.status).toBe("interrupted");
      expect(sumFinished.mainTurn?.response).toBe("Plan done");
    }

    // 3. Abort before Outcome Handler
    const beforeHandlerController = new AbortController();
    let handlerCalled = false;

    const retryPipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Check",
          type: "command",
          command: "echo check",
          timeoutSeconds: 10,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: {
            action: "command",
            command: "echo fix",
            timeoutSeconds: 10,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Outcome Handler schema uses `then`.
            then: { action: "retry", maxRetries: 2 },
          },
        },
      ],
    };

    const handlerInterrupted = await runPipeline({
      pipeline: retryPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      signal: beforeHandlerController.signal,
      onEvent: (event) => {
        if (event.type === "command-attempt-finished") {
          beforeHandlerController.abort();
        }
      },
      runCommandProcess: async (command) => {
        if (command === "echo fix") {
          handlerCalled = true;
        }

        return await Promise.resolve({
          status: "exited",
          exitCode: 1,
          stdout: "",
          stderr: "fail",
        });
      },
    });

    expect(handlerCalled).toBe(false);
    expect(handlerInterrupted.ok).toBe(false);

    if (!handlerInterrupted.ok && handlerInterrupted.kind === "interrupted") {
      expect(handlerInterrupted.stepName).toBe("Check");
    } else {
      throw new Error("Expected interrupted before Outcome Handler");
    }

    // 4. Abort after Outcome Handler succeeds, before retry attempt 2 starts
    const beforeRetryController = new AbortController();
    let checkAttemptCount = 0;

    const retryInterrupted = await runPipeline({
      pipeline: retryPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      signal: beforeRetryController.signal,
      onEvent: (event) => {
        if (event.type === "outcome-handler-finished") {
          beforeRetryController.abort();
        }
      },
      runCommandProcess: async (command) => {
        if (command === "echo check") {
          checkAttemptCount += 1;

          return await Promise.resolve({
            status: "exited",
            exitCode: 1,
            stdout: "",
            stderr: "fail",
          });
        }

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "fixed",
          stderr: "",
        });
      },
    });

    expect(checkAttemptCount).toBe(1);
    expect(retryInterrupted.ok).toBe(false);

    if (!retryInterrupted.ok && retryInterrupted.kind === "interrupted") {
      expect(retryInterrupted.stepName).toBe("Check");
    } else {
      throw new Error("Expected interrupted before retry attempt 2");
    }
  });
});
