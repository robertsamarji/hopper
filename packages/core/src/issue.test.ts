import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import type { IssuePrompt, IssueRunOptions } from "./issue.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import type { RunStore } from "./run-store.ts";
import { executeRunsShow } from "./runs.ts";
import type { SignalEventTarget, TerminationSignal } from "./runtime.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";

const tempDirs: string[] = [];

const createTempProject = (config: HopperConfig): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-issue-test-"));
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
  flow: {
    includeLabels: { mode: "match-all", labels: ["ready"] },
    excludeLabels: { mode: "any", labels: ["blocked"] },
    skipParentIssues: true,
    skipBlockedIssues: true,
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

const makeIssueContext = (
  overrides: Partial<GitHubIssueContext["issue"]> = {}
): GitHubIssueContext => ({
  issue: {
    number: 42,
    url: "https://github.com/acme/hopper/issues/42",
    title: "Implement hopper issue command",
    state: "OPEN",
    issueType: "Feature",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    labels: ["ready"],
    body: "Issue body",
    comments: [],
    ...overrides,
  },
  parent: null,
});

const createFakeSignalTarget = () => {
  const listeners = new Map<TerminationSignal, Set<() => void>>([
    ["SIGINT", new Set()],
    ["SIGTERM", new Set()],
  ]);

  const target: SignalEventTarget = {
    on: (event, listener) => {
      listeners.get(event)?.add(listener);
    },
    off: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
  };

  return {
    target,
    emit: (signal: TerminationSignal) => {
      const registered = listeners.get(signal);

      if (registered === undefined) {
        return;
      }

      for (const listener of registered) {
        listener();
      }
    },
  };
};

const createReadyAgyPreflight = (): NonNullable<IssueRunOptions["agy"]> => ({
  detectAgy: async () =>
    await Promise.resolve({
      status: "installed",
      path: "/usr/local/bin/agy",
    }),
  checkAuth: async () =>
    await Promise.resolve({
      status: "authenticated",
      detail: "signed in",
    }),
  runProcess: async () =>
    await Promise.resolve({
      exitCode: 0,
      stdout: "claude-sonnet-4\tClaude Sonnet 4\n",
      stderr: "",
    }),
});

const assertRunsShowJsonMatchesStore = (
  store: RunStore,
  runId: string
): void => {
  const stored = store.getRun(runId);
  expect(stored).not.toBeNull();

  const jsonChunks: string[] = [];

  const showResult = executeRunsShow([runId], {
    formatExplicit: true,
    runStore: store,
    stdout: (line) => {
      jsonChunks.push(line);
    },
    stderr: () => {},
  });

  expect(showResult.exitCode).toBe(0);
  expect(JSON.parse(jsonChunks.join("\n"))).toEqual(stored);
};

describe("executeIssue", () => {
  it("fails with exit 1 on missing, extra, /pull/, and cross-repo targets", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const stderrLines: string[] = [];

    const missing = await executeIssue(
      [],
      {},
      {
        cwd: projectRoot,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(missing.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("Missing");

    stderrLines.length = 0;

    const extra = await executeIssue(
      ["42", "43"],
      {},
      {
        cwd: projectRoot,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(extra.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("Unexpected");

    stderrLines.length = 0;

    const pullUrl = await executeIssue(
      ["https://github.com/acme/hopper/pull/42"],
      {},
      {
        cwd: projectRoot,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(pullUrl.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("pull request");

    stderrLines.length = 0;

    const crossRepo = await executeIssue(
      ["https://github.com/other/repo/issues/42"],
      {},
      {
        cwd: projectRoot,
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(crossRepo.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("other/repo");
    expect(stderrLines.join("\n")).toContain("acme/hopper");
  });

  it("enforces exact pre-execution order and does not run agy preflight or create a Run when warning is declined", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    const trace: string[] = [];
    const stderrLines: string[] = [];
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });

    const promptCalls: { message: string; defaultValue?: boolean }[] = [];

    const prompt: IssuePrompt = {
      confirm: async (message, opts) => {
        trace.push("warning-prompt");
        promptCalls.push({ message, defaultValue: opts?.default });

        return await Promise.resolve(false);
      },
    };

    try {
      const result = await executeIssue(
        ["42"],
        {},
        {
          cwd: projectRoot,
          stdinIsTTY: true,
          stdoutIsTTY: false,
          prompt,
          runStore: store,
          detectOriginRepo: async () => {
            trace.push("detect-origin");

            return await Promise.resolve({ owner: "acme", repo: "hopper" });
          },
          resolveAuth: async () => {
            trace.push("resolve-auth");

            return await Promise.resolve({
              kind: "token",
              token: "ghp_testtoken1234",
              source: "gh-token-env",
            });
          },
          fetchIssueContext: async () => {
            trace.push("fetch-issue");

            return await Promise.resolve({
              ok: true,
              context: makeIssueContext({
                state: "CLOSED",
                labels: ["blocked"],
                issueType: "Epic",
                subIssuesSummary: { total: 2 },
                issueDependenciesSummary: { blockedBy: 3 },
              }),
            });
          },
          agy: {
            detectAgy: async () => {
              trace.push("agy-preflight");

              return await Promise.resolve({
                status: "installed",
                path: "/usr/local/bin/agy",
              });
            },
          },
          stderr: (line) => {
            stderrLines.push(line);
          },
        }
      );

      expect(result.exitCode).toBe(0);
      expect(trace).toEqual([
        "detect-origin",
        "resolve-auth",
        "fetch-issue",
        "warning-prompt",
      ]);
      expect(promptCalls).toEqual([
        { message: "Proceed anyway?", defaultValue: false },
      ]);

      const errOutput = stderrLines.join("\n");
      expect(errOutput).toContain(
        "Issue #42: Implement hopper issue command [CLOSED]"
      );
      expect(errOutput).toContain("  - Issue is closed.");
      expect(errOutput).toContain("  - Missing required label: ready.");
      expect(errOutput).toContain("  - Has excluded label: blocked.");
      expect(errOutput).toContain(
        "  - Issue is a parent issue with 2 sub-issues"
      );
      expect(errOutput).toContain(
        "  - Issue is blocked by 3 open issues (skipBlockedIssues is enabled)."
      );
      expect(errOutput).toContain("  - Has excluded Issue Type: Epic.");

      expect(store.listRuns()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("blocks in non-TTY without --yes and bypasses with --yes logging a concise override notice to stderr", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });
    const stderrLines: string[] = [];
    const stdoutLines: string[] = [];

    const baseOptions: IssueRunOptions = {
      cwd: projectRoot,
      stdinIsTTY: false,
      stdoutIsTTY: false,
      runStore: store,
      detectOriginRepo: async () =>
        await Promise.resolve({ owner: "acme", repo: "hopper" }),
      resolveAuth: async () =>
        await Promise.resolve({
          kind: "token",
          token: "ghp_testtoken1234",
          source: "gh-token-env",
        }),
      fetchIssueContext: async () =>
        await Promise.resolve({
          ok: true,
          context: makeIssueContext({ state: "CLOSED" }),
        }),
      runCommandProcess: async (command) =>
        await Promise.resolve({
          status: "exited",
          exitCode: 0,
          signal: null,
          stdout: `ran ${command}\n`,
          stderr: "",
        }),
      stdout: (line) => {
        stdoutLines.push(line);
      },
      stderr: (line) => {
        stderrLines.push(line);
      },
    };

    try {
      const blocked = await executeIssue(["42"], {}, baseOptions);

      expect(blocked.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain("--yes");
      expect(store.listRuns()).toEqual([]);

      stderrLines.length = 0;
      stdoutLines.length = 0;

      const overridden = await executeIssue(["42"], { yes: true }, baseOptions);

      expect(overridden.exitCode).toBe(0);
      expect(stderrLines.join("\n")).toContain("--yes");
      expect(stderrLines.join("\n")).toContain("Issue #42");
      expect(stdoutLines.join("\n")).toContain("Status: succeeded");
      expect(stdoutLines.join("\n")).toContain(
        "Inspect with: hopper runs show"
      );

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("succeeded");
    } finally {
      store.close();
    }
  });

  it("runs exact full order through agy preflight and single issue fetch when confirmed", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });
    const trace: string[] = [];
    let fetchCount = 0;

    try {
      const result = await executeIssue(
        ["https://github.com/ACME/Hopper/issues/42/?tab=1#top"],
        { pipeline: "work" },
        {
          cwd: projectRoot,
          stdinIsTTY: true,
          stdoutIsTTY: false,
          runStore: store,
          detectOriginRepo: async () => {
            trace.push("detect-origin");

            return await Promise.resolve({ owner: "acme", repo: "hopper" });
          },
          resolveAuth: async () => {
            trace.push("resolve-auth");

            return await Promise.resolve({ kind: "gh-cli" });
          },
          fetchIssueContext: async () => {
            fetchCount += 1;
            trace.push("fetch-issue");

            return await Promise.resolve({
              ok: true,
              context: makeIssueContext(),
            });
          },
          agy: {
            detectAgy: async () => {
              trace.push("agy-detect");

              return await Promise.resolve({
                status: "installed",
                path: "/usr/local/bin/agy",
              });
            },
            checkAuth: async () => {
              trace.push("agy-auth");

              return await Promise.resolve({
                status: "authenticated",
                detail: "signed in",
              });
            },
            runProcess: async () => {
              trace.push("agy-models");

              return await Promise.resolve({
                exitCode: 0,
                stdout: "claude-sonnet-4\tClaude Sonnet 4\n",
                stderr: "",
              });
            },
          },
          agyTransport: createFakeAgyTurnTransport({
            promptTurn: async (options) => {
              trace.push("run-agy");
              await options.onSessionEstablished?.("conv-42");

              return await Promise.resolve({
                ok: true,
                conversationId: "conv-42",
                response: "Done",
                stderr: "non-fatal stderr",
                activeExecutionMs: 1200,
                humanWaitMs: 0,
              });
            },
          }).transport,
          stdout: () => {},
          stderr: () => {},
        }
      );

      expect(result.exitCode).toBe(0);
      expect(fetchCount).toBe(1);
      expect(trace).toEqual([
        "detect-origin",
        "resolve-auth",
        "fetch-issue",
        "agy-detect",
        "agy-auth",
        "agy-models",
        "run-agy",
      ]);

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.sharedConversationId).toBe("conv-42");
    } finally {
      store.close();
    }
  });

  it("continues gracefully when Run Store is degraded and prints degraded note", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const brokenStore: RunStore = {
      dbPath: "/tmp/broken-runs.db",
      createRun: () => {
        throw new RunStoreError("/tmp/broken-runs.db", "io-error", "disk full");
      },
      setSharedConversationId: () => {},
      setHumanWaitMs: () => {},
      upsertRunStep: () => {},
      completeRun: () => {},
      listRuns: () => [],
      getRun: () => null,
      getRunHeaders: () => ({ found: [], missingIds: [] }),
      deleteRuns: () => ({ deleted: true, deletedCount: 0 }),
      close: () => {},
      [Symbol.dispose]: () => {},
    };

    const result = await executeIssue(
      ["42"],
      {},
      {
        cwd: projectRoot,
        stdoutIsTTY: false,
        runStore: brokenStore,
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(),
          }),
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok\n",
            stderr: "",
          }),
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(stderrLines.join("\n")).toContain("Run Store persistence disabled");
    expect(stdoutLines.join("\n")).toContain("Status: succeeded");
    expect(stdoutLines.join("\n")).toContain(
      "Run Store persistence was degraded"
    );
  });

  it("exits 130 on SIGINT and 143 on SIGTERM, persisting interrupted and printing interrupted footer", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });

    const runWithSignal = async (signalName: TerminationSignal) => {
      const fakeSignals = createFakeSignalTarget();
      const stdoutLines: string[] = [];

      const result = await executeIssue(
        ["42"],
        {},
        {
          cwd: projectRoot,
          stdoutIsTTY: false,
          runStore: store,
          signalTarget: fakeSignals.target,
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(),
            }),
          runCommandProcess: async (_command, opts) => {
            fakeSignals.emit(signalName);

            expect(opts.signal?.aborted).toBe(true);

            return await Promise.resolve({
              status: "interrupted",
              stdout: "partial out",
              stderr: "",
            });
          },
          stdout: (line) => {
            stdoutLines.push(line);
          },
          stderr: () => {},
        }
      );

      return { exitCode: result.exitCode, out: stdoutLines.join("\n") };
    };

    try {
      const sigintRun = await runWithSignal("SIGINT");
      expect(sigintRun.exitCode).toBe(130);
      expect(sigintRun.out).toContain("Status: interrupted");
      expect(sigintRun.out).toContain("Inspect with: hopper runs show");

      const sigtermRun = await runWithSignal("SIGTERM");
      expect(sigtermRun.exitCode).toBe(143);
      expect(sigtermRun.out).toContain("Status: interrupted");
      expect(sigtermRun.out).toContain("Inspect with: hopper runs show");

      const runs = store.listRuns();
      expect(runs).toHaveLength(2);
      expect(runs[0]?.status).toBe("interrupted");
      expect(runs[1]?.status).toBe("interrupted");
    } finally {
      store.close();
    }
  });

  it("escalates second SIGINT to forceKillSignal and exits 130", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const fakeSignals = createFakeSignalTarget();
    let forceKillObserved = false;

    const result = await executeIssue(
      ["42"],
      {},
      {
        cwd: projectRoot,
        stdoutIsTTY: false,
        signalTarget: fakeSignals.target,
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(),
          }),
        runCommandProcess: async (_command, opts) => {
          fakeSignals.emit("SIGINT");
          fakeSignals.emit("SIGINT");
          forceKillObserved = opts.forceKillSignal?.aborted === true;

          return await Promise.resolve({
            status: "interrupted",
            stdout: "",
            stderr: "",
          });
        },
        stdout: () => {},
        stderr: () => {},
      }
    );

    expect(forceKillObserved).toBe(true);
    expect(result.exitCode).toBe(130);
  });

  it("exits 1 when GitHub reports a pull request or when a pipeline step fails", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });
    const stderrLines: string[] = [];
    const stdoutLines: string[] = [];

    try {
      const prResult = await executeIssue(
        ["99"],
        {},
        {
          cwd: projectRoot,
          runStore: store,
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: false,
              reason: "pull-request",
              message:
                "Issue #99 in acme/hopper is a pull request, not an issue.",
              httpStatus: null,
            }),
          stderr: (line) => {
            stderrLines.push(line);
          },
        }
      );

      expect(prResult.exitCode).toBe(1);
      expect(stderrLines.join("\n")).toContain("pull request");
      expect(store.listRuns()).toEqual([]);

      const failedResult = await executeIssue(
        ["42"],
        {},
        {
          cwd: projectRoot,
          stdoutIsTTY: false,
          runStore: store,
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(),
            }),
          runCommandProcess: async () =>
            await Promise.resolve({
              status: "exited",
              exitCode: 2,
              signal: null,
              stdout: "",
              stderr: "boom failure detail",
            }),
          stdout: (line) => {
            stdoutLines.push(line);
          },
          stderr: () => {},
        }
      );

      expect(failedResult.exitCode).toBe(1);
      expect(stdoutLines.join("\n")).toContain("Status: failed");
      expect(stdoutLines.join("\n")).toContain("Step: check");
      expect(stdoutLines.join("\n")).toContain("boom failure detail");
      expect(store.listRuns()).toHaveLength(1);
      expect(store.listRuns()[0]?.status).toBe("failed");
    } finally {
      store.close();
    }
  });

  it("exits 130/143 cleanly without stderr output when SIGINT/SIGTERM arrives mid-fetch", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const store = createRunStore({ dbPath: ":memory:" });

    try {
      for (const [sig, expectedExit] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        const fakeSignals = createFakeSignalTarget();
        const stderrLines: string[] = [];

        // oxlint-disable-next-line no-await-in-loop -- Sequential signal verification for SIGINT and SIGTERM.
        const result = await executeIssue(
          ["42"],
          {},
          {
            cwd: projectRoot,
            runStore: store,
            signalTarget: fakeSignals.target,
            detectOriginRepo: async () =>
              await Promise.resolve({ owner: "acme", repo: "hopper" }),
            resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
            fetchIssueContext: async (opts) => {
              expect(opts.signal).toBeDefined();
              fakeSignals.emit(sig);
              expect(opts.signal?.aborted).toBe(true);

              return await Promise.resolve({
                ok: false,
                reason: "interrupted",
                message: "GitHub GraphQL request was interrupted.",
                httpStatus: null,
              });
            },
            stderr: (line) => {
              stderrLines.push(line);
            },
          }
        );

        expect(result.exitCode).toBe(expectedExit);
        expect(stderrLines).toEqual([]);
        expect(store.listRuns()).toEqual([]);
      }
    } finally {
      store.close();
    }
  });

  it("exits 130/143 cleanly without stderr output when SIGINT/SIGTERM arrives mid-agy-preflight", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    const store = createRunStore({ dbPath: ":memory:" });

    try {
      for (const [sig, expectedExit] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        const fakeSignals = createFakeSignalTarget();
        const stderrLines: string[] = [];

        // oxlint-disable-next-line no-await-in-loop -- Sequential signal verification for SIGINT and SIGTERM.
        const result = await executeIssue(
          ["42"],
          {},
          {
            cwd: projectRoot,
            runStore: store,
            signalTarget: fakeSignals.target,
            detectOriginRepo: async () =>
              await Promise.resolve({ owner: "acme", repo: "hopper" }),
            resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(),
              }),
            agy: {
              detectAgy: async () =>
                await Promise.resolve({
                  status: "installed",
                  path: "/usr/local/bin/agy",
                }),
              checkAuth: async (opts) => {
                expect(opts?.signal).toBeDefined();
                fakeSignals.emit(sig);
                expect(opts?.signal?.aborted).toBe(true);

                return await Promise.resolve({ status: "interrupted" });
              },
            },
            stderr: (line) => {
              stderrLines.push(line);
            },
          }
        );

        expect(result.exitCode).toBe(expectedExit);
        expect(stderrLines).toEqual([]);
        expect(store.listRuns()).toEqual([]);
      }
    } finally {
      store.close();
    }
  });

  it("halts on soft-denied prompt Step and exposes permission-denied in runs show --format json", async () => {
    const promptStepConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "work",
      pipelines: {
        work: {
          conversation: "shared",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
            },
            {
              name: "downstream-check",
              type: "command",
              command: "echo should-not-run",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      },
    };

    const projectDir = createTempProject(promptStepConfig);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    let downstreamRan = false;

    try {
      const result = await executeIssue(
        ["42"],
        {},
        {
          cwd: projectDir,
          stdoutIsTTY: false,
          runStore: store,
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext() }),
          agy: createReadyAgyPreflight(),
          agyTransport: createFakeAgyTurnTransport({
            promptTurn: async () =>
              await Promise.resolve({
                ok: false,
                kind: "permission-denied",
                message:
                  '`agy` prompt turn denied actions under `permissions: "auto"`: command (Bash).',
                exitCode: 0,
                status: null,
                finishedReason: "end_turn",
                agyError: null,
                deniedActions: [{ action: "command", display_name: "Bash" }],
                stdout: "Intermediate message before sub-agent denial",
                stderr: "",
                excerpt: "Intermediate message before sub-agent denial",
                activeExecutionMs: 100,
                humanWaitMs: 0,
              }),
          }).transport,
          runCommandProcess: async () => {
            downstreamRan = true;

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              signal: null,
              stdout: "ran",
              stderr: "",
            });
          },
          stdout: () => {},
          stderr: () => {},
        }
      );

      expect(result.exitCode).toBe(1);
      expect(downstreamRan).toBe(false);

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      const runId = runs[0]?.id ?? "";
      assertRunsShowJsonMatchesStore(store, runId);

      const saved = store.getRun(runId);
      expect(saved?.status).toBe("failed");
      expect(saved?.sharedConversationId).toBeNull();
      expect(saved?.steps).toHaveLength(1);
      expect(saved?.steps[0]?.detail.stepType).toBe("prompt");

      if (saved?.steps[0]?.detail.stepType === "prompt") {
        expect(saved.steps[0].detail.failure?.kind).toBe("permission-denied");
        expect(saved.steps[0].detail.failure?.deniedActions).toEqual([
          { action: "command", display_name: "Bash" },
        ]);
      }
    } finally {
      store.close();
    }
  });

  it("halts on soft-denied prompt Outcome Handler and exposes permission-denied in runs show --format json", async () => {
    const outcomeHandlerConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "repair",
      pipelines: {
        repair: {
          conversation: "isolated",
          steps: [
            {
              name: "test",
              type: "command",
              command: "bun test",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: {
                action: "prompt",
                model: "claude-sonnet-4",
                permissions: "accept-edits",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Fix failing test" },
                maxOutputChars: 4000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                then: { action: "retry", maxRetries: 1 },
              },
            },
            {
              name: "ship",
              type: "command",
              command: "echo ship",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      },
    };

    const projectDir = createTempProject(outcomeHandlerConfig);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    let commandCalls = 0;

    try {
      const result = await executeIssue(
        ["42"],
        {},
        {
          cwd: projectDir,
          stdoutIsTTY: false,
          runStore: store,
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext() }),
          agy: createReadyAgyPreflight(),
          runCommandProcess: async () => {
            commandCalls += 1;

            return await Promise.resolve({
              status: "exited",
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr: "test failed",
            });
          },
          agyTransport: createFakeAgyTurnTransport({
            promptTurn: async () =>
              await Promise.resolve({
                ok: false,
                kind: "permission-denied",
                message:
                  '`agy` prompt turn denied actions under `permissions: "accept-edits"`: command (Bash).',
                exitCode: 0,
                status: null,
                finishedReason: "end_turn",
                agyError: null,
                deniedActions: [{ action: "command", display_name: "Bash" }],
                stdout: "Attempted repair",
                stderr: "",
                excerpt: "Attempted repair",
                activeExecutionMs: 100,
                humanWaitMs: 0,
              }),
          }).transport,
          stdout: () => {},
          stderr: () => {},
        }
      );

      expect(result.exitCode).toBe(1);
      expect(commandCalls).toBe(1);

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      const runId = runs[0]?.id ?? "";
      assertRunsShowJsonMatchesStore(store, runId);

      const saved = store.getRun(runId);
      expect(saved?.status).toBe("failed");
      expect(saved?.steps).toHaveLength(1);
      expect(saved?.steps[0]?.detail.stepType).toBe("command");

      if (saved?.steps[0]?.detail.stepType === "command") {
        const handler = saved.steps[0].detail.attempts[0]?.outcomeHandler;
        expect(handler?.handlerAction).toBe("prompt");

        if (handler?.handlerAction === "prompt") {
          expect(handler.failure?.kind).toBe("permission-denied");
          expect(handler.failure?.deniedActions).toEqual([
            { action: "command", display_name: "Bash" },
          ]);
        }
      }
    } finally {
      store.close();
    }
  });

  it("halts on soft-denied isolated summarization turn and exposes permission-denied in runs show --format json", async () => {
    const summarizationConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "isolated-work",
      pipelines: {
        "isolated-work": {
          conversation: "isolated",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 60,
              },
            },
            {
              name: "downstream-check",
              type: "command",
              command: "echo should-not-run",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
          ],
        },
      },
    };

    const projectDir = createTempProject(summarizationConfig);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });
    let agyCallCount = 0;
    let downstreamRan = false;

    try {
      const result = await executeIssue(
        ["42"],
        {},
        {
          cwd: projectDir,
          stdoutIsTTY: false,
          runStore: store,
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({ ok: true, context: makeIssueContext() }),
          agy: createReadyAgyPreflight(),
          agyTransport: createFakeAgyTurnTransport({
            promptTurn: async (options) => {
              agyCallCount += 1;
              await options.onSessionEstablished?.("conv-main-ok");

              return await Promise.resolve({
                ok: true,
                conversationId: "conv-main-ok",
                response: "Implemented changes",
                stderr: "",
                activeExecutionMs: 100,
                humanWaitMs: 0,
              });
            },
            summarizeTurn: async () => {
              agyCallCount += 1;

              return await Promise.resolve({
                ok: false,
                kind: "permission-denied",
                message:
                  "`agy` summarization turn denied actions under `--mode auto`: read_file (ReadFile).",
                exitCode: 0,
                status: "SUCCESS",
                finishedReason: null,
                agyError: null,
                deniedActions: [
                  { action: "read_file", display_name: "ReadFile" },
                ],
                stdout: JSON.stringify({
                  conversation_id: "conv-main-ok",
                  status: "SUCCESS",
                  response: "Partial summary before denial",
                  denied_actions: [
                    { action: "read_file", display_name: "ReadFile" },
                  ],
                }),
                stderr: "",
                excerpt: "Partial summary before denial",
                activeExecutionMs: 0,
                humanWaitMs: 0,
              });
            },
          }).transport,
          runCommandProcess: async () => {
            downstreamRan = true;

            return await Promise.resolve({
              status: "exited",
              exitCode: 0,
              signal: null,
              stdout: "ran",
              stderr: "",
            });
          },
          stdout: () => {},
          stderr: () => {},
        }
      );

      expect(result.exitCode).toBe(1);
      expect(agyCallCount).toBe(2);
      expect(downstreamRan).toBe(false);

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      const runId = runs[0]?.id ?? "";
      assertRunsShowJsonMatchesStore(store, runId);

      const saved = store.getRun(runId);
      expect(saved?.status).toBe("failed");
      expect(saved?.steps).toHaveLength(1);
      expect(saved?.steps[0]?.detail.stepType).toBe("prompt");

      if (saved?.steps[0]?.detail.stepType === "prompt") {
        expect(saved.steps[0].detail.summarization?.status).toBe("failed");

        if (saved.steps[0].detail.summarization?.status === "failed") {
          expect(saved.steps[0].detail.summarization.failure.kind).toBe(
            "permission-denied"
          );
          expect(
            saved.steps[0].detail.summarization.failure.deniedActions
          ).toEqual([{ action: "read_file", display_name: "ReadFile" }]);
        }
      }
    } finally {
      store.close();
    }
  });
});
