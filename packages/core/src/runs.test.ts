import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { executeIssue } from "./issue.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import {
  executeRunsDelete,
  executeRunsList,
  executeRunsShow,
  parseRunsDeleteTarget,
} from "./runs.ts";
import type { RunsInteractiveSession, RunsStructuredOutput } from "./runs.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";
import { createFakeRunHost } from "./testing/fake-run-host.ts";

const hasAnsiEscape = (text: string): boolean => text.includes("\u001B[");

const noop = (): void => {
  // intentionally ignored in test
};

const makeSampleIssueContext = (num: number): GitHubIssueContext => ({
  issue: {
    number: num,
    url: `https://github.com/acme/widgets/issues/${num}`,
    title: `Issue #${num}`,
    state: "OPEN",
    issueType: "Feature",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready"],
    body: `Body #${num}`,
    comments: [],
  },
  parent: null,
});

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-runs-test-"));
  tempDirs.push(dir);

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

const seedSampleRuns = (dbPath: string) => {
  const store = createRunStore({ dbPath });

  try {
    const runAcme1 = store.createRun({
      repo: "Acme/Hopper",
      projectRoot: "/workspace/hopper",
      pipelineName: "implement",
      conversation: "isolated",
      trigger: "issue",
      startedAt: "2026-12-23T10:00:00.000Z",
      issue: {
        number: 42,
        title: "Implement runs CLI",
        url: "https://github.com/Acme/Hopper/issues/42",
        labels: ["cli"],
        issueType: "Feature",
        parentNumber: 10,
      },
    });

    store.completeRun(runAcme1.id, {
      status: "succeeded",
      finishedAt: "2026-12-23T10:01:00.000Z",
      durationMs: 60_000,
    });

    const runAcme2 = store.createRun({
      repo: "Acme/Hopper",
      projectRoot: "/workspace/hopper",
      pipelineName: "review",
      conversation: "shared",
      trigger: "issue",
      startedAt: "2026-12-23T11:00:00.000Z",
      issue: {
        number: 43,
        title: "Currently running pipeline",
        url: "https://github.com/Acme/Hopper/issues/43",
        labels: [],
        issueType: null,
        parentNumber: null,
      },
    });

    const runOther = store.createRun({
      repo: "Other/Service",
      projectRoot: "/workspace/service",
      pipelineName: "implement",
      conversation: "isolated",
      trigger: "issue",
      startedAt: "2026-12-23T12:00:00.000Z",
      issue: {
        number: 7,
        title: "Fix service bug",
        url: "https://github.com/Other/Service/issues/7",
        labels: ["bug"],
        issueType: "Bug",
        parentNumber: null,
      },
    });

    store.completeRun(runOther.id, {
      status: "failed",
      finishedAt: "2026-12-23T12:00:30.000Z",
      durationMs: 30_000,
      failure: {
        kind: "retry-exhausted",
        stepName: "test",
        message: "Tests failed",
      },
    });

    return { runAcme1, runAcme2, runOther };
  } finally {
    store.close();
  }
};

describe("executeRunsList", () => {
  test("never creates runs.db when absent and emits empty-store message", async () => {
    const stateDir = makeTempDir();
    const dbPath = path.join(stateDir, "hopper", "runs.db");
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const result = await executeRunsList(
      {},
      {
        env: { XDG_STATE_HOME: stateDir },
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "Acme", repo: "Hopper" }),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(stdoutLines).toEqual(["No runs recorded yet."]);
    expect(stderrLines).toEqual([]);

    const filteredOut: string[] = [];

    const filteredRes = await executeRunsList(
      { status: "failed" },
      {
        env: { XDG_STATE_HOME: stateDir },
        stdout: (line) => {
          filteredOut.push(line);
        },
        stderr: noop,
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "Acme", repo: "Hopper" }),
      }
    );

    expect(filteredRes.exitCode).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(filteredOut).toEqual(["No runs match the active filters."]);

    const emptyJsonPayloads: RunsStructuredOutput[] = [];

    const emptyJsonRes = await executeRunsList(
      { all: true },
      {
        env: { XDG_STATE_HOME: stateDir },
        formatExplicit: true,
        output: (data) => {
          emptyJsonPayloads.push(data);
        },
        stdout: noop,
        stderr: noop,
      }
    );

    expect(emptyJsonRes.exitCode).toBe(0);
    expect(existsSync(dbPath)).toBe(false);
    expect(emptyJsonPayloads).toEqual([[]]);
  });

  test("emits empty-current-repo message with --all hint when other repos have runs", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    seedSampleRuns(dbPath);

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const result = await executeRunsList(
      {},
      {
        dbPath,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "Empty", repo: "Repo" }),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(stdoutLines[0]).toBe("No runs recorded for Empty/Repo.");
    expect(stdoutLines.join("\n")).toContain("--all");
    expect(stderrLines).toEqual([]);
  });

  test("emits filtered-empty message when filters match nothing", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    seedSampleRuns(dbPath);

    const stdoutLines: string[] = [];

    const result = await executeRunsList(
      { status: "interrupted" },
      {
        dbPath,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: noop,
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "Acme", repo: "Hopper" }),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(stdoutLines).toEqual(["No runs match the active filters."]);
  });

  test("defaults to current origin repo (case-insensitive) and falls back to all repos outside a git repo", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1, runAcme2, runOther } = seedSampleRuns(dbPath);

    const scopedOut: string[] = [];
    const scopedErr: string[] = [];

    const scopedResult = await executeRunsList(
      {},
      {
        dbPath,
        stdout: (line) => {
          scopedOut.push(line);
        },
        stderr: (line) => {
          scopedErr.push(line);
        },
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
      }
    );

    expect(scopedResult.exitCode).toBe(0);
    expect(scopedErr).toEqual([]);
    const scopedText = scopedOut.join("\n");
    expect(scopedText).toContain(runAcme1.id);
    expect(scopedText).toContain(runAcme2.id);
    expect(scopedText).not.toContain(runOther.id);

    const fallbackOut: string[] = [];
    const fallbackErr: string[] = [];

    const fallbackResult = await executeRunsList(
      {},
      {
        dbPath,
        stdout: (line) => {
          fallbackOut.push(line);
        },
        stderr: (line) => {
          fallbackErr.push(line);
        },
        detectOriginRepo: async () => await Promise.resolve(null),
      }
    );

    expect(fallbackResult.exitCode).toBe(0);
    expect(fallbackErr.join("\n")).toContain("all repositories");
    const fallbackText = fallbackOut.join("\n");
    expect(fallbackText).toContain(runAcme1.id);
    expect(fallbackText).toContain(runAcme2.id);
    expect(fallbackText).toContain(runOther.id);
  });

  test("rejects --all combined with --repo", async () => {
    const stderrLines: string[] = [];

    const result = await executeRunsList(
      { all: true, repo: "acme/hopper" },
      {
        stdout: noop,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("--all");
    expect(stderrLines.join("\n")).toContain("--repo");
  });

  test("filters runs by --flow and --trigger and rejects --flow combined with --trigger issue", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const store = createRunStore({ dbPath });

    let issueRunId: string;
    let flowARun1Id: string;
    let flowARun2Id: string;
    let flowBRunId: string;

    try {
      const issueRun = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "issue",
        startedAt: "2026-12-23T10:00:00.000Z",
        issue: {
          number: 1,
          title: "Issue run",
          url: "https://github.com/Acme/Hopper/issues/1",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      issueRunId = issueRun.id;

      const flowARun1 = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-20261224-100000-aaaaaa",
        startedAt: "2026-12-23T11:00:00.000Z",
        issue: {
          number: 2,
          title: "Flow A run 1",
          url: "https://github.com/Acme/Hopper/issues/2",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      flowARun1Id = flowARun1.id;

      const flowARun2 = store.createRun({
        repo: "Other/Service",
        projectRoot: "/workspace/service",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-20261224-100000-aaaaaa",
        startedAt: "2026-12-23T12:00:00.000Z",
        issue: {
          number: 3,
          title: "Flow A run 2",
          url: "https://github.com/Other/Service/issues/3",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      flowARun2Id = flowARun2.id;

      const flowBRun = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-20261224-130000-bbbbbb",
        startedAt: "2026-12-23T13:00:00.000Z",
        issue: {
          number: 4,
          title: "Flow B run",
          url: "https://github.com/Acme/Hopper/issues/4",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      flowBRunId = flowBRun.id;
    } finally {
      store.close();
    }

    // Uniform default repo scoping applies to --flow (only Acme/Hopper run returned).
    const scopedOut: string[] = [];

    const scopedRes = await executeRunsList(
      { flow: "flow-20261224-100000-aaaaaa" },
      {
        dbPath,
        stdout: (line) => {
          scopedOut.push(line);
        },
        stderr: noop,
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "Acme", repo: "Hopper" }),
      }
    );

    expect(scopedRes.exitCode).toBe(0);
    expect(scopedOut.join("\n")).toContain(flowARun1Id);
    expect(scopedOut.join("\n")).not.toContain(flowARun2Id);
    expect(scopedOut.join("\n")).not.toContain(issueRunId);
    expect(scopedOut.join("\n")).not.toContain(flowBRunId);

    // --all + --flow returns across all repos.
    const allFlowOut: string[] = [];

    const allFlowRes = await executeRunsList(
      { all: true, flow: "flow-20261224-100000-aaaaaa", trigger: "flow" },
      {
        dbPath,
        stdout: (line) => {
          allFlowOut.push(line);
        },
        stderr: noop,
      }
    );

    expect(allFlowRes.exitCode).toBe(0);
    expect(allFlowOut.join("\n")).toContain(flowARun1Id);
    expect(allFlowOut.join("\n")).toContain(flowARun2Id);

    // --trigger issue excludes flow runs.
    const issueOnlyOut: string[] = [];

    const issueOnlyRes = await executeRunsList(
      { all: true, trigger: "issue" },
      {
        dbPath,
        stdout: (line) => {
          issueOnlyOut.push(line);
        },
        stderr: noop,
      }
    );

    expect(issueOnlyRes.exitCode).toBe(0);
    expect(issueOnlyOut.join("\n")).toContain(issueRunId);
    expect(issueOnlyOut.join("\n")).not.toContain(flowARun1Id);

    // --flow + --trigger issue fails with exit 1.
    const badErr: string[] = [];

    const badRes = await executeRunsList(
      { flow: "flow-20261224-100000-aaaaaa", trigger: "issue" },
      {
        dbPath,
        stdout: noop,
        stderr: (line) => {
          badErr.push(line);
        },
      }
    );

    expect(badRes.exitCode).toBe(1);
    expect(badErr.join("\n")).toContain("--flow");
    expect(badErr.join("\n")).toContain("--trigger issue");
  });

  test("emits RunHeader[] via output() when formatExplicit is true", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    seedSampleRuns(dbPath);

    let emitted: RunsStructuredOutput | null = null;

    const result = await executeRunsList(
      { all: true, limit: 2 },
      {
        dbPath,
        formatExplicit: true,
        output: (data) => {
          emitted = data;
        },
        stdout: noop,
        stderr: noop,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(Array.isArray(emitted)).toBe(true);

    if (Array.isArray(emitted)) {
      expect(emitted).toHaveLength(2);
    }
  });

  test("exits 1 naming runs.db on corrupt or newer-version database", async () => {
    const dir = makeTempDir();
    const corruptPath = path.join(dir, "corrupt-runs.db");
    writeFileSync(corruptPath, "not a sqlite database at all");

    const corruptErr: string[] = [];

    const corruptRes = await executeRunsList(
      { all: true },
      {
        dbPath: corruptPath,
        stdout: noop,
        stderr: (line) => {
          corruptErr.push(line);
        },
      }
    );

    expect(corruptRes.exitCode).toBe(1);
    expect(corruptErr.join("\n")).toContain(corruptPath);

    const newerPath = path.join(dir, "newer-runs.db");
    const db = new Database(newerPath, { create: true });
    db.run("PRAGMA user_version = 99");
    db.close();

    const newerErr: string[] = [];

    const newerRes = await executeRunsList(
      { all: true },
      {
        dbPath: newerPath,
        stdout: noop,
        stderr: (line) => {
          newerErr.push(line);
        },
      }
    );

    expect(newerRes.exitCode).toBe(1);
    expect(newerErr.join("\n")).toContain(newerPath);
  });

  test("invokes renderInteractive on non-empty results, suppresses all-fallback stderr, and propagates RunStoreError cleanly", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1, runAcme2, runOther } = seedSampleRuns(dbPath);

    let capturedSession: RunsInteractiveSession | null = null;
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const interactiveRes = await executeRunsList(
      {},
      {
        dbPath,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
        detectOriginRepo: async () => await Promise.resolve(null),
        renderInteractive: async (session) => {
          capturedSession = session;
          // Store must be open and readable during callback
          expect(session.store.getRun(runAcme1.id)?.id).toBe(runAcme1.id);
          await Promise.resolve();
        },
      }
    );

    expect(interactiveRes.exitCode).toBe(0);
    expect(stdoutLines).toEqual([]);
    expect(stderrLines).toEqual([]);
    expect(capturedSession).not.toBeNull();

    if (capturedSession !== null) {
      const session: RunsInteractiveSession = capturedSession;
      expect(session.scope.mode).toBe("all-fallback");
      expect(session.initialRuns.map((run) => run.id)).toEqual([
        runOther.id,
        runAcme2.id,
        runAcme1.id,
      ]);
    }

    // Empty result with renderInteractive skips callback, emits all-fallback notice, and never creates absent DB
    const emptyStateDir = makeTempDir();
    const absentDbPath = path.join(emptyStateDir, "hopper", "runs.db");
    let emptyCallbackCalled = false;
    const emptyStdout: string[] = [];
    const emptyStderr: string[] = [];

    const emptyInteractiveRes = await executeRunsList(
      {},
      {
        env: { XDG_STATE_HOME: emptyStateDir },
        stdout: (line) => {
          emptyStdout.push(line);
        },
        stderr: (line) => {
          emptyStderr.push(line);
        },
        detectOriginRepo: async () => await Promise.resolve(null),
        renderInteractive: () => {
          emptyCallbackCalled = true;
        },
      }
    );

    expect(emptyInteractiveRes.exitCode).toBe(0);
    expect(emptyCallbackCalled).toBe(false);
    expect(existsSync(absentDbPath)).toBe(false);
    expect(emptyStdout).toEqual(["No runs recorded yet."]);
    expect(emptyStderr.join("\n")).toContain("all repositories");

    // RunStoreError thrown inside renderInteractive is reported to stderr with exitCode 1
    const errorStderr: string[] = [];

    const errorRes = await executeRunsList(
      { all: true },
      {
        dbPath,
        stdout: noop,
        stderr: (line) => {
          errorStderr.push(line);
        },
        renderInteractive: () => {
          throw new RunStoreError(
            dbPath,
            "corrupt-database",
            "Simulated store failure"
          );
        },
      }
    );

    expect(errorRes.exitCode).toBe(1);
    expect(errorStderr).toEqual(["Simulated store failure"]);

    // formatExplicit bypasses renderInteractive and still emits all-fallback notice to stderr
    let formatInteractiveCalled = false;
    const formatStderr: string[] = [];
    const formatPayloads: RunsStructuredOutput[] = [];

    const formatRes = await executeRunsList(
      {},
      {
        dbPath,
        formatExplicit: true,
        output: (data) => {
          formatPayloads.push(data);
        },
        stdout: noop,
        stderr: (line) => {
          formatStderr.push(line);
        },
        detectOriginRepo: async () => await Promise.resolve(null),
        renderInteractive: () => {
          formatInteractiveCalled = true;
        },
      }
    );

    expect(formatRes.exitCode).toBe(0);
    expect(formatInteractiveCalled).toBe(false);
    expect(formatStderr.join("\n")).toContain("all repositories");
    expect(Array.isArray(formatPayloads[0])).toBe(true);
  });
});

describe("executeRunsShow", () => {
  test("never creates runs.db when absent and exits 1 for missing run", () => {
    const stateDir = makeTempDir();
    const dbPath = path.join(stateDir, "hopper", "runs.db");
    const stderrLines: string[] = [];

    const result = executeRunsShow(["20261223-100000-ffffff"], {
      env: { XDG_STATE_HOME: stateDir },
      stdout: noop,
      stderr: (line) => {
        stderrLines.push(line);
      },
    });

    expect(result.exitCode).toBe(1);
    expect(existsSync(dbPath)).toBe(false);
    expect(stderrLines.join("\n")).toContain("20261223-100000-ffffff");
  });

  test("resolves run globally, respects NO_COLOR, and supports --format json", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runOther } = seedSampleRuns(dbPath);

    const ttyOut: string[] = [];

    const ttyRes = executeRunsShow([runOther.id], {
      dbPath,
      stdoutIsTTY: true,
      env: {},
      stdout: (line) => {
        ttyOut.push(line);
      },
      stderr: noop,
    });

    expect(ttyRes.exitCode).toBe(0);
    expect(hasAnsiEscape(ttyOut.join("\n"))).toBe(true);

    const noColorOut: string[] = [];

    const noColorRes = executeRunsShow([runOther.id], {
      dbPath,
      stdoutIsTTY: true,
      env: { NO_COLOR: "1" },
      stdout: (line) => {
        noColorOut.push(line);
      },
      stderr: noop,
    });

    expect(noColorRes.exitCode).toBe(0);
    expect(hasAnsiEscape(noColorOut.join("\n"))).toBe(false);

    const emittedPayloads: RunsStructuredOutput[] = [];

    const jsonRes = executeRunsShow([runOther.id], {
      dbPath,
      formatExplicit: true,
      output: (data) => {
        emittedPayloads.push(data);
      },
      stdout: noop,
      stderr: noop,
    });

    expect(jsonRes.exitCode).toBe(0);
    const [jsonPayload] = emittedPayloads;
    expect(
      jsonPayload !== undefined &&
        !Array.isArray(jsonPayload) &&
        "steps" in jsonPayload
    ).toBe(true);

    if (
      jsonPayload !== undefined &&
      !Array.isArray(jsonPayload) &&
      "steps" in jsonPayload
    ) {
      expect(jsonPayload.id).toBe(runOther.id);
      expect(jsonPayload.repo).toBe("Other/Service");
      expect(jsonPayload.steps).toEqual([]);
    }
  });

  test("displays resume lineage and worktree path in plain-text output and exposes lineage/workspace fields in structured --format output", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const store = createRunStore({ dbPath });

    let originalRunId: string;
    let resumedRunId: string;

    try {
      const original = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "shared",
        trigger: "issue",
        startedAt: "2026-12-23T10:00:00.000Z",
        workspace: {
          mode: "worktree",
          attached: {
            worktreePath: "/state/hopper/worktrees/acme-hopper/issue-42-orig",
            baseBranch: "main",
          },
        },
        issue: {
          number: 42,
          title: "Resume lineage visibility",
          url: "https://github.com/Acme/Hopper/issues/42",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      originalRunId = original.id;

      const resumed = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "shared",
        trigger: "issue",
        startedAt: "2026-12-23T10:15:00.000Z",
        resumedFrom: {
          runId: original.id,
          stepName: "ship",
        },
        workspace: {
          mode: "worktree",
          attached: {
            worktreePath: "/state/hopper/worktrees/acme-hopper/issue-42-orig",
            baseBranch: "main",
          },
        },
        issue: {
          number: 42,
          title: "Resume lineage visibility",
          url: "https://github.com/Acme/Hopper/issues/42",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      resumedRunId = resumed.id;
    } finally {
      store.close();
    }

    const plainOut: string[] = [];

    const plainRes = executeRunsShow([resumedRunId], {
      dbPath,
      stdoutIsTTY: false,
      env: {},
      stdout: (line) => {
        plainOut.push(line);
      },
      stderr: noop,
    });

    expect(plainRes.exitCode).toBe(0);
    const doc = plainOut.join("\n");
    expect(doc).toContain(`Resumed from: ${originalRunId} (step: ship)`);
    expect(doc).toContain(
      "Worktree: /state/hopper/worktrees/acme-hopper/issue-42-orig"
    );

    const origOut: string[] = [];

    const origRes = executeRunsShow([originalRunId], {
      dbPath,
      stdoutIsTTY: false,
      env: {},
      stdout: (line) => {
        origOut.push(line);
      },
      stderr: noop,
    });

    expect(origRes.exitCode).toBe(0);
    expect(origOut.join("\n")).not.toContain("Resumed from:");
    expect(origOut.join("\n")).toContain(
      "Worktree: /state/hopper/worktrees/acme-hopper/issue-42-orig"
    );

    const showPayloads: RunsStructuredOutput[] = [];

    const showJsonRes = executeRunsShow([resumedRunId], {
      dbPath,
      formatExplicit: true,
      output: (data) => {
        showPayloads.push(data);
      },
      stdout: noop,
      stderr: noop,
    });

    expect(showJsonRes.exitCode).toBe(0);
    const [showPayload] = showPayloads;
    expect(
      showPayload !== undefined &&
        !Array.isArray(showPayload) &&
        "steps" in showPayload
    ).toBe(true);

    if (
      showPayload !== undefined &&
      !Array.isArray(showPayload) &&
      "steps" in showPayload
    ) {
      expect(showPayload.resumedFromRunId).toBe(originalRunId);
      expect(showPayload.resumedFromStep).toBe("ship");
      expect(showPayload.workspaceMode).toBe("worktree");
      expect(showPayload.worktreePath).toBe(
        "/state/hopper/worktrees/acme-hopper/issue-42-orig"
      );
      expect(showPayload.baseBranch).toBe("main");
    }

    const listPayloads: RunsStructuredOutput[] = [];

    const listJsonRes = await executeRunsList(
      { all: true },
      {
        dbPath,
        formatExplicit: true,
        output: (data) => {
          listPayloads.push(data);
        },
        stdout: noop,
        stderr: noop,
      }
    );

    expect(listJsonRes.exitCode).toBe(0);
    const [listPayload] = listPayloads;
    expect(Array.isArray(listPayload)).toBe(true);

    if (Array.isArray(listPayload)) {
      const resumedItem = listPayload.find((item) => item.id === resumedRunId);
      expect(resumedItem?.resumedFromRunId).toBe(originalRunId);
      expect(resumedItem?.resumedFromStep).toBe("ship");
      expect(resumedItem?.workspaceMode).toBe("worktree");
      expect(resumedItem?.worktreePath).toBe(
        "/state/hopper/worktrees/acme-hopper/issue-42-orig"
      );
      expect(resumedItem?.baseBranch).toBe("main");
    }
  });

  test("displays (isolated) indicator only on isolated-override steps in shared Runs and omits it on non-overridden, isolated-pipeline, and legacy steps", async () => {
    const projectRoot = makeTempDir();
    const dbDir = makeTempDir();
    const dbPath = path.join(dbDir, "runs.db");
    const store = createRunStore({ dbPath });
    let mixedRunId: string;
    let uniformIsoRunId: string;
    let noConvRunId: string;
    let legacyRunId: string;

    try {
      const config: HopperConfig = {
        version: HOPPER_CONFIG_VERSION,
        defaultPipeline: "mixed",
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
          mixed: {
            conversation: "shared",
            steps: [
              {
                name: "verify",
                type: "prompt",
                model: "claude-sonnet-4",
                permissions: "plan",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Verify" },
                addToContext: { mode: "response" },
              },
              {
                name: "ship",
                type: "prompt",
                conversation: "isolated",
                model: "claude-sonnet-4",
                permissions: "auto",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Ship" },
              },
            ],
          },
          uniformIso: {
            conversation: "isolated",
            steps: [
              {
                name: "solo",
                type: "prompt",
                model: "claude-sonnet-4",
                permissions: "auto",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Solo" },
                addToContext: { mode: "none" },
              },
            ],
          },
        },
      };

      writeFileSync(
        path.join(projectRoot, "hopper.json"),
        JSON.stringify(config, null, 2),
        "utf-8"
      );

      const auth: ResolvedGitHubAuth = {
        kind: "token",
        token: "ghp_test",
        source: "gh-token-env",
      };

      const { readiness } = createFakeAgyReadiness({
        discoverModels: {
          ok: true,
          models: [{ slug: "claude-sonnet-4", label: "claude-sonnet-4" }],
          slugs: new Set(["claude-sonnet-4"]),
        },
      });

      // 1. Execute mixed shared/isolated Run end-to-end
      let mixedCall = 0;

      const mixedTransport = createFakeAgyTurnTransport({
        promptTurn: async () => {
          mixedCall += 1;

          return await Promise.resolve({
            ok: true,
            conversationId:
              mixedCall === 1 ? "conv-shared-verify" : "conv-iso-ship",
            response: mixedCall === 1 ? "Verified" : "Shipped",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          });
        },
      });

      const mixedHost = createFakeRunHost({
        cwd: projectRoot,
        clock: { now: () => new Date("2026-05-05T10:00:00.000Z") },
        store: { kind: "borrowed", store },
        agy: { readiness, transport: mixedTransport.transport },
        github: {
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "widgets" }),
          resolveAuth: async () => await Promise.resolve(auth),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: true,
              context: makeSampleIssueContext(90),
            }),
        },
        shell: { runCommandProcess: defaultShellCommandProcessRunner },
      });

      const mixedRes = await executeIssue(["90"], {}, mixedHost.host);
      expect(mixedRes.exitCode).toBe(0);

      // 2. Execute uniform isolated Run end-to-end
      const isoTransport = createFakeAgyTurnTransport({
        promptTurn: async () =>
          await Promise.resolve({
            ok: true,
            conversationId: "conv-uniform-iso",
            response: "Done",
            stderr: "",
            humanWaitMs: 0,
            activeExecutionMs: 10,
          }),
      });

      const isoHost = createFakeRunHost({
        cwd: projectRoot,
        clock: { now: () => new Date("2026-05-05T10:05:00.000Z") },
        store: { kind: "borrowed", store },
        agy: { readiness, transport: isoTransport.transport },
        github: {
          detectOriginRepo: async () =>
            await Promise.resolve({ owner: "acme", repo: "widgets" }),
          resolveAuth: async () => await Promise.resolve(auth),
          fetchIssueContext: async () =>
            await Promise.resolve({
              ok: true,
              context: makeSampleIssueContext(91),
            }),
        },
        shell: { runCommandProcess: defaultShellCommandProcessRunner },
      });

      const isoRes = await executeIssue(
        ["91"],
        { pipeline: "uniformIso" },
        isoHost.host
      );

      expect(isoRes.exitCode).toBe(0);

      // 3. Seed a shared Run with an isolated-override step that has conversationId: null,
      //    and a legacy shared Run whose step omits `conversation`
      const noConvRun = store.createRun({
        repo: "acme/widgets",
        projectRoot,
        pipelineName: "mixed",
        conversation: "shared",
        trigger: "issue",
        startedAt: "2026-05-05T10:10:00.000Z",
        issue: {
          number: 92,
          title: "Issue #92",
          url: "https://github.com/acme/widgets/issues/92",
          labels: ["ready"],
          issueType: "Feature",
          parentNumber: null,
        },
      });

      store.upsertRunStep(noConvRun.id, {
        sequence: 1,
        stepName: "ship",
        stepType: "prompt",
        visit: 1,
        status: "failed",
        startedAt: "2026-05-05T10:10:01.000Z",
        finishedAt: "2026-05-05T10:10:02.000Z",
        durationMs: 1000,
        detail: {
          stepType: "prompt",
          conversation: "isolated",
          model: "claude-sonnet-4",
          permissions: "auto",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: null,
          response: null,
          stderr: null,
          humanWaitMs: 0,
          activeExecutionMs: 1000,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      });

      const legacyRun = store.createRun({
        repo: "acme/widgets",
        projectRoot,
        pipelineName: "mixed",
        conversation: "shared",
        trigger: "issue",
        startedAt: "2026-05-05T10:15:00.000Z",
        issue: {
          number: 93,
          title: "Issue #93",
          url: "https://github.com/acme/widgets/issues/93",
          labels: ["ready"],
          issueType: "Feature",
          parentNumber: null,
        },
      });

      store.upsertRunStep(legacyRun.id, {
        sequence: 1,
        stepName: "verify",
        stepType: "prompt",
        visit: 1,
        status: "succeeded",
        startedAt: "2026-05-05T10:15:01.000Z",
        finishedAt: "2026-05-05T10:15:02.000Z",
        durationMs: 1000,
        detail: {
          stepType: "prompt",
          model: "claude-sonnet-4",
          permissions: "plan",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-legacy-shared",
          response: { text: "OK", truncated: false, omittedChars: 0 },
          stderr: null,
          humanWaitMs: 0,
          activeExecutionMs: 1000,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      });

      const allRuns = store.listRuns({ repo: "acme/widgets" });
      const mixedRun = allRuns.find((run) => run.issue.number === 90);
      const uniformIsoRun = allRuns.find((run) => run.issue.number === 91);

      if (mixedRun === undefined || uniformIsoRun === undefined) {
        throw new Error("Expected mixed and uniform isolated runs");
      }

      mixedRunId = mixedRun.id;
      uniformIsoRunId = uniformIsoRun.id;
      noConvRunId = noConvRun.id;
      legacyRunId = legacyRun.id;
    } finally {
      store.close();
    }

    const showDoc = (runId: string): string => {
      const out: string[] = [];

      const res = executeRunsShow([runId], {
        dbPath,
        stdoutIsTTY: false,
        env: {},
        stdout: (line) => {
          out.push(line);
        },
        stderr: noop,
      });

      expect(res.exitCode).toBe(0);

      return out.join("\n");
    };

    const mixedDoc = showDoc(mixedRunId);
    expect(mixedDoc).toContain("Conversation: conv-shared-verify | Preamble:");
    expect(mixedDoc).toContain("Conversation: conv-iso-ship (isolated)");

    const isoDoc = showDoc(uniformIsoRunId);
    expect(isoDoc).toContain("Pipeline: uniformIso (isolated)");
    expect(isoDoc).toContain("Conversation: conv-uniform-iso | Preamble:");
    expect(isoDoc).not.toContain("conv-uniform-iso (isolated)");

    const noConvDoc = showDoc(noConvRunId);
    expect(noConvDoc).toContain("Conversation: (isolated)");

    const legacyDoc = showDoc(legacyRunId);
    expect(legacyDoc).toContain("Conversation: conv-legacy-shared | Preamble:");
    expect(legacyDoc).not.toContain("(isolated)");
  });
});

describe("executeRunsDelete", () => {
  test("validates all IDs up front and performs zero partial deletes if any ID is missing", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1 } = seedSampleRuns(dbPath);

    let prompted = false;
    const stderrLines: string[] = [];

    const result = await executeRunsDelete(
      [runAcme1.id, "20261223-000000-missing"],
      { yes: true },
      {
        dbPath,
        stdinIsTTY: true,
        prompt: {
          confirm: async () => {
            prompted = true;

            return await Promise.resolve(true);
          },
        },
        stdout: noop,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(prompted).toBe(false);
    expect(stderrLines.join("\n")).toContain("20261223-000000-missing");

    const store = createRunStore({ dbPath });

    try {
      expect(store.getRun(runAcme1.id)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  test("requires --yes in non-TTY and prompts defaulting to No on TTY with extra running warning", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1, runAcme2 } = seedSampleRuns(dbPath);

    const nonTtyErr: string[] = [];

    const nonTtyRes = await executeRunsDelete(
      [runAcme1.id],
      {},
      {
        dbPath,
        stdinIsTTY: false,
        stdout: noop,
        stderr: (line) => {
          nonTtyErr.push(line);
        },
      }
    );

    expect(nonTtyRes.exitCode).toBe(1);
    expect(nonTtyErr.join("\n")).toContain("--yes");

    let seenDefault: boolean | undefined;
    const ttyErr: string[] = [];

    const declinedRes = await executeRunsDelete(
      [runAcme2.id],
      {},
      {
        dbPath,
        stdinIsTTY: true,
        prompt: {
          confirm: async (_msg, opts) => {
            seenDefault = opts?.default;

            return await Promise.resolve(false);
          },
        },
        stdout: noop,
        stderr: (line) => {
          ttyErr.push(line);
        },
      }
    );

    expect(declinedRes.exitCode).toBe(0);
    expect(seenDefault).toBe(false);
    expect(ttyErr.join("\n")).toContain("running");

    const deletedPayloads: RunsStructuredOutput[] = [];
    const deleteErr: string[] = [];

    const deletedRes = await executeRunsDelete(
      [runAcme1.id, runAcme2.id, runAcme1.id],
      { yes: true },
      {
        dbPath,
        stdinIsTTY: false,
        formatExplicit: true,
        output: (data) => {
          deletedPayloads.push(data);
        },
        stdout: noop,
        stderr: (line) => {
          deleteErr.push(line);
        },
      }
    );

    expect(deletedRes.exitCode).toBe(0);
    expect(deleteErr.join("\n")).toContain("running");
    expect(deletedPayloads[0]).toEqual({
      deletedIds: [runAcme1.id, runAcme2.id],
      deletedCount: 2,
    });

    const store = createRunStore({ dbPath });

    try {
      expect(store.getRun(runAcme1.id)).toBeNull();
      expect(store.getRun(runAcme2.id)).toBeNull();
    } finally {
      store.close();
    }
  });

  test("parseRunsDeleteTarget parses ids vs flow and enforces mutual exclusion", () => {
    expect(parseRunsDeleteTarget(["run-1", "run-2", "run-1"], {})).toEqual({
      ok: true,
      target: { mode: "ids", ids: ["run-1", "run-2"] },
    });

    expect(
      parseRunsDeleteTarget([], { flow: "  flow-20261224-100000-abc123  " })
    ).toEqual({
      ok: true,
      target: { mode: "flow", flowId: "flow-20261224-100000-abc123" },
    });

    expect(parseRunsDeleteTarget([], {}).ok).toBe(false);
    expect(
      parseRunsDeleteTarget(["run-1"], { flow: "flow-20261224-100000-abc123" })
        .ok
    ).toBe(false);
    expect(parseRunsDeleteTarget([], { flow: "   " })).toEqual({
      ok: false,
      message: "Invalid --flow value: flow ID must not be empty.",
    });
  });

  test("runs delete --flow never creates missing runs.db and exits 1 with exact message on 0 matches", async () => {
    const stateDir = makeTempDir();
    const dbPath = path.join(stateDir, "hopper", "runs.db");
    const stderrLines: string[] = [];

    const missingDbRes = await executeRunsDelete(
      [],
      { flow: "flow-20261224-100000-000000", yes: true },
      {
        env: { XDG_STATE_HOME: stateDir },
        stdout: noop,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(missingDbRes.exitCode).toBe(1);
    expect(existsSync(dbPath)).toBe(false);
    expect(stderrLines).toEqual([
      'No runs found for flow "flow-20261224-100000-000000".',
    ]);
  });

  test("runs delete --flow resolves globally across repos, warns on running, confirms/declines/non-TTY, and atomically deletes with json output", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const store = createRunStore({ dbPath });

    let flowRunAcmeId: string;
    let flowRunOtherId: string;
    let unrelatedRunId: string;

    try {
      const flowRunAcme = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-20261224-100000-target",
        startedAt: "2026-12-24T10:00:00.000Z",
        issue: {
          number: 10,
          title: "Flow run 1",
          url: "https://github.com/Acme/Hopper/issues/10",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      store.completeRun(flowRunAcme.id, {
        status: "succeeded",
        finishedAt: "2026-12-24T10:01:00.000Z",
        durationMs: 60_000,
      });
      flowRunAcmeId = flowRunAcme.id;

      // Second run in a different repo, still marked as running.
      const flowRunOther = store.createRun({
        repo: "Other/Repo",
        projectRoot: "/workspace/other",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-20261224-100000-target",
        startedAt: "2026-12-24T11:00:00.000Z",
        issue: {
          number: 20,
          title: "Flow run 2",
          url: "https://github.com/Other/Repo/issues/20",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      flowRunOtherId = flowRunOther.id;

      const unrelated = store.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "issue",
        startedAt: "2026-12-24T12:00:00.000Z",
        issue: {
          number: 30,
          title: "Unrelated issue run",
          url: "https://github.com/Acme/Hopper/issues/30",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      unrelatedRunId = unrelated.id;
    } finally {
      store.close();
    }

    // Mutual exclusion with positional IDs exits 1 without touching DB.
    const mutualErr: string[] = [];

    const mutualRes = await executeRunsDelete(
      [flowRunAcmeId],
      { flow: "flow-20261224-100000-target", yes: true },
      {
        dbPath,
        stdout: noop,
        stderr: (line) => {
          mutualErr.push(line);
        },
      }
    );

    expect(mutualRes.exitCode).toBe(1);
    expect(mutualErr.join("\n")).toContain("--flow");

    // Non-TTY without -y exits 1 and emits running warning.
    const nonTtyErr: string[] = [];

    const nonTtyRes = await executeRunsDelete(
      [],
      { flow: "flow-20261224-100000-target" },
      {
        dbPath,
        stdinIsTTY: false,
        stdout: noop,
        stderr: (line) => {
          nonTtyErr.push(line);
        },
      }
    );

    expect(nonTtyRes.exitCode).toBe(1);
    expect(nonTtyErr.join("\n")).toContain("WARNING:");
    expect(nonTtyErr.join("\n")).toContain("--yes");

    // TTY decline cancels cleanly without deleting.
    let promptMessage = "";
    let promptDefault: boolean | undefined;
    const declineOut: string[] = [];
    const declineErr: string[] = [];

    const declineRes = await executeRunsDelete(
      [],
      { flow: "flow-20261224-100000-target" },
      {
        dbPath,
        stdinIsTTY: true,
        prompt: {
          confirm: async (message, opts) => {
            promptMessage = message;
            promptDefault = opts?.default;

            return await Promise.resolve(false);
          },
        },
        stdout: (line) => {
          declineOut.push(line);
        },
        stderr: (line) => {
          declineErr.push(line);
        },
      }
    );

    expect(declineRes.exitCode).toBe(0);
    expect(promptMessage).toBe("Delete 2 runs?");
    expect(promptDefault).toBe(false);
    expect(declineOut).toEqual(["Deletion cancelled."]);
    expect(declineErr.join("\n")).toContain(flowRunAcmeId);
    expect(declineErr.join("\n")).toContain(flowRunOtherId);
    expect(declineErr.join("\n")).toContain("WARNING:");

    // Confirmed deletion with --yes and --format json deletes both runs across repos.
    const payloads: RunsStructuredOutput[] = [];
    const deleteErr: string[] = [];

    const deleteRes = await executeRunsDelete(
      [],
      { flow: "flow-20261224-100000-target", yes: true },
      {
        dbPath,
        stdinIsTTY: false,
        formatExplicit: true,
        output: (data) => {
          payloads.push(data);
        },
        stdout: noop,
        stderr: (line) => {
          deleteErr.push(line);
        },
      }
    );

    expect(deleteRes.exitCode).toBe(0);
    expect(deleteErr.join("\n")).toContain("WARNING:");
    expect(payloads).toEqual([
      {
        deletedIds: [flowRunOtherId, flowRunAcmeId],
        deletedCount: 2,
      },
    ]);

    const verifyStore = createRunStore({ dbPath });

    try {
      expect(verifyStore.getRun(flowRunAcmeId)).toBeNull();
      expect(verifyStore.getRun(flowRunOtherId)).toBeNull();
      expect(verifyStore.getRun(unrelatedRunId)).not.toBeNull();
    } finally {
      verifyStore.close();
    }

    // 0 matches on a populated DB exits 1 with exact message and leaves existing runs intact.
    const noMatchErr: string[] = [];

    const noMatchRes = await executeRunsDelete(
      [],
      { flow: "flow-20261224-999999-absent", yes: true },
      {
        dbPath,
        stdout: noop,
        stderr: (line) => {
          noMatchErr.push(line);
        },
      }
    );

    expect(noMatchRes.exitCode).toBe(1);
    expect(noMatchErr).toEqual([
      'No runs found for flow "flow-20261224-999999-absent".',
    ]);

    // TTY confirm (true) deletes flow runs and emits plain-text summary.
    const storeForConfirm = createRunStore({ dbPath });
    let confirmFlowRunId: string;

    try {
      const confirmRun = storeForConfirm.createRun({
        repo: "Acme/Hopper",
        projectRoot: "/workspace/hopper",
        pipelineName: "implement",
        conversation: "isolated",
        trigger: "flow",
        flowId: "flow-20261224-140000-confirm",
        startedAt: "2026-12-24T14:00:00.000Z",
        issue: {
          number: 40,
          title: "Flow confirm run",
          url: "https://github.com/Acme/Hopper/issues/40",
          labels: [],
          issueType: null,
          parentNumber: null,
        },
      });

      storeForConfirm.completeRun(confirmRun.id, {
        status: "succeeded",
        finishedAt: "2026-12-24T14:01:00.000Z",
        durationMs: 60_000,
      });
      confirmFlowRunId = confirmRun.id;
    } finally {
      storeForConfirm.close();
    }

    const confirmOut: string[] = [];

    const confirmRes = await executeRunsDelete(
      [],
      { flow: "flow-20261224-140000-confirm" },
      {
        dbPath,
        stdinIsTTY: true,
        prompt: {
          confirm: async () => await Promise.resolve(true),
        },
        stdout: (line) => {
          confirmOut.push(line);
        },
        stderr: noop,
      }
    );

    expect(confirmRes.exitCode).toBe(0);
    expect(confirmOut).toEqual([`Deleted 1 run: ${confirmFlowRunId}`]);
  });

  test("handles PromptCancelledError by printing 'Deletion cancelled.' in default mode and returning exit code 130", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1 } = seedSampleRuns(dbPath);
    const stdoutLines: string[] = [];

    const cancelledError = new Error("User cancelled");
    cancelledError.name = "PromptCancelledError";

    const result = await executeRunsDelete(
      [runAcme1.id],
      {},
      {
        dbPath,
        stdinIsTTY: true,
        prompt: {
          confirm: async () => await Promise.reject(cancelledError),
        },
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: noop,
      }
    );

    expect(result.exitCode).toBe(130);
    expect(stdoutLines).toEqual(["Deletion cancelled."]);

    const store = createRunStore({ dbPath });

    try {
      expect(store.getRun(runAcme1.id)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  test("suppresses 'Deletion cancelled.' on PromptCancelledError when formatExplicit is true and returns exit code 130", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1 } = seedSampleRuns(dbPath);
    const stdoutLines: string[] = [];
    const outputPayloads: RunsStructuredOutput[] = [];

    const cancelledError = new Error("User cancelled");
    cancelledError.name = "PromptCancelledError";

    const result = await executeRunsDelete(
      [runAcme1.id],
      {},
      {
        dbPath,
        stdinIsTTY: true,
        formatExplicit: true,
        output: (data) => {
          outputPayloads.push(data);
        },
        prompt: {
          confirm: async () => await Promise.reject(cancelledError),
        },
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: noop,
      }
    );

    expect(result.exitCode).toBe(130);
    expect(stdoutLines).toEqual([]);
    expect(outputPayloads).toEqual([]);

    const store = createRunStore({ dbPath });

    try {
      expect(store.getRun(runAcme1.id)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  test("returns exit code 130 when signal is aborted before or during confirmation", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "runs.db");
    const { runAcme1 } = seedSampleRuns(dbPath);

    const preAborted = new AbortController();
    preAborted.abort();
    const preOut: string[] = [];
    let promptCalled = false;

    const preResult = await executeRunsDelete(
      [runAcme1.id],
      {},
      {
        dbPath,
        stdinIsTTY: true,
        signal: preAborted.signal,
        prompt: {
          confirm: async () => {
            promptCalled = true;

            return await Promise.resolve(true);
          },
        },
        stdout: (line) => {
          preOut.push(line);
        },
        stderr: noop,
      }
    );

    expect(preResult.exitCode).toBe(130);
    expect(promptCalled).toBe(false);
    expect(preOut).toEqual(["Deletion cancelled."]);

    const midAbort = new AbortController();
    const midOut: string[] = [];

    const midResult = await executeRunsDelete(
      [runAcme1.id],
      {},
      {
        dbPath,
        stdinIsTTY: true,
        signal: midAbort.signal,
        prompt: {
          confirm: async () => {
            midAbort.abort();

            return await Promise.resolve(true);
          },
        },
        stdout: (line) => {
          midOut.push(line);
        },
        stderr: noop,
      }
    );

    expect(midResult.exitCode).toBe(130);
    expect(midOut).toEqual(["Deletion cancelled."]);

    const store = createRunStore({ dbPath });

    try {
      expect(store.getRun(runAcme1.id)).not.toBeNull();
    } finally {
      store.close();
    }
  });
});
