import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgyReadiness } from "./agy-readiness.ts";
import type { AgyReadiness } from "./agy-readiness.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import type { RunConfirmPrompt, RunHostOverrides } from "./run-host.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import type { RunStep, RunStore } from "./run-store.ts";
import { executeRunsShow } from "./runs.ts";
import type { TerminationSignal } from "./runtime.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";

const expectPromptStepConversation = (
  step: RunStep | undefined,
  expected: {
    conversation: "shared" | "isolated";
    conversationId: string;
    includedPreamble?: boolean;
  }
): void => {
  expect(step?.detail.stepType).toBe("prompt");

  if (step?.detail.stepType !== "prompt") {
    return;
  }

  expect(step.detail.conversation).toBe(expected.conversation);
  expect(step.detail.conversationId).toBe(expected.conversationId);

  if (expected.includedPreamble !== undefined) {
    expect(step.detail.includedPreamble).toBe(expected.includedPreamble);
  }
};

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
    openPullRequestCount: 0,
    labels: ["ready"],
    body: "Issue body",
    comments: [],
    ...overrides,
  },
  parent: null,
});

const createReadyAgyReadiness = (): AgyReadiness =>
  createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      models: [{ slug: "claude-sonnet-4", label: "Claude Sonnet 4" }],
      slugs: new Set(["claude-sonnet-4"]),
    },
  }).readiness;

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

    const missingFake = createFakeRunHost({ cwd: projectRoot });
    const missing = await executeIssue([], {}, missingFake.host);

    expect(missing.exitCode).toBe(1);
    expect(missingFake.stderrLines.join("\n")).toContain("Missing");

    const extraFake = createFakeRunHost({ cwd: projectRoot });
    const extra = await executeIssue(["42", "43"], {}, extraFake.host);

    expect(extra.exitCode).toBe(1);
    expect(extraFake.stderrLines.join("\n")).toContain("Unexpected");

    const pullFake = createFakeRunHost({ cwd: projectRoot });

    const pullUrl = await executeIssue(
      ["https://github.com/acme/hopper/pull/42"],
      {},
      pullFake.host
    );

    expect(pullUrl.exitCode).toBe(1);
    expect(pullFake.stderrLines.join("\n")).toContain("pull request");

    const crossRepoFake = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
      },
    });

    const crossRepo = await executeIssue(
      ["https://github.com/other/repo/issues/42"],
      {},
      crossRepoFake.host
    );

    expect(crossRepo.exitCode).toBe(1);
    expect(crossRepoFake.stderrLines.join("\n")).toContain("other/repo");
    expect(crossRepoFake.stderrLines.join("\n")).toContain("acme/hopper");
  });

  it("enforces exact pre-execution order and does not run agy preflight or create a Run when warning is declined", async () => {
    const projectRoot = createTempProject(PROMPT_PIPELINE_CONFIG);
    const trace: string[] = [];
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });

    const promptCalls: { message: string; defaultValue?: boolean }[] = [];

    const prompt: RunConfirmPrompt = {
      confirm: async (message, opts) => {
        trace.push("warning-prompt");
        promptCalls.push({ message, defaultValue: opts?.default });

        return await Promise.resolve(false);
      },
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: false,
        prompt,
      },
      store: { kind: "borrowed", store },
      github: {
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
              openPullRequestCount: 1,
            }),
          });
        },
      },
      agy: {
        readiness: createFakeAgyReadiness({
          discoverModels: () => {
            trace.push("agy-preflight");

            return {
              ok: true,
              models: [{ slug: "claude-sonnet-4", label: "Claude Sonnet 4" }],
              slugs: new Set(["claude-sonnet-4"]),
            };
          },
        }).readiness,
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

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

      const errOutput = fake.stderrLines.join("\n");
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
      expect(errOutput).toContain(
        "  - Issue already has 1 open pull request (skipIssuesWithOpenPr is enabled)."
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

    const baseOverrides: RunHostOverrides = {
      cwd: projectRoot,
      tty: {
        stdinIsTTY: false,
        stdoutIsTTY: false,
      },
      store: { kind: "borrowed", store },
      github: {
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
      },
      shell: {
        runCommandProcess: async (command) =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: `ran ${command}\n`,
            stderr: "",
          }),
      },
    };

    try {
      const blockedFake = createFakeRunHost(baseOverrides);
      const blocked = await executeIssue(["42"], {}, blockedFake.host);

      expect(blocked.exitCode).toBe(1);
      expect(blockedFake.stderrLines.join("\n")).toContain("--yes");
      expect(store.listRuns()).toEqual([]);

      const overriddenFake = createFakeRunHost(baseOverrides);

      const overridden = await executeIssue(
        ["42"],
        { yes: true },
        overriddenFake.host
      );

      expect(overridden.exitCode).toBe(0);
      expect(overriddenFake.stderrLines.join("\n")).toContain("--yes");
      expect(overriddenFake.stderrLines.join("\n")).toContain("Issue #42");
      expect(overriddenFake.stdoutLines.join("\n")).toContain(
        "Status: succeeded"
      );
      expect(overriddenFake.stdoutLines.join("\n")).toContain(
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

    const fake = createFakeRunHost({
      cwd: projectRoot,
      tty: {
        stdinIsTTY: true,
        stdoutIsTTY: false,
      },
      store: { kind: "borrowed", store },
      github: {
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
      },
      agy: {
        readiness: createAgyReadiness({
          which: () => {
            trace.push("agy-detect");

            return "/usr/local/bin/agy";
          },
          runProcess: async (args) => {
            if (args[1] === "login") {
              trace.push("agy-auth");

              return await Promise.resolve({
                exitCode: 0,
                stdout: "signed in",
                stderr: "",
              });
            }

            trace.push("agy-models");

            return await Promise.resolve({
              exitCode: 0,
              stdout: "claude-sonnet-4\tClaude Sonnet 4\n",
              stderr: "",
            });
          },
        }),
        transport: createFakeAgyTurnTransport({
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
      },
    });

    try {
      const result = await executeIssue(
        ["https://github.com/ACME/Hopper/issues/42/?tab=1#top"],
        { pipeline: "work" },
        fake.host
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

    const brokenStore: RunStore = {
      dbPath: "/tmp/broken-runs.db",
      createRun: () => {
        throw new RunStoreError("/tmp/broken-runs.db", "io-error", "disk full");
      },
      setSharedConversationId: () => {},
      setWorkspaceMetadata: () => {},
      setHumanWaitMs: () => {},
      upsertRunStep: () => {},
      completeRun: () => {},
      listRuns: () => [],
      listRunsForFlow: () => [],
      findLatestIncompleteFlowId: () => null,
      findLatestRunForIssue: () => null,
      getRun: () => null,
      getRunLineage: () => [],
      getRunHeaders: () => ({ found: [], missingIds: [] }),
      deleteRuns: () => ({ deleted: true, deletedCount: 0 }),
      close: () => {},
      [Symbol.dispose]: () => {},
    };

    const fake = createFakeRunHost({
      cwd: projectRoot,
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store: brokenStore },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(),
          }),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            signal: null,
            stdout: "ok\n",
            stderr: "",
          }),
      },
    });

    const result = await executeIssue(["42"], {}, fake.host);

    expect(result.exitCode).toBe(0);
    expect(fake.stderrLines.join("\n")).toContain(
      "Run Store persistence disabled"
    );
    expect(fake.stdoutLines.join("\n")).toContain("Status: succeeded");
    expect(fake.stdoutLines.join("\n")).toContain(
      "Run Store persistence was degraded"
    );
  });

  it("exits 130 on SIGINT and 143 on SIGTERM, persisting interrupted and printing interrupted footer", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });

    const runWithSignal = async (signalName: TerminationSignal) => {
      let emitSignal: ((signal: TerminationSignal) => void) | null = null;

      const fake = createFakeRunHost({
        cwd: projectRoot,
        tty: { stdoutIsTTY: false },
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(),
            }),
        },
        shell: {
          runCommandProcess: async (_command, opts) => {
            emitSignal?.(signalName);

            expect(opts.signal?.aborted).toBe(true);

            return await Promise.resolve({
              status: "interrupted",
              stdout: "partial out",
              stderr: "",
            });
          },
        },
      });

      ({ emitSignal } = fake);

      const result = await executeIssue(["42"], {}, fake.host);

      return { exitCode: result.exitCode, out: fake.stdoutLines.join("\n") };
    };

    try {
      const sigintRun = await runWithSignal("SIGINT");
      expect(sigintRun.exitCode).toBe(130);
      expect(sigintRun.out).toContain("Status: interrupted");
      expect(sigintRun.out).toContain("Inspect with: hopper runs show");
      expect(sigintRun.out).toContain("Resume with: hopper issue 42 --resume");

      const sigtermRun = await runWithSignal("SIGTERM");
      expect(sigtermRun.exitCode).toBe(143);
      expect(sigtermRun.out).toContain("Status: interrupted");
      expect(sigtermRun.out).toContain("Inspect with: hopper runs show");
      expect(sigtermRun.out).toContain("Resume with: hopper issue 42 --resume");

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
    using store = createRunStore({ dbPath: ":memory:" });
    let forceKillObserved = false;
    let emitSignal: ((signal: TerminationSignal) => void) | null = null;

    const fake = createFakeRunHost({
      cwd: projectRoot,
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true,
            context: makeIssueContext(),
          }),
      },
      shell: {
        runCommandProcess: async (_command, opts) => {
          emitSignal?.("SIGINT");
          emitSignal?.("SIGINT");
          forceKillObserved = opts.forceKillSignal?.aborted === true;

          return await Promise.resolve({
            status: "interrupted",
            stdout: "",
            stderr: "",
          });
        },
      },
    });

    ({ emitSignal } = fake);

    const result = await executeIssue(["42"], {}, fake.host);

    expect(forceKillObserved).toBe(true);
    expect(result.exitCode).toBe(130);
  });

  it("exits 1 when GitHub reports a pull request or when a pipeline step fails", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    const dbPath = path.join(projectRoot, "runs.db");
    const store = createRunStore({ dbPath });

    try {
      const prFake = createFakeRunHost({
        cwd: projectRoot,
        store: { kind: "borrowed", store },
        github: {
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
        },
      });

      const prResult = await executeIssue(["99"], {}, prFake.host);

      expect(prResult.exitCode).toBe(1);
      expect(prFake.stderrLines.join("\n")).toContain("pull request");
      expect(store.listRuns()).toEqual([]);

      const failedFake = createFakeRunHost({
        cwd: projectRoot,
        tty: { stdoutIsTTY: false },
        store: { kind: "borrowed", store },
        github: {
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "hopper" }),
          resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: true,
              context: makeIssueContext(),
            }),
        },
        shell: {
          runCommandProcess: async () =>
            await Promise.resolve({
              status: "exited",
              exitCode: 2,
              signal: null,
              stdout: "",
              stderr: "boom failure detail",
            }),
        },
      });

      const failedResult = await executeIssue(["42"], {}, failedFake.host);

      expect(failedResult.exitCode).toBe(1);
      expect(failedFake.stdoutLines.join("\n")).toContain("Status: failed");
      expect(failedFake.stdoutLines.join("\n")).toContain("Step: check");
      expect(failedFake.stdoutLines.join("\n")).toContain(
        "boom failure detail"
      );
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
        let emitSignal: ((signal: TerminationSignal) => void) | null = null;

        const fake = createFakeRunHost({
          cwd: projectRoot,
          store: { kind: "borrowed", store },
          github: {
            detectOriginRepo: async () =>
              await Promise.resolve({ owner: "acme", repo: "hopper" }),
            resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
            fetchIssueContext: async (opts) => {
              expect(opts.signal).toBeDefined();
              emitSignal?.(sig);
              expect(opts.signal?.aborted).toBe(true);

              return await Promise.resolve({
                ok: false,
                reason: "interrupted",
                message: "GitHub GraphQL request was interrupted.",
                httpStatus: null,
              });
            },
          },
        });

        ({ emitSignal } = fake);

        // oxlint-disable-next-line no-await-in-loop -- Sequential signal verification for SIGINT and SIGTERM.
        const result = await executeIssue(["42"], {}, fake.host);

        expect(result.exitCode).toBe(expectedExit);
        expect(fake.stderrLines).toEqual([]);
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
        let emitSignal: ((signal: TerminationSignal) => void) | null = null;

        const fake = createFakeRunHost({
          cwd: projectRoot,
          store: { kind: "borrowed", store },
          github: {
            detectOriginRepo: async () =>
              await Promise.resolve({ owner: "acme", repo: "hopper" }),
            resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
            fetchIssueContext: async () =>
              await Promise.resolve({
                ok: true,
                context: makeIssueContext(),
              }),
          },
          agy: {
            readiness: createFakeAgyReadiness({
              discoverModels: (opts) => {
                expect(opts.signal).toBeDefined();
                emitSignal?.(sig);
                expect(opts.signal?.aborted).toBe(true);

                return { ok: false, interrupted: true };
              },
            }).readiness,
          },
        });

        ({ emitSignal } = fake);

        // oxlint-disable-next-line no-await-in-loop -- Sequential signal verification for SIGINT and SIGTERM.
        const result = await executeIssue(["42"], {}, fake.host);

        expect(result.exitCode).toBe(expectedExit);
        expect(fake.stderrLines).toEqual([]);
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

    const fake = createFakeRunHost({
      cwd: projectDir,
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createFakeAgyTurnTransport({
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
      },
      shell: {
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
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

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

    const fake = createFakeRunHost({
      cwd: projectDir,
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createFakeAgyTurnTransport({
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
      },
      shell: {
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
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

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

    const fake = createFakeRunHost({
      cwd: projectDir,
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createFakeAgyTurnTransport({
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
      },
      shell: {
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
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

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

  it("fails fast before remote calls when --in-place and --keep-worktree are combined or --keep-worktree is used with in-place workspace", async () => {
    const projectRoot = createTempProject(COMMAND_ONLY_CONFIG);
    let remoteCalled = false;

    const combinedFake = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => {
          remoteCalled = true;

          return await Promise.resolve({ kind: "gh-cli" as const });
        },
        fetchIssueContext: async () => {
          remoteCalled = true;

          return await Promise.resolve({
            ok: true as const,
            context: makeIssueContext(),
          });
        },
      },
    });

    const combinedResult = await executeIssue(
      ["42"],
      { inPlace: true, keepWorktree: true },
      combinedFake.host
    );

    expect(combinedResult.exitCode).toBe(1);
    expect(remoteCalled).toBe(false);
    expect(combinedFake.stderrLines.join("\n")).toContain(
      "Cannot combine --in-place and --keep-worktree"
    );

    const keepOnlyFake = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => {
          remoteCalled = true;

          return await Promise.resolve({ kind: "gh-cli" as const });
        },
        fetchIssueContext: async () => {
          remoteCalled = true;

          return await Promise.resolve({
            ok: true as const,
            context: makeIssueContext(),
          });
        },
      },
    });

    const keepOnlyResult = await executeIssue(
      ["42"],
      { keepWorktree: true },
      keepOnlyFake.host
    );

    expect(keepOnlyResult.exitCode).toBe(1);
    expect(remoteCalled).toBe(false);
    expect(keepOnlyFake.stderrLines.join("\n")).toContain("--keep-worktree");
    expect(keepOnlyFake.stderrLines.join("\n")).toContain("in-place");
  });

  it("exports HOPPER_WORKSPACE_MODE=in-place and strips inherited HOPPER_BASE_BRANCH for command Steps and agy turns in the main checkout", async () => {
    const mixedConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "mixed",
      pipelines: {
        mixed: {
          conversation: "isolated",
          steps: [
            {
              name: "plan",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Plan #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "claude-sonnet-4",
                timeoutSeconds: 60,
              },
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

    const projectRoot = createTempProject(mixedConfig);
    const store = createRunStore({ dbPath: path.join(projectRoot, "runs.db") });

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
          conversationId: "conv-ws-1",
          response: "Planned.",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 5,
        }),
      summarizeTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-ws-1",
          summary: "Summary.",
          stderr: "",
          durationSeconds: 1,
          numTurns: 1,
        }),
    });

    const fake = createFakeRunHost({
      cwd: projectRoot,
      env: {
        HOPPER_BASE_BRANCH: "outer-worktree-base",
      },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () =>
          await Promise.resolve({ kind: "gh-cli" as const }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true as const,
            context: makeIssueContext(),
          }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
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
      const configuredResult = await executeIssue(["42"], {}, fake.host);

      expect(configuredResult.exitCode).toBe(0);
      expect(commandCalls).toEqual([
        {
          cwd: projectRoot,
          workspaceMode: "in-place",
          baseBranch: undefined,
          hasBaseBranchKey: false,
        },
      ]);

      expect(agyTransport.promptCalls).toHaveLength(1);
      expect(agyTransport.promptCalls[0]?.cwd).toBe(projectRoot);
      expect(agyTransport.promptCalls[0]?.env?.HOPPER_WORKSPACE_MODE).toBe(
        "in-place"
      );
      expect(agyTransport.promptCalls[0]?.env?.HOPPER_BASE_BRANCH).toBe(
        undefined
      );
      expect(
        "HOPPER_BASE_BRANCH" in (agyTransport.promptCalls[0]?.env ?? {})
      ).toBe(false);

      expect(agyTransport.summarizeCalls).toHaveLength(1);
      expect(agyTransport.summarizeCalls[0]?.cwd).toBe(projectRoot);
      expect(agyTransport.summarizeCalls[0]?.env?.HOPPER_WORKSPACE_MODE).toBe(
        "in-place"
      );
      expect(agyTransport.summarizeCalls[0]?.env?.HOPPER_BASE_BRANCH).toBe(
        undefined
      );
      expect(
        "HOPPER_BASE_BRANCH" in (agyTransport.summarizeCalls[0]?.env ?? {})
      ).toBe(false);

      const overrideResult = await executeIssue(
        ["42"],
        { inPlace: true },
        fake.host
      );

      expect(overrideResult.exitCode).toBe(0);
      expect(commandCalls).toHaveLength(2);
      expect(commandCalls[1]).toEqual({
        cwd: projectRoot,
        workspaceMode: "in-place",
        baseBranch: undefined,
        hasBaseBranchKey: false,
      });
      expect(agyTransport.promptCalls[1]?.env?.HOPPER_BASE_BRANCH).toBe(
        undefined
      );
      expect(agyTransport.summarizeCalls[1]?.env?.HOPPER_BASE_BRANCH).toBe(
        undefined
      );
    } finally {
      store.close();
    }
  });

  it("executes mixed shared and conversation: 'isolated' steps end-to-end and persists per-step conversation mode in SQLite Run Store", async () => {
    const mixedSharedConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "ship-shared",
      pipelines: {
        "ship-shared": {
          conversation: "shared",
          steps: [
            {
              name: "implement",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 120,
              prompt: { source: "inline", text: "Implement #{{issue.number}}" },
            },
            {
              name: "checks",
              type: "command",
              command: "echo ok",
              timeoutSeconds: 30,
              addToContext: { mode: "basic" },
              onSuccess: { action: "continue" },
              onFail: { action: "stop", outcome: "fail" },
            },
            {
              name: "verify",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 120,
              prompt: { source: "inline", text: "Verify #{{issue.number}}" },
              addToContext: { mode: "response" },
            },
            {
              name: "ship",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "dangerously-skip",
              timeoutSeconds: 120,
              prompt: { source: "inline", text: "Ship #{{issue.number}}" },
            },
          ],
        },
      },
    };

    const projectRoot = createTempProject(mixedSharedConfig);
    const store = createRunStore({ dbPath: path.join(projectRoot, "runs.db") });

    let turnIndex = 0;

    const agyTransport = createFakeAgyTurnTransport({
      promptTurn: async (options) => {
        turnIndex += 1;

        if (turnIndex === 1) {
          await options.onSessionEstablished?.("conv-shared-e2e");

          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-e2e",
            response: "Implemented issue #42.",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        if (turnIndex === 2) {
          return await Promise.resolve({
            ok: true,
            conversationId: "conv-shared-e2e",
            response: "## Acceptance Criteria Verdicts\n- AC1: PASS",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        }

        await options.onSessionEstablished?.("conv-isolated-ship");

        return await Promise.resolve({
          ok: true,
          conversationId: "conv-isolated-ship",
          response: "Opened PR #420.",
          stderr: "",
          humanWaitMs: 0,
          activeExecutionMs: 10,
        });
      },
    });

    const fake = createFakeRunHost({
      cwd: projectRoot,
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () =>
          await Promise.resolve({ kind: "gh-cli" as const }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true as const,
            context: makeIssueContext(),
          }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: agyTransport.transport,
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 0,
            stdout: "ok",
            stderr: "",
          }),
      },
    });

    try {
      const result = await executeIssue(["42"], {}, fake.host);

      expect(result.exitCode).toBe(0);
      expect(agyTransport.promptCalls).toHaveLength(3);

      // ship starts fresh with Issue Preamble and full accumulated Run Context
      expect(agyTransport.promptCalls[2]?.conversationId).toBeUndefined();
      const shipPrompt = agyTransport.promptCalls[2]?.promptText ?? "";
      expect(shipPrompt).toContain("<hopper-issue");
      expect(shipPrompt).toContain('<step-context name="checks"');
      expect(shipPrompt).toContain('<step-context name="verify"');
      expect(shipPrompt).toContain(
        "## Acceptance Criteria Verdicts\n- AC1: PASS"
      );

      // Verify SQLite Run Store persistence
      const runs = store.listRuns({ repo: "acme/hopper" });
      expect(runs).toHaveLength(1);
      const saved = store.getRun(runs[0]?.id ?? "");
      expect(saved?.status).toBe("succeeded");
      expect(saved?.conversation).toBe("shared");
      expect(saved?.sharedConversationId).toBe("conv-shared-e2e");
      expect(saved?.steps).toHaveLength(4);

      const [implStep, , verifyStep, shipStep] = saved?.steps ?? [];

      expectPromptStepConversation(implStep, {
        conversation: "shared",
        conversationId: "conv-shared-e2e",
      });
      expectPromptStepConversation(verifyStep, {
        conversation: "shared",
        conversationId: "conv-shared-e2e",
      });
      expectPromptStepConversation(shipStep, {
        conversation: "isolated",
        conversationId: "conv-isolated-ship",
        includedPreamble: true,
      });
    } finally {
      store.close();
    }
  });

  it("fails Phase 5 Preflight when an isolated-override prompt step in a shared pipeline declares an unknown summarize model", async () => {
    const invalidSummarizeConfig: HopperConfig = {
      ...COMMAND_ONLY_CONFIG,
      defaultPipeline: "shared-audit",
      pipelines: {
        "shared-audit": {
          conversation: "shared",
          steps: [
            {
              name: "audit",
              type: "prompt",
              conversation: "isolated",
              model: "claude-sonnet-4",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Audit #{{issue.number}}" },
              addToContext: {
                mode: "summarize",
                model: "unknown-summarizer-model",
                timeoutSeconds: 60,
              },
            },
          ],
        },
      },
    };

    const projectRoot = createTempProject(invalidSummarizeConfig);
    const agyTransport = createFakeAgyTurnTransport();

    const fake = createFakeRunHost({
      cwd: projectRoot,
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () =>
          await Promise.resolve({ kind: "gh-cli" as const }),
        fetchIssueContext: async () =>
          await Promise.resolve({
            ok: true as const,
            context: makeIssueContext(),
          }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: agyTransport.transport,
      },
    });

    const result = await executeIssue(["42"], {}, fake.host);

    expect(result.exitCode).toBe(1);
    expect(agyTransport.promptCalls).toHaveLength(0);
    const stderrOutput = fake.stderrLines.join("\n");
    expect(stderrOutput).toContain(
      'pipelines["shared-audit"].steps[0].addToContext.model'
    );
    expect(stderrOutput).toContain("unknown-summarizer-model");
  });
});
