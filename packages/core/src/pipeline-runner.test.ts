import { describe, expect, it } from "bun:test";

import type {
  AgyPromptTurnOptions,
  AgyPromptTurnSuccess,
  AgyTurnFailure,
} from "./agy-turn-transport.ts";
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
import { createSecretRedactor } from "./redaction.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createLifecycleSpy } from "./testing/run-lifecycle-spy.ts";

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
    openPullRequestCount: 0,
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
        openPullRequestCount: 0,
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

const succeedPromptTurn = async (
  options: AgyPromptTurnOptions,
  result: {
    conversationId: string;
    response: string;
    stderr?: string;
    activeExecutionMs?: number;
    humanWaitMs?: number;
  }
): Promise<AgyPromptTurnSuccess> => {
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

    let turnIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        return await succeedPromptTurn(options, {
          conversationId: `isolated-conv-${turnIndex}`,
          response: `Done turn ${turnIndex}`,
        });
      },
    });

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
      agyTransport: fakeAgy.transport,
    });

    const calls = fakeAgy.promptCalls;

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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "shared-conv-99",
          response: "ok",
        }),
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
    });

    const calls = fakeAgy.promptCalls;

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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async () => {
        const failure: AgyTurnFailure = {
          ok: false,
          kind: "agy-error",
          message: "Quota exceeded",
          exitCode: 3,
          status: null,
          finishedReason: "error",
          agyError: {
            short_error: "Quota exceeded",
            status: "RESOURCE_EXHAUSTED",
            error_code: 429,
          },
          deniedActions: [],
          stdout: "",
          stderr:
            'AGY_ERROR: {"short_error":"Quota exceeded","status":"RESOURCE_EXHAUSTED","error_code":429}',
          excerpt: "Quota exceeded",
          activeExecutionMs: 120,
          humanWaitMs: 0,
        };

        return await Promise.resolve(failure);
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
    });

    expect(fakeAgy.promptCalls).toHaveLength(1);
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

    const fakeAgy = createFakeAgyTurnTransport();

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
      agyTransport: fakeAgy.transport,
    });

    expect(fakeAgy.calls).toHaveLength(0);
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
      agyTransport: createFakeAgyTurnTransport({
        promptTurn: async (options) =>
          await succeedPromptTurn(options, {
            conversationId: "conv-review",
            response: "LGTM",
            stderr: "soft-deny warning\n",
          }),
      }).transport,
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
      agyTransport: createFakeAgyTurnTransport({
        promptTurn: async (options) => {
          events.push(`handler-${attempt}`);

          return await succeedPromptTurn(options, {
            conversationId: `fix-conv-${attempt}`,
            response: "attempted fix",
          });
        },
      }).transport,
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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "shared-from-handler",
          response: "done",
        }),
    });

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
      agyTransport: fakeAgy.transport,
    });

    const agyCalls = fakeAgy.promptCalls;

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
      agyTransport: createFakeAgyTurnTransport({
        promptTurn: async () => {
          const failure: AgyTurnFailure = {
            ok: false,
            kind: "agy-error",
            message: "Timed out",
            exitCode: 3,
            status: null,
            finishedReason: "timeout",
            agyError: {
              short_error: "Timed out",
              status: "DEADLINE_EXCEEDED",
            },
            deniedActions: [],
            stdout: "",
            stderr:
              'AGY_ERROR: {"short_error":"Timed out","status":"DEADLINE_EXCEEDED"}',
            excerpt: "Timed out",
            activeExecutionMs: 120_000,
            humanWaitMs: 0,
          };

          return await Promise.resolve(failure);
        },
      }).transport,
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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "iso-handler-conv",
          response: "noted",
        }),
    });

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
      agyTransport: fakeAgy.transport,
    });

    const agyCalls = fakeAgy.promptCalls;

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

    let handlerTurn = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        handlerTurn += 1;

        return await succeedPromptTurn(options, {
          conversationId: `handler-conv-${handlerTurn}`,
          response: "handled",
        });
      },
    });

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
      agyTransport: fakeAgy.transport,
    });

    const agyCalls = fakeAgy.promptCalls;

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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "shared-existing-conv",
          response: "ok",
        }),
    });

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
      agyTransport: fakeAgy.transport,
    });

    const agyCalls = fakeAgy.promptCalls;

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

    const promptResponses = [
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
        conversationId: "conv-plan",
        summary: "Summary: designed Run Context module.",
      },
      {
        conversationId: "conv-impl",
        summary: "Summary: implemented and verified #44.",
      },
    ];

    let promptIndex = 0;
    let summaryIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        const turn = promptResponses[promptIndex];
        promptIndex += 1;

        return await succeedPromptTurn(options, {
          conversationId: turn?.conversationId ?? `conv-${promptIndex}`,
          response: turn?.response ?? "",
        });
      },
      summarizeTurn: async (options) => {
        const sum = summaryResponses[summaryIndex];
        summaryIndex += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: sum?.conversationId ?? options.conversationId,
          summary: sum?.summary ?? "",
          stderr: "",
          durationSeconds: null,
          numTurns: null,
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(true),
      agyTransport: fakeAgy.transport,
    });

    const acpCalls = fakeAgy.promptCalls;
    const summaryCalls = fakeAgy.summarizeCalls;

    expect(result.ok).toBe(true);
    expect(acpCalls).toHaveLength(2);
    expect(summaryCalls).toHaveLength(2);

    // Turn 1: Plan prompt (no <hopper-run-context> yet)
    expect(acpCalls[0]?.permissions).toBe("plan");
    expect(acpCalls[0]?.promptText).toContain('<hopper-issue number="44"');
    expect(acpCalls[0]?.promptText).not.toContain("<hopper-run-context>");

    // Turn 2: Plan summarization follow-up on conv-plan
    expect(summaryCalls[0]?.conversationId).toBe("conv-plan");
    expect(summaryCalls[0]?.model).toBe("gemini-helium-low");
    expect(summaryCalls[0]?.timeoutSeconds).toBe(90);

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

    // Turn 4: Last step still runs summarization follow-up on conv-impl
    expect(summaryCalls[1]?.conversationId).toBe("conv-impl");
    expect(summaryCalls[1]?.model).toBe("gemini-helium-low");
    expect(summaryCalls[1]?.timeoutSeconds).toBe(120);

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

    const blankFakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "conv-1",
          response: "Step output",
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: false,
          kind: "empty-response",
          message: "`agy` summarization turn returned an empty response.",
          exitCode: 0,
          status: "SUCCESS",
          finishedReason: null,
          agyError: null,
          deniedActions: [],
          stdout: "",
          stderr: "",
          excerpt: null,
          activeExecutionMs: 0,
          humanWaitMs: 0,
        }),
    });

    const blankResult = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: blankFakeAgy.transport,
    });

    expect(blankFakeAgy.calls).toHaveLength(2);
    expect(blankResult.ok).toBe(false);

    if (!blankResult.ok) {
      expect(blankResult.kind).toBe("prompt-summarization-failed");

      if (blankResult.kind === "prompt-summarization-failed") {
        expect(blankResult.stepName).toBe("Plan");
        expect(blankResult.conversationId).toBe("conv-1");
        expect(blankResult.failure.kind).toBe("empty-response");
      }
    }

    const agyErrorFakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "conv-2",
          response: "Step output",
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: false,
          kind: "agy-error",
          message:
            "`agy` summarization turn did not finish normally (finished_reason: MAX_TURNS).",
          exitCode: 0,
          status: "SUCCESS",
          finishedReason: "MAX_TURNS",
          agyError: null,
          deniedActions: [],
          stdout: "",
          stderr: "",
          excerpt: null,
          activeExecutionMs: 0,
          humanWaitMs: 0,
        }),
    });

    const agyErrorResult = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: agyErrorFakeAgy.transport,
    });

    expect(agyErrorFakeAgy.calls).toHaveLength(2);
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

    let agyTurn = 0;
    let verifyAttempt = 0;
    let gateAttempt = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        agyTurn += 1;

        return await succeedPromptTurn(options, {
          conversationId: `conv-${agyTurn}`,
          response: `response-${agyTurn}`,
        });
      },
      summarizeTurn: async () => {
        agyTurn += 1;

        return await Promise.resolve({
          ok: true,
          conversationId: `conv-${agyTurn}`,
          summary: `response-${agyTurn}`,
          stderr: "",
          durationSeconds: null,
          numTurns: null,
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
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

    const acpCalls = fakeAgy.promptCalls;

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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "shared-conv-1",
          response: "ok",
        }),
    });

    let testAttempts = 0;

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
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

    const agyCalls = fakeAgy.promptCalls;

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

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "shared-jump-conv",
          response: "ok",
        }),
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      runCommandProcess: async (command) =>
        await Promise.resolve({
          status: "exited",
          exitCode: command === "bun run check" ? 1 : 0,
          stdout: "",
          stderr: command === "bun run check" ? "bad" : "",
        }),
    });

    const agyCalls = fakeAgy.promptCalls;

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

describe("runPipeline (RunLifecycleObserver, Preloaded Context, Redaction & Cancellation)", () => {
  it("reports lifecycle transitions in exact order across shared Outcome Handlers, retries, and prompt steps", async () => {
    const secret = "pipeline_custom_secret_77777";
    const redactor = createSecretRedactor({ literals: [secret] });
    const { observer, calls } = createLifecycleSpy();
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
      lifecycle: observer,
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
      agyTransport: createFakeAgyTurnTransport({
        promptTurn: async (options) =>
          await succeedPromptTurn(options, {
            conversationId: "shared-conv-001",
            response: `Fixed ${secret}`,
            activeExecutionMs: 1500,
            humanWaitMs: 0,
          }),
      }).transport,
    });

    expect(fetchCalled).toBe(false);
    expect(result.ok).toBe(true);

    expect(calls.map((call) => call.method)).toEqual([
      "startCommandStep",
      "startCommandAttempt",
      "finishCommandAttempt",
      "startOutcomeHandler",
      "recordSharedConversation",
      "recordPromptSession",
      "finishOutcomeHandler",
      "startCommandAttempt",
      "finishCommandAttempt",
      "startOutcomeHandler",
      "finishOutcomeHandler",
      "finishCommandStep",
      "startPromptStep",
      "recordPromptSession",
      "finishPromptStep",
    ]);

    // Redacted command in startCommandAttempt and startOutcomeHandler
    const attempt1Start = calls.at(1);
    const onSuccessStart = calls.at(9);
    const reviewStart = calls.at(12);

    expect(attempt1Start?.method).toBe("startCommandAttempt");

    if (attempt1Start?.method === "startCommandAttempt") {
      expect(attempt1Start.input.command).toBe('echo "run [REDACTED] #44"');
      expect(attempt1Start.input.maxAttempts).toBe(2);
    }

    expect(onSuccessStart?.method).toBe("startOutcomeHandler");

    if (
      onSuccessStart?.method === "startOutcomeHandler" &&
      onSuccessStart.input.handlerAction === "command"
    ) {
      expect(onSuccessStart.input.command).toBe('echo "cleanup [REDACTED]"');
    }

    expect(reviewStart?.method).toBe("startPromptStep");

    if (reviewStart?.method === "startPromptStep") {
      expect(reviewStart.input.promptSource).toEqual({
        source: "file",
        path: ".hopper/prompts/review.md",
      });
    }
  });

  it("preserves succeeded mainTurn on prompt-summarization-failed and calls startPromptSummarization", async () => {
    const { observer, calls } = createLifecycleSpy();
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
      lifecycle: observer,
      agyTransport: createFakeAgyTurnTransport({
        promptTurn: async (options) =>
          await succeedPromptTurn(options, {
            conversationId: "conv-main-1",
            response: "Implemented feature completely.",
            stderr: "minor warning",
            activeExecutionMs: 12_400,
            humanWaitMs: 0,
          }),
        summarizeTurn: async () =>
          await Promise.resolve({
            ok: false,
            kind: "agy-error",
            message: "summarizer error",
            exitCode: 2,
            status: null,
            finishedReason: null,
            agyError: null,
            deniedActions: [],
            stdout: "",
            stderr: "summarizer error",
            excerpt: "summarizer error",
            activeExecutionMs: 0,
            humanWaitMs: 0,
          }),
      }).transport,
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

    expect(calls.map((call) => call.method)).toEqual([
      "startPromptStep",
      "recordPromptSession",
      "startPromptSummarization",
      "finishPromptStep",
    ]);

    const sumStarted = calls.at(2);
    const stepFinished = calls.at(3);

    if (sumStarted?.method === "startPromptSummarization") {
      expect(sumStarted.input.mainTurn.conversationId).toBe("conv-main-1");
      expect(sumStarted.input.mainTurn.response).toBe(
        "Implemented feature completely."
      );
    }

    if (stepFinished?.method === "finishPromptStep") {
      expect(stepFinished.input.status).toBe("failed");
      expect(stepFinished.input.mainTurn?.response).toBe(
        "Implemented feature completely."
      );
      expect(stepFinished.input.summarization?.status).toBe("failed");
    }
  });

  it("calls finishCommandStep AFTER jump-limit-exceeded and invalid-jump-target checks with status failed", async () => {
    const preloadedContext = makeIssueContext(false);

    // 1. jump-limit-exceeded
    const jumpLimitSpy = createLifecycleSpy();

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
      lifecycle: jumpLimitSpy.observer,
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

    const finishedCalls = jumpLimitSpy.calls.filter(
      (call) => call.method === "finishCommandStep"
    );

    expect(finishedCalls).toHaveLength(2);

    const [visit1Finished, visit2Finished] = finishedCalls;

    if (visit1Finished?.method === "finishCommandStep") {
      expect(visit1Finished.input.status).toBe("succeeded");
      expect(visit1Finished.input.transition.action).toBe("jump");
    }

    if (visit2Finished?.method === "finishCommandStep") {
      expect(visit2Finished.input.status).toBe("failed");
      expect(visit2Finished.input.transition.action).toBe(
        "jump-limit-exceeded"
      );
    }

    // 2. invalid-jump-target
    const invalidTargetSpy = createLifecycleSpy();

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
      lifecycle: invalidTargetSpy.observer,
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

    const lastCall = invalidTargetSpy.calls.at(-1);
    expect(lastCall?.method).toBe("finishCommandStep");

    if (lastCall?.method === "finishCommandStep") {
      expect(lastCall.input.status).toBe("failed");
      expect(lastCall.input.transition.action).toBe("invalid-jump-target");
    }
  });

  it("checks signal.aborted before new steps, summarization turns, retry attempts, and Outcome Handlers", async () => {
    const preloadedContext = makeIssueContext(false);

    // 1. Abort before starting step 2 (between steps)
    const betweenStepsController = new AbortController();
    let step2Called = false;

    const betweenStepsSpy = createLifecycleSpy((call) => {
      if (call.method === "finishCommandStep") {
        betweenStepsController.abort();
      }
    });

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
      lifecycle: betweenStepsSpy.observer,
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
      betweenStepsSpy.calls.some(
        (call) =>
          call.method === "startCommandStep" && call.input.stepName === "Step2"
      )
    ).toBe(false);

    // 2. Abort after main turn succeeds, before summarization turn starts
    const beforeSumController = new AbortController();
    const beforeSumSpy = createLifecycleSpy();

    const beforeSumFakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "conv-1",
          response: "Plan done",
          stderr: "non-fatal warning",
        }),
    });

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
      lifecycle: beforeSumSpy.observer,
      onAgyStderr: () => {
        // Triggered on exit 0 after main turn completes, before summarization begins
        beforeSumController.abort();
      },
      agyTransport: beforeSumFakeAgy.transport,
    });

    expect(beforeSumFakeAgy.calls).toHaveLength(1);
    expect(sumInterrupted.ok).toBe(false);

    if (!sumInterrupted.ok) {
      expect(sumInterrupted.kind).toBe("interrupted");
    }

    expect(
      beforeSumSpy.calls.some(
        (call) => call.method === "startPromptSummarization"
      )
    ).toBe(false);
    const sumFinished = beforeSumSpy.calls.at(-1);
    expect(sumFinished?.method).toBe("finishPromptStep");

    if (sumFinished?.method === "finishPromptStep") {
      expect(sumFinished.input.status).toBe("interrupted");
      expect(sumFinished.input.mainTurn?.response).toBe("Plan done");
    }

    // 3. Abort before Outcome Handler
    const beforeHandlerController = new AbortController();
    let handlerCalled = false;

    const beforeHandlerSpy = createLifecycleSpy((call) => {
      if (call.method === "finishCommandAttempt") {
        beforeHandlerController.abort();
      }
    });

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
      lifecycle: beforeHandlerSpy.observer,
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

    const beforeRetrySpy = createLifecycleSpy((call) => {
      if (call.method === "finishOutcomeHandler") {
        beforeRetryController.abort();
      }
    });

    const retryInterrupted = await runPipeline({
      pipeline: retryPipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      issueContext: preloadedContext,
      signal: beforeRetryController.signal,
      lifecycle: beforeRetrySpy.observer,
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

  it("throws a RangeError for non-positive or non-integer issue numbers", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Check",
          type: "command",
          command: "echo #{{issue.number}}",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const errors = await Promise.all(
      [0, -5, 1.5, Number.NaN].map(async (invalidIssueNumber) => {
        try {
          await runPipeline({
            pipeline,
            issueNumber: invalidIssueNumber,
            repo: TEST_REPO,
            auth: TOKEN_AUTH,
            projectRoot: "/repo",
            promptSnapshot: new Map(),
            fetchIssueContext: createStaticIssueContextFetcher(false),
          });
        } catch (error) {
          return error;
        }

        return null;
      })
    );

    for (const error of errors) {
      expect(error).toBeInstanceOf(RangeError);
    }
  });

  it("throws a descriptive error when a prompt file is missing from the preloaded snapshot", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "file", path: ".hopper/prompts/missing.md" },
          addToContext: { mode: "none" },
        },
      ],
    };

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "conv-1",
          response: "unused",
        }),
    });

    let thrownError: unknown;

    try {
      await runPipeline({
        pipeline,
        issueNumber: 44,
        repo: TEST_REPO,
        auth: TOKEN_AUTH,
        projectRoot: "/repo",
        promptSnapshot: new Map(),
        fetchIssueContext: createStaticIssueContextFetcher(false),
        agyTransport: fakeAgy.transport,
      });
    } catch (error) {
      thrownError = error;
    }

    expect(thrownError).toBeInstanceOf(Error);

    if (thrownError instanceof Error) {
      expect(thrownError.message).toBe(
        'Prompt file ".hopper/prompts/missing.md" was not found in the preloaded prompt snapshot.'
      );
    }

    expect(fakeAgy.promptCalls).toHaveLength(0);
  });

  it("leaves whitespace and Go-style curly-brace variants untouched while substituting exact {{issue.number}}", async () => {
    const promptTemplate = [
      "Target: #{{issue.number}} and #{{issue.number}}",
      "Spaced: {{ issue.number }}",
      "Title: {{issue.title}}",
      "Body: {{issue.body}}",
      "Comments: {{issue.comments}}",
      "Go/Docker: {{.Names}} {{json .}}",
      "Mustache: {{other.var}}",
    ].join("\n");

    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Prompt",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: promptTemplate },
          addToContext: { mode: "none" },
        },
        {
          name: "Command",
          type: "command",
          command:
            "docker ps --format '{{.Names}}' --label issue={{issue.number}} --keep '{{ issue.number }}' '{{json .}}'",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    };

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "conv-variants",
          response: "Done",
        }),
    });

    const executedCommands: string[] = [];

    const result = await runPipeline({
      pipeline,
      issueNumber: 123,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      runCommandProcess: async (command) => {
        executedCommands.push(command);

        return await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(fakeAgy.promptCalls[0]?.promptText).toContain(
      [
        "Target: #123 and #123",
        "Spaced: {{ issue.number }}",
        "Title: {{issue.title}}",
        "Body: {{issue.body}}",
        "Comments: {{issue.comments}}",
        "Go/Docker: {{.Names}} {{json .}}",
        "Mustache: {{other.var}}",
      ].join("\n")
    );
    expect(executedCommands).toEqual([
      "docker ps --format '{{.Names}}' --label issue=123 --keep '{{ issue.number }}' '{{json .}}'",
    ]);
  });

  it("threads slashCommands per-turn for prompt steps and prompt Outcome Handlers without persisting across shared resume", async () => {
    const sharedPipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Browse",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          slashCommands: ["/boost", "/browser"],
          prompt: { source: "inline", text: "Browse #{{issue.number}}" },
        },
        {
          name: "Check",
          type: "command",
          command: "bun test",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 60,
            slashCommands: ["/my-skill"],
            prompt: { source: "inline", text: "Post-check" },
            maxOutputChars: 1000,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "continue" },
          },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 60,
            slashCommands: ["/tdd", "/browser"],
            prompt: { source: "inline", text: "Fix failure" },
            maxOutputChars: 1000,
            // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
            then: { action: "retry", maxRetries: 1 },
          },
        },
        {
          name: "Verify",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Verify #{{issue.number}}" },
        },
      ],
    };

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) =>
        await succeedPromptTurn(options, {
          conversationId: "conv-shared-slash",
          response: "ok",
        }),
    });

    let commandAttempts = 0;

    const result = await runPipeline({
      pipeline: sharedPipeline,
      issueNumber: 55,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      runCommandProcess: async () => {
        commandAttempts += 1;

        return await Promise.resolve({
          status: "exited",
          exitCode: commandAttempts === 1 ? 1 : 0,
          stdout: commandAttempts === 1 ? "fail" : "pass",
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(fakeAgy.promptCalls.map((call) => call.slashCommands)).toEqual([
      ["/boost", "/browser"],
      ["/tdd", "/browser"],
      ["/my-skill"],
      undefined,
    ]);
    expect(fakeAgy.promptCalls.map((call) => call.conversationId)).toEqual([
      undefined,
      "conv-shared-slash",
      "conv-shared-slash",
      "conv-shared-slash",
    ]);
  });

  it("handles addToContext mode response in isolated Pipelines with zero summarization turns, redaction, tail truncation, Agent Questions, and unset summary", async () => {
    const pipeline: IsolatedPipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Verify",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Verify #{{issue.number}}" },
          addToContext: { mode: "response", maxChars: 43 },
        },
        {
          name: "Notes",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Summarize notes" },
          addToContext: { mode: "response" },
        },
        {
          name: "Ship",
          type: "prompt",
          model: "gemini-helium-low",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Ship #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    };

    const redactor = createSecretRedactor({
      literals: [TOKEN_AUTH.token],
    });

    const lifecycleSpy = createLifecycleSpy();
    let turnIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        if (turnIndex === 1) {
          await options.onAgentQuestion?.({
            round: 1,
            message: "Need confirmation",
            precedingContext: "Need confirmation",
            questions: [
              {
                index: 0,
                prompt: "Include changelog?",
                selectionMode: "single",
                allowOther: false,
                options: [
                  { value: "yes", title: "Yes" },
                  { value: "no", title: "No" },
                ],
              },
            ],
            signal: new AbortController().signal,
          });

          return await succeedPromptTurn(options, {
            conversationId: "iso-resp-1",
            response: `  Long preamble with ${TOKEN_AUTH.token}\n## Acceptance Criteria Verdicts\n- AC1: PASS  `,
          });
        }

        if (turnIndex === 2) {
          return await succeedPromptTurn(options, {
            conversationId: "iso-resp-2",
            response: "  Full note without maxChars.  ",
          });
        }

        return await succeedPromptTurn(options, {
          conversationId: "iso-resp-3",
          response: "Shipped",
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      redactor,
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      lifecycle: lifecycleSpy.observer,
      agentQuestionPolicy: {
        mode: "attended",
        promptQuestions: async () =>
          await Promise.resolve({
            status: "completed",
            scrollbackLines: [],
            answers: [
              {
                questionIndex: 0,
                status: "answered",
                selectedValues: ["yes"],
                otherText: null,
              },
            ],
          }),
      },
    });

    expect(result.ok).toBe(true);
    expect(fakeAgy.summarizeCalls).toHaveLength(0);
    expect(
      lifecycleSpy.calls.some(
        (call) => call.method === "startPromptSummarization"
      )
    ).toBe(false);

    if (!result.ok) {
      return;
    }

    // Completed prompt steps leave `summary` unset for mode: "response"
    expect(result.steps[0]?.type).toBe("prompt");

    if (result.steps[0]?.type === "prompt") {
      expect(result.steps[0].summary).toBeUndefined();
      expect("summary" in result.steps[0]).toBe(false);
    }

    if (result.steps[1]?.type === "prompt") {
      expect(result.steps[1].summary).toBeUndefined();
    }

    // Ship receives both Verify (tail-truncated + redacted + agent-questions) and Notes (full trimmed)
    const shipPrompt = fakeAgy.promptCalls[2]?.promptText ?? "";
    expect(shipPrompt).not.toContain(TOKEN_AUTH.token);
    expect(shipPrompt).toContain(
      [
        "<hopper-run-context>",
        '<step-context name="Verify" type="prompt" visit="1">',
        "[... truncated 30 chars ...]",
        "## Acceptance Criteria Verdicts",
        "- AC1: PASS",
        "<agent-questions>",
        '<exchange round="1">',
        '<question prompt="Include changelog?">Yes</question>',
        "</exchange>",
        "</agent-questions>",
        "</step-context>",
        '<step-context name="Notes" type="prompt" visit="1">',
        "Full note without maxChars.",
        "</step-context>",
        "</hopper-run-context>",
      ].join("\n")
    );
  });

  it("records mode response entries in shared Pipelines and advances sharedDeliveredCursor so subsequent shared turns do not receive duplicates", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Verify",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Verify #{{issue.number}}" },
          addToContext: { mode: "response" },
        },
        {
          name: "FollowUpShared",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Follow up #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
        {
          name: "Check",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "FinalShared",
          type: "prompt",
          model: "gemini-helium-low",
          permissions: "plan",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Finalize #{{issue.number}}" },
        },
      ],
    };

    const redactor = createSecretRedactor({
      literals: [TOKEN_AUTH.token],
    });

    let turnIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        return await succeedPromptTurn(options, {
          conversationId: "shared-resp-conv",
          response:
            turnIndex === 1
              ? `  Verdicts (${TOKEN_AUTH.token})\n- AC1: PASS  `
              : `Shared turn ${turnIndex}`,
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      redactor,
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
        }),
    });

    expect(result.ok).toBe(true);
    expect(fakeAgy.summarizeCalls).toHaveLength(0);

    if (!result.ok) {
      return;
    }

    // Run Context contains Verify's redacted response entry AND Check's command entry
    expect(result.runContext).toEqual([
      {
        type: "prompt",
        stepName: "Verify",
        visit: 1,
        summary: "Verdicts ([REDACTED])\n- AC1: PASS",
      },
      {
        type: "command",
        mode: "basic",
        stepName: "Check",
        visit: 1,
        command: "bun run check",
        attempts: 1,
        outcome: { status: "succeeded", exitCode: 0 },
      },
    ]);

    // Verify's completed step leaves summary unset
    if (result.steps[0]?.type === "prompt") {
      expect(result.steps[0].summary).toBeUndefined();
    }

    // FollowUpShared must NOT receive a duplicate <step-context> for Verify
    expect(fakeAgy.promptCalls[1]?.promptText).not.toContain(
      "<hopper-run-context>"
    );
    expect(fakeAgy.promptCalls[1]?.promptText).not.toContain('name="Verify"');

    // FinalShared receives ONLY Check (the unseen command delta), not Verify
    const finalPrompt = fakeAgy.promptCalls[2]?.promptText ?? "";
    expect(finalPrompt).toContain('<step-context name="Check"');
    expect(finalPrompt).not.toContain('name="Verify"');
  });

  it("runs per-step conversation: 'isolated' in a shared Pipeline with fresh conversation, Issue Preamble, and full Run Context without mutating sharedConversationId", async () => {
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
          name: "Checks",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "Verify",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Verify #{{issue.number}}" },
          addToContext: { mode: "response" },
        },
        {
          name: "Ship",
          type: "prompt",
          conversation: "isolated",
          model: "gemini-4-carbon-low",
          permissions: "dangerously-skip",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Ship #{{issue.number}}" },
        },
      ],
    };

    let turnIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        if (turnIndex === 1) {
          return await succeedPromptTurn(options, {
            conversationId: "shared-conv-1",
            response: "Implemented",
          });
        }

        if (turnIndex === 2) {
          return await succeedPromptTurn(options, {
            conversationId: "shared-conv-1",
            response: "## Acceptance Criteria Verdicts\n- AC1: PASS",
          });
        }

        return await succeedPromptTurn(options, {
          conversationId: "isolated-ship-conv",
          response: "Shipped PR #99",
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
        }),
    });

    expect(result.ok).toBe(true);

    if (!result.ok || result.conversation !== "shared") {
      return;
    }

    // sharedConversationId stays the shared conversation, never overwritten by Ship
    expect(result.sharedConversationId).toBe("shared-conv-1");

    // Implement: fresh shared start with preamble
    expect(fakeAgy.promptCalls[0]?.conversationId).toBeUndefined();
    expect(fakeAgy.promptCalls[0]?.promptText).toContain("<hopper-issue");

    // Verify: resumes shared-conv-1, omits preamble, sees Checks incrementally
    expect(fakeAgy.promptCalls[1]?.conversationId).toBe("shared-conv-1");
    expect(fakeAgy.promptCalls[1]?.promptText).not.toContain("<hopper-issue");
    expect(fakeAgy.promptCalls[1]?.promptText).toContain(
      '<step-context name="Checks"'
    );

    // Ship (isolated override): fresh conversation, injects preamble, receives FULL Run Context (Checks + Verify)
    expect(fakeAgy.promptCalls[2]?.conversationId).toBeUndefined();
    const shipPrompt = fakeAgy.promptCalls[2]?.promptText ?? "";
    expect(shipPrompt).toContain("<hopper-issue");
    expect(shipPrompt).toContain('<step-context name="Checks"');
    expect(shipPrompt).toContain('<step-context name="Verify"');
    expect(shipPrompt).toContain(
      "## Acceptance Criteria Verdicts\n- AC1: PASS"
    );
    expect(result.steps[3]?.type).toBe("prompt");

    if (result.steps[3]?.type === "prompt") {
      expect(result.steps[3].conversationId).toBe("isolated-ship-conv");
      expect(result.steps[3].includedPreamble).toBe(true);
    }
  });

  it("never sets sharedConversationId when an isolated-override prompt step runs first, so the first inherited shared step initializes it with Issue Preamble", async () => {
    const pipeline: SharedPipeline = {
      conversation: "shared",
      steps: [
        {
          name: "PreAudit",
          type: "prompt",
          conversation: "isolated",
          model: "gemini-4-carbon-low",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Pre-audit #{{issue.number}}" },
          addToContext: { mode: "response" },
        },
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
        },
        {
          name: "FollowUp",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Follow up #{{issue.number}}" },
        },
      ],
    };

    let turnIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        if (turnIndex === 1) {
          return await succeedPromptTurn(options, {
            conversationId: "isolated-preaudit-conv",
            response: "PreAudit findings: all clear",
          });
        }

        return await succeedPromptTurn(options, {
          conversationId: "shared-main-conv",
          response: `Shared turn ${turnIndex}`,
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
    });

    expect(result.ok).toBe(true);

    if (!result.ok || result.conversation !== "shared") {
      return;
    }

    expect(result.sharedConversationId).toBe("shared-main-conv");

    // PreAudit: isolated, fresh conversation, gets preamble
    expect(fakeAgy.promptCalls[0]?.conversationId).toBeUndefined();
    expect(fakeAgy.promptCalls[0]?.promptText).toContain("<hopper-issue");

    // Implement (first inherited shared step): fresh shared start, gets preamble AND PreAudit's response
    expect(fakeAgy.promptCalls[1]?.conversationId).toBeUndefined();
    expect(fakeAgy.promptCalls[1]?.promptText).toContain("<hopper-issue");
    expect(fakeAgy.promptCalls[1]?.promptText).toContain(
      '<step-context name="PreAudit"'
    );
    expect(fakeAgy.promptCalls[1]?.promptText).toContain(
      "PreAudit findings: all clear"
    );

    // FollowUp: resumes shared-main-conv, omits preamble, does NOT re-receive PreAudit
    expect(fakeAgy.promptCalls[2]?.conversationId).toBe("shared-main-conv");
    expect(fakeAgy.promptCalls[2]?.promptText).not.toContain("<hopper-issue");
    expect(fakeAgy.promptCalls[2]?.promptText).not.toContain(
      "<hopper-run-context>"
    );
  });

  it("never advances sharedDeliveredCursor on mid-pipeline isolated-override steps (including response and summarize addToContext), delivering intervening commands and handoffs to the next shared step", async () => {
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
          name: "Lint",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 30,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
        {
          name: "IsolatedResponse",
          type: "prompt",
          conversation: "isolated",
          model: "gemini-4-carbon-low",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Review #{{issue.number}}" },
          addToContext: { mode: "response" },
        },
        {
          name: "IsolatedSummarize",
          type: "prompt",
          conversation: "isolated",
          model: "gemini-4-carbon-low",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Deep audit #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 60,
          },
        },
        {
          name: "AddressReview",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 120,
          prompt: { source: "inline", text: "Address #{{issue.number}}" },
        },
      ],
    };

    let turnIndex = 0;

    const fakeAgy = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        if (turnIndex === 1) {
          return await succeedPromptTurn(options, {
            conversationId: "shared-conv-mid",
            response: "Implemented",
          });
        }

        if (turnIndex === 2) {
          return await succeedPromptTurn(options, {
            conversationId: "isolated-resp-conv",
            response: "Response review note",
          });
        }

        if (turnIndex === 3) {
          return await succeedPromptTurn(options, {
            conversationId: "isolated-sum-conv",
            response: "Verbose audit details",
          });
        }

        return await succeedPromptTurn(options, {
          conversationId: "shared-conv-mid",
          response: "Addressed all findings",
        });
      },
      summarizeTurn: async (options) => {
        expect(options.conversationId).toBe("isolated-sum-conv");

        return await Promise.resolve({
          ok: true,
          conversationId: options.conversationId,
          summary: "Summarized audit finding",
          stderr: "",
          durationSeconds: 1.5,
          numTurns: 1,
        });
      },
    });

    const result = await runPipeline({
      pipeline,
      issueNumber: 44,
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      projectRoot: "/repo",
      promptSnapshot: new Map(),
      fetchIssueContext: createStaticIssueContextFetcher(false),
      agyTransport: fakeAgy.transport,
      runCommandProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
        }),
    });

    expect(result.ok).toBe(true);
    expect(fakeAgy.summarizeCalls).toHaveLength(1);

    if (!result.ok || result.conversation !== "shared") {
      return;
    }

    expect(result.sharedConversationId).toBe("shared-conv-mid");

    // AddressReview resumes shared-conv-mid and incrementally receives Lint, IsolatedResponse, AND IsolatedSummarize
    expect(fakeAgy.promptCalls[3]?.conversationId).toBe("shared-conv-mid");
    const addressPrompt = fakeAgy.promptCalls[3]?.promptText ?? "";
    expect(addressPrompt).not.toContain("<hopper-issue");
    expect(addressPrompt).toContain('<step-context name="Lint"');
    expect(addressPrompt).toContain('<step-context name="IsolatedResponse"');
    expect(addressPrompt).toContain("Response review note");
    expect(addressPrompt).toContain('<step-context name="IsolatedSummarize"');
    expect(addressPrompt).toContain("Summarized audit finding");
  });
});
