import { describe, expect, it } from "bun:test";

import type {
  AgyPromptProcessOptions,
  AgyPromptProcessRunner,
} from "./agy-runner.ts";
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

    const calls: RecordedAgyCall[] = [];
    let turnIndex = 0;

    const runAgyProcess: AgyPromptProcessRunner = async (args, options) => {
      calls.push({ args, options });
      turnIndex += 1;

      return await Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: `isolated-conv-${turnIndex}`,
          status: "SUCCESS",
          response: `Done turn ${turnIndex}`,
        }),
        stderr: "",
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
      runAgyProcess,
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);

    // Neither isolated turn passes --conversation
    expect(calls[0]?.args).not.toContain("--conversation");
    expect(calls[1]?.args).not.toContain("--conversation");

    // Each turn uses its own model and permissions flag
    expect(calls[0]?.args).toContain("gemini-4-neon-high");
    expect(calls[0]?.args).toContain("plan");
    expect(calls[1]?.args).toContain("gemini-4-neon-xhigh");
    expect(calls[1]?.args).toContain("auto");

    // Both turns receive the XML preamble with target + parent issue
    expect(calls[0]?.options.stdin).toContain('<hopper-issue number="44"');
    expect(calls[0]?.options.stdin).toContain(
      '<hopper-parent-issue number="38"'
    );
    expect(calls[0]?.options.stdin).toContain(
      "Plan issue #44 ({{other.var}})."
    );

    // Untrusted issue fields keep literal {{issue.number}} untouched
    expect(calls[0]?.options.stdin).toContain(
      "Untrusted body mentioning {{issue.number}}."
    );

    expect(calls[1]?.options.stdin).toContain('<hopper-issue number="44"');
    expect(calls[1]?.options.stdin).toContain(
      '<hopper-parent-issue number="38"'
    );
    expect(calls[1]?.options.stdin).toContain("Implement #44 now.");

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

    const calls: RecordedAgyCall[] = [];

    const runAgyProcess: AgyPromptProcessRunner = async (args, options) => {
      calls.push({ args, options });

      return await Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "shared-conv-99",
          status: "SUCCESS",
          response: "ok",
        }),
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
      runAgyProcess,
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);

    // Turn 1: fresh conversation + XML preamble
    expect(calls[0]?.args).not.toContain("--conversation");
    expect(calls[0]?.options.stdin).toContain('<hopper-issue number="44"');
    expect(calls[0]?.options.stdin).toContain("Analyze #44");

    // Turn 2: --conversation shared-conv-99, own model & permissions, NO preamble
    expect(calls[1]?.args).toContain("--conversation");
    expect(calls[1]?.args).toContain("shared-conv-99");
    expect(calls[1]?.args).toContain("gemini-helium-low");
    expect(calls[1]?.args).toContain("accept-edits");
    expect(calls[1]?.options.stdin).toBe("Edit #44");

    // Turn 3: --conversation shared-conv-99, dangerously-skip, NO preamble
    expect(calls[2]?.args).toContain("--conversation");
    expect(calls[2]?.args).toContain("shared-conv-99");
    expect(calls[2]?.args).toContain("--dangerously-skip-permissions");
    expect(calls[2]?.options.stdin).toBe("Finalize #44");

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

    const calls: RecordedAgyCall[] = [];

    const runAgyProcess: AgyPromptProcessRunner = async (args, options) => {
      calls.push({ args, options });

      return await Promise.resolve({
        exitCode: 3,
        stdout: JSON.stringify({
          conversation_id: "conv-err",
          status: "ERROR",
          finished_reason: "error",
          error: "Quota exceeded",
        }),
        stderr:
          'AGY_ERROR: {"short_error":"Quota exceeded","status":"RESOURCE_EXHAUSTED","error_code":429}',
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
      runAgyProcess,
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
      runAgyProcess: async () => {
        agyInvoked = true;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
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
      runAgyProcess: async () =>
        await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-review",
            status: "SUCCESS",
            response: "LGTM",
          }),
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
      runAgyProcess: async () => {
        events.push(`handler-${attempt}`);

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: `fix-conv-${attempt}`,
            status: "SUCCESS",
            response: "attempted fix",
          }),
          stderr: "",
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

    const agyCalls: RecordedAgyCall[] = [];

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
      runAgyProcess: async (args, options) => {
        agyCalls.push({ args, options });

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "shared-from-handler",
            status: "SUCCESS",
            response: "done",
          }),
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(agyCalls).toHaveLength(2);

    // First prompt turn was the prompt Outcome Handler: fresh conversation + preamble + trigger XML + prompt
    expect(agyCalls[0]?.args).not.toContain("--conversation");
    const handlerStdin = agyCalls[0]?.options.stdin ?? "";
    expect(handlerStdin).toContain('<hopper-issue number="44"');
    expect(handlerStdin).toContain(
      '<hopper-trigger-command status="failed" exit-code="1">'
    );
    expect(handlerStdin).toContain("<command>bun run test</command>");
    expect(handlerStdin).toContain("TAIL_OUT_123");
    expect(handlerStdin).toContain("[... truncated");
    expect(handlerStdin).not.toContain(TOKEN_AUTH.token);
    expect(handlerStdin).toContain("<stderr>\nERR_SHORT\n</stderr>");
    expect(handlerStdin).toContain("Fix test failure for #44");

    // Ordering: preamble -> trigger-command -> prompt
    expect(handlerStdin.indexOf("<hopper-issue")).toBeLessThan(
      handlerStdin.indexOf("<hopper-trigger-command")
    );
    expect(handlerStdin.indexOf("<hopper-trigger-command")).toBeLessThan(
      handlerStdin.indexOf("Fix test failure for #44")
    );

    // Second prompt turn (Summary step): reuses shared conversation_id, NO preamble
    expect(agyCalls[1]?.args).toContain("--conversation");
    expect(agyCalls[1]?.args).toContain("shared-from-handler");
    expect(agyCalls[1]?.options.stdin).toBe("Wrap up #44");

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
      runAgyProcess: async () =>
        await Promise.resolve({
          exitCode: 3,
          stdout: JSON.stringify({
            status: "ERROR",
            finished_reason: "timeout",
          }),
          stderr:
            'AGY_ERROR: {"short_error":"Timed out","status":"DEADLINE_EXCEEDED"}',
        }),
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
    const agyCalls: RecordedAgyCall[] = [];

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
      runAgyProcess: async (args, options) => {
        agyCalls.push({ args, options });

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "iso-handler-conv",
            status: "SUCCESS",
            response: "noted",
          }),
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(ranCommands).toEqual(["check", "finish"]);
    expect(agyCalls).toHaveLength(1);
    expect(agyCalls[0]?.args).not.toContain("--conversation");
    expect(agyCalls[0]?.options.stdin).toContain('<hopper-issue number="44"');
    expect(agyCalls[0]?.options.stdin).toContain(
      '<hopper-trigger-command status="succeeded" exit-code="0">'
    );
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

    const agyCalls: RecordedAgyCall[] = [];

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
      runAgyProcess: async (args, options) => {
        agyCalls.push({ args, options });

        return await Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "shared-existing-conv",
            status: "SUCCESS",
            response: "ok",
          }),
          stderr: "",
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(agyCalls).toHaveLength(2);
    expect(agyCalls[1]?.args).toContain("--conversation");
    expect(agyCalls[1]?.args).toContain("shared-existing-conv");
    expect(agyCalls[1]?.options.stdin).not.toContain("<hopper-issue");
    expect(agyCalls[1]?.options.stdin).toContain(
      '<hopper-trigger-command status="failed" exit-code="1">'
    );
    expect(agyCalls[1]?.options.stdin).toContain("Fix #44");
  });
});
