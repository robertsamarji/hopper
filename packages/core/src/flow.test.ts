import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgyReadiness } from "./agy-readiness.ts";
import type { OpenRepositoryIssue } from "./flow-filter.ts";
import { executeFlow, parseFlowLimitFlag } from "./flow.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { FetchOpenRepositoryIssuesResult } from "./github-issues.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import type { RunConfirmPrompt, RunHostOverrides } from "./run-host.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import type { RunStore } from "./run-store.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";

const tempDirs: string[] = [];

const createTempProject = (config: HopperConfig): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-flow-test-"));
  tempDirs.push(dir);

  writeFileSync(
    path.join(dir, "hopper.json"),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const COMMAND_ONLY_CONFIG: HopperConfig = {
  version: 1,
  defaultPipeline: "ci",
  workspace: { mode: "in-place" },
  flow: {
    includeLabels: { mode: "match-all", labels: ["ready"] },
    excludeLabels: { mode: "any", labels: ["blocked"] },
    skipParentIssues: true,
    skipBlockedIssues: true,
    skipIssuesWithOpenPr: true,
    excludeIssueTypes: { mode: "any", types: ["Epic"] },
  },
  pipelines: {
    ci: {
      conversation: "isolated",
      steps: [
        {
          name: "check",
          type: "command",
          command: "echo ok-{{issue.number}}",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
  },
};

const PROMPT_PIPELINE_CONFIG: HopperConfig = {
  ...COMMAND_ONLY_CONFIG,
  defaultPipeline: "work",
  pipelines: {
    work: {
      conversation: "shared",
      steps: [
        {
          name: "plan",
          type: "prompt",
          model: "claude-sonnet-4",
          permissions: "plan",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Plan #{{issue.number}}" },
        },
      ],
    },
  },
};

const makeOpenIssue = (
  number: number,
  overrides: Partial<OpenRepositoryIssue> = {}
): OpenRepositoryIssue => ({
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/hopper/issues/${number}`,
  labels: ["ready"],
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
  ...overrides,
});

const makeIssueContext = (
  number: number,
  overrides: Partial<GitHubIssueContext["issue"]> = {}
): GitHubIssueContext => ({
  issue: {
    number,
    url: `https://github.com/acme/hopper/issues/${number}`,
    title: `Issue ${number}`,
    state: "OPEN",
    issueType: "Task",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready"],
    body: `Body for #${number}`,
    comments: [],
    ...overrides,
  },
  parent: null,
});

const createBaseHarness = (
  config: HopperConfig = COMMAND_ONLY_CONFIG,
  overrides: RunHostOverrides = {}
) => {
  const cwd = createTempProject(config);
  const storePath = path.join(cwd, "runs.db");
  const runStore = createRunStore({ dbPath: storePath });

  const fake = createFakeRunHost({
    cwd,
    env: overrides.env ?? {},
    homeDir: overrides.homeDir,
    credentialsFilePath: overrides.credentialsFilePath,
    tty: {
      stdinIsTTY: true,
      stdoutIsTTY: false,
      ...overrides.tty,
    },
    signals: overrides.signals,
    clock: {
      generateFlowId: () => "flow-20261224-020000-abcdef",
      ...overrides.clock,
    },
    github: {
      detectOriginRepo: async () =>
        await Promise.resolve({ owner: "acme", repo: "hopper" }),
      resolveAuth: async () =>
        await Promise.resolve({
          kind: "token",
          token: "ghp_test_token_123",
          source: "hopper-env",
        }),
      fetchOpenIssues: async () =>
        await Promise.resolve({
          ok: true,
          issues: [makeOpenIssue(10), makeOpenIssue(2)],
        }),
      fetchIssueContext: async ({ issueNumber }) =>
        await Promise.resolve({
          ok: true,
          context: makeIssueContext(issueNumber),
        }),
      ...overrides.github,
    },
    agy: overrides.agy,
    shell: {
      runCommandProcess: async (command) =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          stdout: `${command}\n`,
          stderr: "",
        }),
      ...overrides.shell,
    },
    store: overrides.store ?? { kind: "borrowed", store: runStore },
  });

  return {
    cwd,
    stdoutLines: fake.stdoutLines,
    stderrLines: fake.stderrLines,
    emitSignal: fake.emitSignal,
    runStore,
    host: fake.host,
  };
};

describe("parseFlowLimitFlag", () => {
  it("accepts positive integers", () => {
    expect(parseFlowLimitFlag(undefined)).toEqual({ ok: true, limit: null });
    expect(parseFlowLimitFlag("1")).toEqual({ ok: true, limit: 1 });
    expect(parseFlowLimitFlag(" 25 ")).toEqual({ ok: true, limit: 25 });
  });

  it("rejects zero, negative, non-integer, and non-numeric values", () => {
    expect(parseFlowLimitFlag("0").ok).toBe(false);
    expect(parseFlowLimitFlag("-2").ok).toBe(false);
    expect(parseFlowLimitFlag("1.5").ok).toBe(false);
    expect(parseFlowLimitFlag("abc").ok).toBe(false);
    expect(parseFlowLimitFlag("").ok).toBe(false);
  });
});

describe("executeFlow CLI validation & early exits", () => {
  it("rejects unexpected positional arguments with exit 1", async () => {
    const { stderrLines, runStore, host } = createBaseHarness();

    try {
      const result = await executeFlow(["extra"], {}, host);

      expect(result.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        'Unexpected positional argument "extra"'
      );
    } finally {
      runStore.close();
    }
  });

  it("rejects invalid --limit values with exit 1", async () => {
    const { stderrLines, runStore, host } = createBaseHarness();

    try {
      const result = await executeFlow([], { limit: "0" }, host);

      expect(result.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain('Invalid --limit value "0"');
    } finally {
      runStore.close();
    }
  });

  it("exits 0 on empty repo (0 open issues) without calling agy, prompt, or Run Store", async () => {
    let promptCalled = false;
    let flowIdCalled = false;

    const { stdoutLines, runStore, host } = createBaseHarness(
      PROMPT_PIPELINE_CONFIG,
      {
        github: {
          fetchOpenIssues: async () =>
            await Promise.resolve({ ok: true, issues: [] }),
        },
        tty: {
          prompt: {
            confirm: async () => {
              promptCalled = true;

              return await Promise.resolve(true);
            },
          },
        },
        clock: {
          generateFlowId: () => {
            flowIdCalled = true;

            return "flow-unused";
          },
        },
      }
    );

    try {
      const result = await executeFlow([], {}, host);

      expect(result.exitCode).toBe(0);
      expect(promptCalled).toBe(false);
      expect(flowIdCalled).toBe(false);
      expect(stdoutLines).toEqual(["No open issues found in acme/hopper."]);
      expect(runStore.listRuns()).toEqual([]);
    } finally {
      runStore.close();
    }
  });

  it("exits 0 on 0 matching open issues distinguishing repo count", async () => {
    const { stdoutLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      {
        github: {
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [
                makeOpenIssue(1, { labels: [] }),
                makeOpenIssue(2, {
                  issueDependenciesSummary: { blockedBy: 1 },
                }),
              ],
            }),
        },
      }
    );

    try {
      const result = await executeFlow([], {}, host);

      expect(result.exitCode).toBe(0);
      expect(stdoutLines[0]).toBe(
        "No eligible issues found in acme/hopper (0 of 2 open issues matched the Flow Filter)."
      );
    } finally {
      runStore.close();
    }
  });

  it("handles --dry-run (ignoring -y, respecting --limit, skipping agy/flowId/Run Store)", async () => {
    let promptCalled = false;
    let flowIdCalled = false;

    const { stdoutLines, runStore, host } = createBaseHarness(
      PROMPT_PIPELINE_CONFIG,
      {
        github: {
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(30), makeOpenIssue(5), makeOpenIssue(12)],
            }),
        },
        tty: {
          prompt: {
            confirm: async () => {
              promptCalled = true;

              return await Promise.resolve(true);
            },
          },
        },
        clock: {
          generateFlowId: () => {
            flowIdCalled = true;

            return "flow-unused";
          },
        },
      }
    );

    try {
      const result = await executeFlow(
        [],
        { dryRun: true, yes: true, limit: "2" },
        host
      );

      expect(result.exitCode).toBe(0);
      expect(promptCalled).toBe(false);
      expect(flowIdCalled).toBe(false);
      expect(runStore.listRuns()).toEqual([]);
      expect(stdoutLines).toContain("Dry run");
      expect(stdoutLines).toContain("  #5  Issue 5");
      expect(stdoutLines).toContain("  #12  Issue 12");
      expect(stdoutLines).toContain(
        "... and 1 more eligible issue(s) beyond --limit 2"
      );
    } finally {
      runStore.close();
    }
  });

  it("excludes issues with open PRs in --dry-run breakdown and skips mid-Flow drift when an issue gains an open PR", async () => {
    const dryRunHarness = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [
              makeOpenIssue(5),
              makeOpenIssue(6, { openPullRequestCount: 1 }),
              makeOpenIssue(7, { openPullRequestCount: 2 }),
            ],
          }),
      },
    });

    try {
      const dryRunResult = await executeFlow(
        [],
        { dryRun: true },
        dryRunHarness.host
      );

      expect(dryRunResult.exitCode).toBe(0);
      expect(dryRunHarness.stdoutLines).toContain(
        "Eligible: 1 of 3 open issues"
      );
      expect(dryRunHarness.stdoutLines).toContain(
        "Excluded: 2 (2 open pull requests)"
      );
      expect(dryRunHarness.stdoutLines).toContain("  #5  Issue 5");
    } finally {
      dryRunHarness.runStore.close();
    }

    const executedCommands: string[] = [];

    const driftHarness = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(10), makeOpenIssue(11)],
          }),
        fetchIssueContext: async ({ issueNumber }) => {
          if (issueNumber === 10) {
            return await Promise.resolve({
              ok: true,
              context: makeIssueContext(10, { openPullRequestCount: 1 }),
            });
          }

          return await Promise.resolve({
            ok: true,
            context: makeIssueContext(issueNumber),
          });
        },
      },
      shell: {
        runCommandProcess: async (command) => {
          executedCommands.push(command);

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "ok\n",
            stderr: "",
          });
        },
      },
    });

    try {
      const driftResult = await executeFlow(
        [],
        { yes: true },
        driftHarness.host
      );

      expect(driftResult.exitCode).toBe(0);
      expect(executedCommands).toEqual(["echo ok-11"]);
      expect(driftHarness.stdoutLines.join("\n")).toContain(
        "– Skipped Issue #10: Issue 10 (has 1 open pull request)"
      );
      expect(driftHarness.stdoutLines.join("\n")).toContain("Skipped: 1");
    } finally {
      driftHarness.runStore.close();
    }
  });

  it("handles --dry-run without --limit and without -y, listing all eligible issues in number ASC order", async () => {
    let promptCalled = false;

    const { stdoutLines, runStore, host } = createBaseHarness(
      PROMPT_PIPELINE_CONFIG,
      {
        tty: {
          stdinIsTTY: false,
          prompt: {
            confirm: async () => {
              promptCalled = true;

              return await Promise.resolve(true);
            },
          },
        },
        github: {
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(30), makeOpenIssue(5), makeOpenIssue(12)],
            }),
        },
      }
    );

    try {
      const result = await executeFlow([], { dryRun: true }, host);

      expect(result.exitCode).toBe(0);
      expect(promptCalled).toBe(false);
      expect(runStore.listRuns()).toEqual([]);
      expect(stdoutLines).toContain("Dry run");
      expect(stdoutLines).toContain("  #5  Issue 5");
      expect(stdoutLines).toContain("  #12  Issue 12");
      expect(stdoutLines).toContain("  #30  Issue 30");
      expect(stdoutLines.some((line) => line.includes("beyond --limit"))).toBe(
        false
      );
    } finally {
      runStore.close();
    }
  });
});

describe("executeFlow confirmation gate", () => {
  it("prompts before agy preflight and exits 0 with Flow cancelled. on decline", async () => {
    const callOrder: string[] = [];

    const prompt: RunConfirmPrompt = {
      confirm: async (message) => {
        callOrder.push(`prompt:${message}`);

        return await Promise.resolve(false);
      },
    };

    const { stdoutLines, stderrLines, runStore, host } = createBaseHarness(
      PROMPT_PIPELINE_CONFIG,
      {
        tty: { prompt },
        agy: {
          readiness: createFakeAgyReadiness({
            discoverModels: () => {
              callOrder.push("agy");

              return {
                ok: true,
                models: [],
                slugs: new Set(),
              };
            },
          }).readiness,
        },
      }
    );

    try {
      const result = await executeFlow([], {}, host);

      expect(result.exitCode).toBe(0);
      expect(callOrder).toEqual(["prompt:Start Flow?"]);
      expect(stderrLines.join("\n")).toContain("Repository: acme/hopper");
      expect(stdoutLines).toEqual(["Flow cancelled."]);
    } finally {
      runStore.close();
    }
  });

  it("exits 1 in non-TTY mode without --yes", async () => {
    const { stderrLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      { tty: { stdinIsTTY: false } }
    );

    try {
      const result = await executeFlow([], {}, host);

      expect(result.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain(
        "Cannot prompt for Flow confirmation in non-interactive mode. Re-run with --yes (-y) to proceed."
      );
    } finally {
      runStore.close();
    }
  });

  it("exits 130 when confirmation prompt is cancelled with Ctrl-C", async () => {
    const cancelledError = new Error("Prompt cancelled");
    cancelledError.name = "PromptCancelledError";

    const { runStore, host } = createBaseHarness(COMMAND_ONLY_CONFIG, {
      tty: {
        prompt: {
          confirm: async () => {
            await Promise.resolve();
            throw cancelledError;
          },
        },
      },
    });

    try {
      const result = await executeFlow([], {}, host);

      expect(result.exitCode).toBe(130);
    } finally {
      runStore.close();
    }
  });

  it("proceeds to agy preflight and execution in order when confirmation prompt returns true", async () => {
    const callOrder: string[] = [];

    const { stdoutLines, runStore, host } = createBaseHarness(
      PROMPT_PIPELINE_CONFIG,
      {
        github: {
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(7)],
            }),
        },
        tty: {
          prompt: {
            confirm: async () => {
              callOrder.push("prompt:yes");

              return await Promise.resolve(true);
            },
          },
        },
        agy: {
          readiness: createAgyReadiness({
            which: () => {
              callOrder.push("agy:detect");

              return "/usr/local/bin/agy";
            },
            runProcess: async (args) => {
              if (args[1] === "login") {
                callOrder.push("agy:auth");

                return await Promise.resolve({
                  exitCode: 0,
                  stdout: "signed in",
                  stderr: "",
                });
              }

              callOrder.push("agy:models");

              return await Promise.resolve({
                exitCode: 0,
                stdout: "claude-sonnet-4\tClaude Sonnet 4\n",
                stderr: "",
              });
            },
          }),
          transport: createFakeAgyTurnTransport({
            promptTurn: async (turnOptions) => {
              callOrder.push("run:agy-step");
              await turnOptions.onSessionEstablished?.("conv-1");

              return await Promise.resolve({
                ok: true,
                conversationId: "conv-1",
                response: "Planned #7",
                stderr: "",
                activeExecutionMs: 1000,
                humanWaitMs: 0,
              });
            },
          }).transport,
        },
      }
    );

    try {
      const result = await executeFlow([], {}, host);

      expect(result.exitCode).toBe(0);
      expect(callOrder[0]).toBe("prompt:yes");
      expect(callOrder.some((entry) => entry.startsWith("agy:"))).toBe(true);
      expect(callOrder.at(-1)).toBe("run:agy-step");
      expect(stdoutLines.join("\n")).toContain("Executed: 1 (1 succeeded)");
    } finally {
      runStore.close();
    }
  });
});

describe("executeFlow multi-Run execution, refresh, drift, errors, and signals", () => {
  it("runs issues in number ASC order, links flowId in Run Store, and prints final summary", async () => {
    const executedCommands: string[] = [];
    let openFetchCount = 0;

    const { stdoutLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      {
        github: {
          fetchOpenIssues: async () => {
            openFetchCount += 1;

            if (openFetchCount === 1) {
              return await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(10), makeOpenIssue(2)],
              });
            }

            if (openFetchCount === 2) {
              return await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(10), makeOpenIssue(15)],
              });
            }

            if (openFetchCount === 3) {
              return await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(15)],
              });
            }

            return await Promise.resolve({ ok: true, issues: [] });
          },
        },
        shell: {
          runCommandProcess: async (command) => {
            executedCommands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: "ok\n",
              stderr: "",
            });
          },
        },
      }
    );

    try {
      const result = await executeFlow([], { yes: true }, host);

      expect(result.exitCode).toBe(0);
      expect(executedCommands).toEqual([
        "echo ok-2",
        "echo ok-10",
        "echo ok-15",
      ]);

      const output = stdoutLines.join("\n");
      expect(output).toContain("Flow: flow-20261224-020000-abcdef");
      expect(output).toContain("[1/2] Issue #2: Issue 2");
      expect(output).toContain("Queue refreshed: +1 added (#15) — 2 remaining");
      expect(output).toContain("Flow ID: flow-20261224-020000-abcdef");
      expect(output).toContain("Status: succeeded");
      expect(output).toContain("Executed: 3 (3 succeeded)");
      expect(output).toContain(
        "Inspect with: hopper runs --flow flow-20261224-020000-abcdef"
      );

      const runs = runStore.listRuns();
      expect(runs).toHaveLength(3);
      expect(runs.every((run) => run.trigger === "flow")).toBe(true);
      expect(
        runs.every((run) => run.flowId === "flow-20261224-020000-abcdef")
      ).toBe(true);
    } finally {
      runStore.close();
    }
  });

  it("enforces at-most-once attemptedIssues even if a completed issue stays open on refresh", async () => {
    const executedIssues: number[] = [];

    const { runStore, host } = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          }),
      },
      shell: {
        runCommandProcess: async (command) => {
          const num = Number(command.replace("echo ok-", ""));
          executedIssues.push(num);

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "ok\n",
            stderr: "",
          });
        },
      },
    });

    try {
      const result = await executeFlow([], { yes: true }, host);

      expect(result.exitCode).toBe(0);
      expect(executedIssues).toEqual([1, 2]);
    } finally {
      runStore.close();
    }
  });

  it("drops issues removed during between-Run refresh and prints removal diff notice", async () => {
    let openFetchCount = 0;
    const executedCommands: string[] = [];

    const { stdoutLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      {
        github: {
          fetchOpenIssues: async () => {
            openFetchCount += 1;

            if (openFetchCount === 1) {
              return await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(1), makeOpenIssue(2), makeOpenIssue(3)],
              });
            }

            if (openFetchCount === 2) {
              // Issue #2 was closed/excluded externally before it ran
              return await Promise.resolve({
                ok: true,
                issues: [makeOpenIssue(3)],
              });
            }

            return await Promise.resolve({ ok: true, issues: [] });
          },
        },
        shell: {
          runCommandProcess: async (command) => {
            executedCommands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: "ok\n",
              stderr: "",
            });
          },
        },
      }
    );

    try {
      const result = await executeFlow([], { yes: true }, host);

      expect(result.exitCode).toBe(0);
      expect(executedCommands).toEqual(["echo ok-1", "echo ok-3"]);
      expect(stdoutLines.join("\n")).toContain(
        "Queue refreshed: -1 removed (#2) — 1 remaining"
      );
    } finally {
      runStore.close();
    }
  });

  it("stops on first Run failure under fail-fast default, and continues under --continue-on-error", async () => {
    const ffExecuted: number[] = [];

    const ff = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          }),
      },
      shell: {
        runCommandProcess: async (command) => {
          const num = Number(command.replace("echo ok-", ""));
          ffExecuted.push(num);

          return await Promise.resolve({
            status: "exited",
            exitCode: num === 1 ? 1 : 0,
            stdout: "",
            stderr: "boom\n",
          });
        },
      },
    });

    try {
      const res = await executeFlow([], { yes: true }, ff.host);

      expect(res.exitCode).toBe(1);
      expect(ffExecuted).toEqual([1]);
      expect(ff.stdoutLines.join("\n")).toContain(
        "Status: failed (stopped on first failure)"
      );
    } finally {
      ff.runStore.close();
    }

    const coeExecuted: number[] = [];

    const coe = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          }),
      },
      shell: {
        runCommandProcess: async (command) => {
          const num = Number(command.replace("echo ok-", ""));
          coeExecuted.push(num);

          return await Promise.resolve({
            status: "exited",
            exitCode: num === 1 ? 1 : 0,
            stdout: "",
            stderr: num === 1 ? "boom\n" : "",
          });
        },
      },
    });

    try {
      const res = await executeFlow(
        [],
        { yes: true, continueOnError: true },
        coe.host
      );

      expect(res.exitCode).toBe(1);
      expect(coeExecuted).toEqual([1, 2]);
      expect(coe.stdoutLines.join("\n")).toContain(
        "Executed: 2 (1 succeeded, 1 failed)"
      );
    } finally {
      coe.runStore.close();
    }
  });

  it("skips drifted issues without Run Store row, failure, refresh, or --limit consumption", async () => {
    let openFetchCount = 0;
    const executedCommands: string[] = [];

    const { stdoutLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      {
        github: {
          fetchOpenIssues: async () => {
            openFetchCount += 1;

            return await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(1), makeOpenIssue(2), makeOpenIssue(3)],
            });
          },
          fetchIssueContext: async ({ issueNumber }) => {
            if (issueNumber === 1) {
              return await Promise.resolve({
                ok: true,
                context: makeIssueContext(1, { state: "CLOSED" }),
              });
            }

            return await Promise.resolve({
              ok: true,
              context: makeIssueContext(issueNumber),
            });
          },
        },
        shell: {
          runCommandProcess: async (command) => {
            executedCommands.push(command);

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              stdout: "ok\n",
              stderr: "",
            });
          },
        },
      }
    );

    try {
      const result = await executeFlow([], { yes: true, limit: "1" }, host);

      expect(result.exitCode).toBe(0);
      expect(executedCommands).toEqual(["echo ok-2"]);
      expect(openFetchCount).toBe(1);
      expect(runStore.listRuns()).toHaveLength(1);
      expect(stdoutLines.join("\n")).toContain(
        "– Skipped Issue #1: Issue 1 (closed)"
      );
      expect(stdoutLines.join("\n")).toContain("Skipped: 1");
      expect(stdoutLines.join("\n")).toContain(
        "Status: succeeded (reached --limit 1)"
      );
    } finally {
      runStore.close();
    }
  });

  it("aborts immediately on systemic fetch error even under --continue-on-error, but continues on non-systemic fetch error", async () => {
    const systemic = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: false,
            reason: "rate-limited",
            httpStatus: 403,
            message: "GitHub API rate limit exceeded.",
          }),
      },
    });

    try {
      const res = await executeFlow(
        [],
        { yes: true, continueOnError: true },
        systemic.host
      );

      expect(res.exitCode).toBe(1);
      expect(systemic.runStore.listRuns()).toEqual([]);
      expect(systemic.stdoutLines.join("\n")).toContain(
        "aborted on systemic GitHub error: rate-limited"
      );
    } finally {
      systemic.runStore.close();
    }

    let nonSystemicOpenFetchCount = 0;

    const nonSystemic = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () => {
          nonSystemicOpenFetchCount += 1;

          return await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          });
        },
        fetchIssueContext: async ({ issueNumber }) => {
          if (issueNumber === 1) {
            return await Promise.resolve({
              ok: false,
              reason: "not-found",
              httpStatus: 404,
              message: "Issue #1 not found.",
            });
          }

          return await Promise.resolve({
            ok: true,
            context: makeIssueContext(2),
          });
        },
      },
    });

    try {
      const res = await executeFlow(
        [],
        { yes: true, continueOnError: true, limit: "1" },
        nonSystemic.host
      );

      expect(res.exitCode).toBe(1);
      expect(nonSystemicOpenFetchCount).toBe(1);
      expect(nonSystemic.runStore.listRuns()).toHaveLength(1);
      expect(nonSystemic.stdoutLines.join("\n")).toContain(
        "✗ Issue #1: Issue 1 (fetch failed)"
      );
      expect(nonSystemic.stdoutLines.join("\n")).toContain(
        "Executed: 1 (1 succeeded)"
      );
      expect(nonSystemic.stdoutLines.join("\n")).toContain("Fetch failed: 1");
    } finally {
      nonSystemic.runStore.close();
    }

    const failFastFetch = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: false,
            reason: "not-found",
            httpStatus: 404,
            message: "Issue #1 not found.",
          }),
      },
    });

    try {
      const res = await executeFlow([], { yes: true }, failFastFetch.host);

      expect(res.exitCode).toBe(1);
      expect(failFastFetch.runStore.listRuns()).toEqual([]);
      expect(failFastFetch.stdoutLines.join("\n")).toContain(
        "Status: failed (stopped on first failure)"
      );
    } finally {
      failFastFetch.runStore.close();
    }
  });

  it("aborts immediately on between-Run refresh failure even under --continue-on-error", async () => {
    let calls = 0;

    const { stdoutLines, stderrLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      {
        github: {
          fetchOpenIssues:
            async (): Promise<FetchOpenRepositoryIssuesResult> => {
              calls += 1;

              if (calls === 1) {
                return await Promise.resolve({
                  ok: true,
                  issues: [makeOpenIssue(1), makeOpenIssue(2)],
                });
              }

              return await Promise.resolve({
                ok: false,
                reason: "network",
                httpStatus: null,
                message: "Refresh network timeout",
              });
            },
        },
      }
    );

    try {
      const result = await executeFlow(
        [],
        { yes: true, continueOnError: true },
        host
      );

      expect(result.exitCode).toBe(1);
      expect(runStore.listRuns()).toHaveLength(1);
      expect(stderrLines.join("\n")).toContain("Refresh network timeout");
      expect(stdoutLines.join("\n")).toContain(
        "Status: failed (aborted on queue refresh failure)"
      );
    } finally {
      runStore.close();
    }
  });

  it("handles Flow-level Run Store degradation gracefully with single note in final summary", async () => {
    const { stdoutLines, stderrLines, runStore, host } = createBaseHarness(
      COMMAND_ONLY_CONFIG,
      {
        store: {
          kind: "owned",
          open: (): RunStore => {
            throw new RunStoreError(
              "/tmp/runs.db",
              "io-error",
              "Permission denied"
            );
          },
        },
        github: {
          fetchOpenIssues: async () =>
            await Promise.resolve({
              ok: true,
              issues: [makeOpenIssue(1)],
            }),
        },
      }
    );

    try {
      const result = await executeFlow([], { yes: true }, host);

      expect(result.exitCode).toBe(0);
      expect(stderrLines.join("\n")).toContain(
        "Run Store persistence disabled for this Flow"
      );
      expect(stdoutLines.join("\n")).toContain(
        "Note: Run Store persistence was degraded for this Flow"
      );
      expect(stdoutLines.join("\n")).not.toContain("Inspect with:");
    } finally {
      runStore.close();
    }
  });

  it("exits 130 on SIGINT and 143 on SIGTERM during execution while printing final summary", async () => {
    let emitSigint: (() => void) | null = null;

    const h1 = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1), makeOpenIssue(2)],
          }),
      },
      shell: {
        runCommandProcess: async () => {
          emitSigint?.();

          return await Promise.resolve({
            status: "interrupted",
            stdout: "",
            stderr: "",
          });
        },
      },
    });

    emitSigint = () => {
      h1.emitSignal("SIGINT");
    };

    try {
      const res = await executeFlow([], { yes: true }, h1.host);

      expect(res.exitCode).toBe(130);
      expect(h1.stdoutLines.join("\n")).toContain(
        "Status: interrupted (interrupted by SIGINT)"
      );
    } finally {
      h1.runStore.close();
    }

    let emitSigterm: (() => void) | null = null;

    const h2 = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true,
            issues: [makeOpenIssue(1)],
          }),
      },
      shell: {
        runCommandProcess: async () => {
          emitSigterm?.();

          return await Promise.resolve({
            status: "interrupted",
            stdout: "",
            stderr: "",
          });
        },
      },
    });

    emitSigterm = () => {
      h2.emitSignal("SIGTERM");
    };

    try {
      const res = await executeFlow([], { yes: true }, h2.host);

      expect(res.exitCode).toBe(143);
      expect(h2.stdoutLines.join("\n")).toContain(
        "Status: interrupted (interrupted by SIGTERM)"
      );
    } finally {
      h2.runStore.close();
    }
  });

  it("fails fast before remote calls when --in-place and --keep-worktree are combined or --keep-worktree is used with in-place workspace", async () => {
    let remoteCalled = false;

    const h1 = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        resolveAuth: async () => {
          remoteCalled = true;

          return await Promise.resolve({ kind: "gh-cli" as const });
        },
        fetchOpenIssues: async () => {
          remoteCalled = true;

          return await Promise.resolve({
            ok: true as const,
            issues: [makeOpenIssue(1)],
          });
        },
      },
    });

    try {
      const res = await executeFlow(
        [],
        { yes: true, inPlace: true, keepWorktree: true },
        h1.host
      );

      expect(res.exitCode).toBe(1);
      expect(remoteCalled).toBe(false);
      expect(h1.stderrLines.join("\n")).toContain(
        "Cannot combine --in-place and --keep-worktree"
      );
    } finally {
      h1.runStore.close();
    }

    const h2 = createBaseHarness(COMMAND_ONLY_CONFIG, {
      github: {
        resolveAuth: async () => {
          remoteCalled = true;

          return await Promise.resolve({ kind: "gh-cli" as const });
        },
        fetchOpenIssues: async () => {
          remoteCalled = true;

          return await Promise.resolve({
            ok: true as const,
            issues: [makeOpenIssue(1)],
          });
        },
      },
    });

    try {
      const res = await executeFlow(
        [],
        { yes: true, keepWorktree: true },
        h2.host
      );

      expect(res.exitCode).toBe(1);
      expect(remoteCalled).toBe(false);
      expect(h2.stderrLines.join("\n")).toContain("--keep-worktree");
      expect(h2.stderrLines.join("\n")).toContain("in-place");
    } finally {
      h2.runStore.close();
    }
  });

  it("exports HOPPER_WORKSPACE_MODE=in-place and strips inherited HOPPER_BASE_BRANCH for command Steps and agy prompt turns during Flow Runs", async () => {
    const mixedConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "mixed",
      pipelines: {
        mixed: {
          conversation: "shared",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
            },
            {
              name: "check",
              type: "command",
              command: "echo ok",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      },
    };

    const commandCalls: {
      cwd: string;
      workspaceMode: string | undefined;
      baseBranch: string | undefined;
      hasBaseBranchKey: boolean;
    }[] = [];

    const agyTransport = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-flow-ws-1",
          response: "Planned.",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        }),
    });

    const h = createBaseHarness(mixedConfig, {
      env: {
        HOPPER_BASE_BRANCH: "outer-worktree-base",
      },
      github: {
        fetchOpenIssues: async () =>
          await Promise.resolve({
            ok: true as const,
            issues: [makeOpenIssue(1)],
          }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true as const,
            context: makeIssueContext(1),
          }),
      },
      agy: {
        readiness: createFakeAgyReadiness({
          discoverModels: {
            ok: true,
            models: [{ slug: "claude-sonnet-4", label: "Claude Sonnet 4" }],
            slugs: new Set(["claude-sonnet-4"]),
          },
        }).readiness,
        transport: agyTransport.transport,
      },
      shell: {
        runCommandProcess: async (_command, options) => {
          commandCalls.push({
            cwd: options.cwd,
            workspaceMode: options.env.HOPPER_WORKSPACE_MODE,
            baseBranch: options.env.HOPPER_BASE_BRANCH,
            hasBaseBranchKey: "HOPPER_BASE_BRANCH" in options.env,
          });

          return await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "ok",
            stderr: "",
          });
        },
      },
    });

    try {
      const res = await executeFlow([], { yes: true, inPlace: true }, h.host);

      expect(res.exitCode).toBe(0);
      expect(commandCalls).toEqual([
        {
          cwd: h.cwd,
          workspaceMode: "in-place",
          baseBranch: undefined,
          hasBaseBranchKey: false,
        },
      ]);

      expect(agyTransport.promptCalls).toHaveLength(1);
      expect(agyTransport.promptCalls[0]?.cwd).toBe(h.cwd);
      expect(agyTransport.promptCalls[0]?.env?.HOPPER_WORKSPACE_MODE).toBe(
        "in-place"
      );
      expect(agyTransport.promptCalls[0]?.env?.HOPPER_BASE_BRANCH).toBe(
        undefined
      );
      expect(
        "HOPPER_BASE_BRANCH" in (agyTransport.promptCalls[0]?.env ?? {})
      ).toBe(false);
    } finally {
      h.runStore.close();
    }
  });
});
