import { describe, expect, it } from "bun:test";

import type {
  AgyPromptProcessOptions,
  AgyPromptProcessRunner,
} from "./agy-runner.ts";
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
      expect(result.steps).toHaveLength(2);
      expect(result.steps[0]?.includedPreamble).toBe(true);
      expect(result.steps[1]?.includedPreamble).toBe(true);
      expect(result.steps[0]?.conversationId).toBe("isolated-conv-1");
      expect(result.steps[1]?.conversationId).toBe("isolated-conv-2");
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
      expect(result.steps.map((step) => step.includedPreamble)).toEqual([
        true,
        false,
        false,
      ]);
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
