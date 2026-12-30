import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRunStore } from "../../core/src/run-store.ts";

const CLI_ENTRY = path.resolve(import.meta.dir, "index.ts");
const CLI_TEST_TIMEOUT_MS = 15_000;
const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-cli-runs-test-"));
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

const runCli = async (
  args: string[],
  options: {
    cwd?: string;
    stateHome: string;
    extraEnv?: Record<string, string>;
  }
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const proc = Bun.spawn(
    [process.execPath, "--no-env-file", "run", CLI_ENTRY, ...args],
    {
      cwd: options.cwd ?? process.cwd(),
      env: {
        ...process.env,
        XDG_STATE_HOME: options.stateHome,
        HOPPER_NO_UPDATE_NOTIFIER: "1",
        ...options.extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
};

const seedSingleRun = (dbPath: string): string => {
  const store = createRunStore({ dbPath });

  try {
    const created = store.createRun({
      repo: "Acme/Hopper",
      projectRoot: "/workspace/hopper",
      pipelineName: "implement",
      conversation: "isolated",
      trigger: "issue",
      startedAt: "2026-12-23T10:15:00.000Z",
      issue: {
        number: 70,
        title: "Runs CLI command",
        url: "https://github.com/Acme/Hopper/issues/70",
        labels: ["cli"],
        issueType: "Feature",
        parentNumber: 65,
      },
    });

    store.completeRun(created.id, {
      status: "succeeded",
      finishedAt: "2026-12-23T10:16:00.000Z",
      durationMs: 60_000,
    });

    return created.id;
  } finally {
    store.close();
  }
};

describe("hopper runs CLI surface", () => {
  test(
    "does not register a hopper list alias",
    async () => {
      const stateHome = makeTempDir();
      const res = await runCli(["list"], { stateHome });

      expect(res.exitCode).not.toBe(0);
    },
    CLI_TEST_TIMEOUT_MS
  );

  test(
    "never creates runs.db when absent and emits plain-text table when piped without --format",
    async () => {
      const stateHome = makeTempDir();
      const dbPath = path.join(stateHome, "hopper", "runs.db");

      const emptyRes = await runCli(["runs", "--all"], { stateHome });

      expect(emptyRes.exitCode).toBe(0);
      expect(emptyRes.stdout.trim()).toBe("No runs recorded yet.");
      expect(existsSync(dbPath)).toBe(false);

      const runId = seedSingleRun(dbPath);

      const tableRes = await runCli(["runs", "--all"], { stateHome });
      expect(tableRes.exitCode).toBe(0);
      expect(tableRes.stdout).toContain("STATUS");
      expect(tableRes.stdout).toContain("RUN ID");
      expect(tableRes.stdout).toContain("REPO");
      expect(tableRes.stdout).toContain("Acme/Hopper");
      expect(tableRes.stdout).toContain(runId);

      const showRes = await runCli(["runs", "show", runId], { stateHome });
      expect(showRes.exitCode).toBe(0);
      expect(showRes.stdout).toContain(`Run: ${runId}`);
      expect(showRes.stdout).toContain("Issue: #70 Runs CLI command");
    },
    CLI_TEST_TIMEOUT_MS
  );

  test(
    "emits machine-readable --format json payloads for runs, runs show, and runs delete",
    async () => {
      const stateHome = makeTempDir();
      const dbPath = path.join(stateHome, "hopper", "runs.db");
      const runId = seedSingleRun(dbPath);

      const listJsonRes = await runCli(["runs", "--all", "--format", "json"], {
        stateHome,
      });

      expect(listJsonRes.exitCode).toBe(0);
      expect(JSON.parse(listJsonRes.stdout)).toEqual([
        expect.objectContaining({
          id: runId,
          repo: "Acme/Hopper",
          repoKey: "acme/hopper",
          sharedConversationId: null,
          flowId: null,
          failure: null,
        }),
      ]);

      const showJsonRes = await runCli(
        ["runs", "show", runId, "--format", "json"],
        { stateHome }
      );

      expect(showJsonRes.exitCode).toBe(0);
      expect(JSON.parse(showJsonRes.stdout)).toEqual(
        expect.objectContaining({
          id: runId,
          repo: "Acme/Hopper",
          steps: [],
        })
      );

      const delJsonRes = await runCli(
        ["runs", "delete", runId, "-y", "--format", "json"],
        { stateHome }
      );

      expect(delJsonRes.exitCode).toBe(0);
      expect(JSON.parse(delJsonRes.stdout)).toEqual({
        deletedIds: [runId],
        deletedCount: 1,
      });
    },
    CLI_TEST_TIMEOUT_MS
  );

  test(
    "supports --flow and --trigger filtering, FLOW column, and runs delete --flow via CLI",
    async () => {
      const stateHome = makeTempDir();
      const dbPath = path.join(stateHome, "hopper", "runs.db");
      const store = createRunStore({ dbPath });

      let issueRunId: string;
      let flowRun1Id: string;
      let flowRun2Id: string;

      try {
        const issueRun = store.createRun({
          repo: "Acme/Hopper",
          projectRoot: "/workspace/hopper",
          pipelineName: "implement",
          conversation: "isolated",
          trigger: "issue",
          startedAt: "2026-12-23T10:00:00.000Z",
          issue: {
            number: 70,
            title: "Issue run",
            url: "https://github.com/Acme/Hopper/issues/70",
            labels: [],
            issueType: null,
            parentNumber: null,
          },
        });

        issueRunId = issueRun.id;

        const flowRun1 = store.createRun({
          repo: "Acme/Hopper",
          projectRoot: "/workspace/hopper",
          pipelineName: "implement",
          conversation: "isolated",
          trigger: "flow",
          flowId: "flow-20261224-100000-abc123",
          startedAt: "2026-12-23T11:00:00.000Z",
          issue: {
            number: 71,
            title: "Flow run 1",
            url: "https://github.com/Acme/Hopper/issues/71",
            labels: [],
            issueType: null,
            parentNumber: null,
          },
        });

        flowRun1Id = flowRun1.id;

        const flowRun2 = store.createRun({
          repo: "Other/Repo",
          projectRoot: "/workspace/other",
          pipelineName: "implement",
          conversation: "isolated",
          trigger: "flow",
          flowId: "flow-20261224-100000-abc123",
          startedAt: "2026-12-23T12:00:00.000Z",
          issue: {
            number: 72,
            title: "Flow run 2",
            url: "https://github.com/Other/Repo/issues/72",
            labels: [],
            issueType: null,
            parentNumber: null,
          },
        });

        flowRun2Id = flowRun2.id;
      } finally {
        store.close();
      }

      const flowListRes = await runCli(
        [
          "runs",
          "--all",
          "--flow",
          "flow-20261224-100000-abc123",
          "--trigger",
          "flow",
        ],
        { stateHome }
      );

      expect(flowListRes.exitCode).toBe(0);
      expect(flowListRes.stdout).toContain("FLOW");
      expect(flowListRes.stdout).toContain("flow-20261224-100000-abc123");
      expect(flowListRes.stdout).toContain(flowRun1Id);
      expect(flowListRes.stdout).toContain(flowRun2Id);
      expect(flowListRes.stdout).not.toContain(issueRunId);

      const contradictoryRes = await runCli(
        [
          "runs",
          "--all",
          "--flow",
          "flow-20261224-100000-abc123",
          "--trigger",
          "issue",
        ],
        { stateHome }
      );

      expect(contradictoryRes.exitCode).toBe(1);
      expect(contradictoryRes.stderr).toContain("--flow");

      const deleteFlowRes = await runCli(
        [
          "runs",
          "delete",
          "--flow",
          "flow-20261224-100000-abc123",
          "-y",
          "--format",
          "json",
        ],
        { stateHome }
      );

      expect(deleteFlowRes.exitCode).toBe(0);
      expect(JSON.parse(deleteFlowRes.stdout)).toEqual({
        deletedIds: [flowRun2Id, flowRun1Id],
        deletedCount: 2,
      });

      const remainingRes = await runCli(["runs", "--all", "--format", "json"], {
        stateHome,
      });

      expect(remainingRes.exitCode).toBe(0);
      expect(JSON.parse(remainingRes.stdout)).toEqual([
        expect.objectContaining({ id: issueRunId }),
      ]);
    },
    CLI_TEST_TIMEOUT_MS
  );

  test(
    "exposes humanWaitMs, activeExecutionMs, agentQuestions, and extended failure kinds via --format json and plain hopper runs show",
    async () => {
      const stateHome = makeTempDir();
      const dbPath = path.join(stateHome, "hopper", "runs.db");
      const store = createRunStore({ dbPath });

      let runId: string;

      try {
        const created = store.createRun({
          repo: "Acme/Hopper",
          projectRoot: "/workspace/hopper",
          pipelineName: "implement",
          conversation: "isolated",
          trigger: "issue",
          startedAt: "2026-12-23T10:15:00.000Z",
          issue: {
            number: 151,
            title: "Agent Questions Run Store",
            url: "https://github.com/Acme/Hopper/issues/151",
            labels: ["cli"],
            issueType: "Feature",
            parentNumber: 148,
          },
        });

        runId = created.id;

        store.upsertRunStep(runId, {
          sequence: 1,
          stepName: "implement",
          stepType: "prompt",
          visit: 1,
          status: "failed",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:53.000Z",
          durationMs: 53_000,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet-4",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-151",
            response: null,
            stderr: null,
            humanWaitMs: 45_000,
            activeExecutionMs: 8000,
            agentQuestions: [
              {
                round: 1,
                askedAt: "2026-12-23T10:15:05.000Z",
                resolvedAt: "2026-12-23T10:15:50.000Z",
                waitMs: 45_000,
                precedingContext: null,
                outcome: "answered",
                questions: [
                  {
                    prompt: "Which auth strategy?",
                    selectionMode: "single",
                    options: ["JWT", "Cookies"],
                    allowOther: false,
                    answer: {
                      status: "answered",
                      selectedOptions: ["JWT"],
                      otherText: null,
                    },
                  },
                ],
              },
              {
                round: 2,
                askedAt: "2026-12-23T10:15:52.000Z",
                resolvedAt: "2026-12-23T10:15:52.100Z",
                precedingContext: null,
                outcome: "unattended-rejected",
                questions: [
                  {
                    prompt: "Drop legacy table?",
                    selectionMode: "single",
                    options: ["Yes", "No"],
                    allowOther: false,
                    answer: { status: "unanswered" },
                  },
                ],
              },
            ],
            failure: {
              kind: "unattended-agent-question",
              message: "Unattended agent question; re-run hopper issue 151.",
              exitCode: 1,
              status: null,
              finishedReason: "cancelled",
              agyError: null,
              deniedActions: [],
              stdout: { text: "", truncated: false, omittedChars: 0 },
              stderr: { text: "", truncated: false, omittedChars: 0 },
            },
            summarization: null,
          },
        });

        store.completeRun(runId, {
          status: "failed",
          finishedAt: "2026-12-23T10:15:53.000Z",
          durationMs: 53_000,
          humanWaitMs: 45_000,
          failure: {
            kind: "prompt-step-failed",
            stepName: "implement",
            message: "Unattended agent question",
          },
        });
      } finally {
        store.close();
      }

      const listJsonRes = await runCli(["runs", "--all", "--format", "json"], {
        stateHome,
      });

      expect(listJsonRes.exitCode).toBe(0);
      expect(JSON.parse(listJsonRes.stdout)).toEqual([
        expect.objectContaining({
          id: runId,
          humanWaitMs: 45_000,
        }),
      ]);

      const showJsonRes = await runCli(
        ["runs", "show", runId, "--format", "json"],
        { stateHome }
      );

      expect(showJsonRes.exitCode).toBe(0);
      expect(JSON.parse(showJsonRes.stdout)).toMatchObject({
        id: runId,
        humanWaitMs: 45_000,
        steps: [
          {
            detail: {
              humanWaitMs: 45_000,
              activeExecutionMs: 8000,
              agentQuestions: [
                { round: 1, outcome: "answered" },
                { round: 2, outcome: "unattended-rejected" },
              ],
              failure: {
                kind: "unattended-agent-question",
              },
            },
          },
        ],
      });

      const showPlainRes = await runCli(["runs", "show", runId], {
        stateHome,
      });

      expect(showPlainRes.exitCode).toBe(0);
      expect(showPlainRes.stdout).toContain("Duration: 53.0s (45.0s wait)");
      expect(showPlainRes.stdout).toContain(
        "Duration: 53.0s (8.0s active, 45.0s wait)"
      );
      expect(showPlainRes.stdout).toContain("Agent Questions:");
      expect(showPlainRes.stdout).toContain("Round 1 (answered, 45.0s wait):");
      expect(showPlainRes.stdout).toContain("Round 2 (unattended-rejected):");
      expect(showPlainRes.stdout).toContain(
        "Failure (unattended-agent-question):"
      );
    },
    CLI_TEST_TIMEOUT_MS
  );

  test(
    "surfaces slashCommands in hopper runs show --format json and renders Slash Commands row in plain text only when non-empty",
    async () => {
      const stateHome = makeTempDir();
      const dbPath = path.join(stateHome, "hopper", "runs.db");

      const store = createRunStore({ dbPath });
      let runId = "";

      try {
        const created = store.createRun({
          repo: "Acme/Hopper",
          projectRoot: "/workspace/hopper",
          pipelineName: "implement",
          conversation: "isolated",
          trigger: "issue",
          startedAt: "2026-12-23T10:15:00.000Z",
          issue: {
            number: 314,
            title: "Slash commands observability",
            url: "https://github.com/Acme/Hopper/issues/314",
            labels: ["cli"],
            issueType: "Task",
            parentNumber: 312,
          },
        });

        runId = created.id;

        store.upsertRunStep(runId, {
          sequence: 1,
          stepName: "browser-verify",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:10.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "auto",
            promptSource: { source: "inline" },
            slashCommands: ["/tdd", "/browser"],
            includedPreamble: true,
            conversationId: "conv-314-1",
            response: { text: "Verified.", truncated: false, omittedChars: 0 },
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        });

        store.upsertRunStep(runId, {
          sequence: 2,
          stepName: "web-build",
          stepType: "command",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "command",
            maxRetries: 0,
            attempts: [
              {
                attempt: 1,
                maxAttempts: 1,
                command: "bun run build",
                startedAt: "2026-12-23T10:15:10.000Z",
                finishedAt: "2026-12-23T10:15:15.000Z",
                durationMs: 5000,
                outcome: {
                  status: "succeeded",
                  exitCode: 0,
                  stdout: { text: "ok", truncated: false, omittedChars: 0 },
                  stderr: { text: "", truncated: false, omittedChars: 0 },
                },
                outcomeHandler: {
                  handlerAction: "prompt",
                  branch: "onSuccess",
                  model: "gemini-2.5-pro",
                  permissions: "auto",
                  promptSource: { source: "inline" },
                  slashCommands: ["/browser"],
                  startedAt: "2026-12-23T10:15:15.000Z",
                  finishedAt: "2026-12-23T10:15:20.000Z",
                  durationMs: 5000,
                  status: "succeeded",
                  includedPreamble: false,
                  conversationId: "conv-314-2",
                  response: {
                    text: "Checked.",
                    truncated: false,
                    omittedChars: 0,
                  },
                  stderr: null,
                  humanWaitMs: 0,
                  activeExecutionMs: 5000,
                  agentQuestions: [],
                  failure: null,
                  nextAction: { action: "continue" },
                },
              },
            ],
            transition: { action: "continue", branch: "onSuccess" },
          },
        });

        store.upsertRunStep(runId, {
          sequence: 3,
          stepName: "plain-step",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:20.000Z",
          finishedAt: "2026-12-23T10:15:25.000Z",
          durationMs: 5000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: false,
            conversationId: null,
            response: { text: "Done.", truncated: false, omittedChars: 0 },
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 5000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        });

        store.completeRun(runId, {
          status: "succeeded",
          finishedAt: "2026-12-23T10:15:25.000Z",
          durationMs: 25_000,
        });
      } finally {
        store.close();
      }

      const showJsonRes = await runCli(
        ["runs", "show", runId, "--format", "json"],
        { stateHome }
      );

      expect(showJsonRes.exitCode).toBe(0);
      expect(JSON.parse(showJsonRes.stdout)).toMatchObject({
        id: runId,
        steps: [
          {
            stepName: "browser-verify",
            detail: {
              stepType: "prompt",
              slashCommands: ["/tdd", "/browser"],
            },
          },
          {
            stepName: "web-build",
            detail: {
              stepType: "command",
              attempts: [
                {
                  outcomeHandler: {
                    handlerAction: "prompt",
                    slashCommands: ["/browser"],
                  },
                },
              ],
            },
          },
          {
            stepName: "plain-step",
            detail: {
              stepType: "prompt",
              slashCommands: [],
            },
          },
        ],
      });

      const showPlainRes = await runCli(["runs", "show", runId], {
        stateHome,
      });

      expect(showPlainRes.exitCode).toBe(0);
      expect(showPlainRes.stdout).toContain("  Slash Commands: /tdd, /browser");
      expect(showPlainRes.stdout).toContain("      Slash Commands: /browser");

      const plainSection = showPlainRes.stdout.slice(
        showPlainRes.stdout.indexOf("Step: plain-step")
      );

      expect(plainSection).not.toContain("Slash Commands:");
    },
    CLI_TEST_TIMEOUT_MS
  );
});
