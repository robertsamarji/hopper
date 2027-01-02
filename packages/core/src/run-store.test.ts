import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createRunStore,
  generateFlowId,
  resolveRunStorePath,
  RunAgentQuestionRoundSchema,
  RunOutcomeHandlerSchema,
  RunPromptFailureSchema,
  RunStepDetailSchema,
  RunStoreError,
  truncateHead,
  truncateTail,
} from "./run-store.ts";
import type {
  CreateRunInput,
  RunAgentQuestionRound,
  RunIssueSnapshot,
  RunStoreErrorReason,
  UpsertRunStepInput,
} from "./run-store.ts";

const expectRunStoreError = (
  action: () => void,
  expectedReason: RunStoreErrorReason,
  expectedDbPath?: string
): RunStoreError => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(RunStoreError);

    if (error instanceof RunStoreError) {
      expect(error.reason).toBe(expectedReason);

      if (expectedDbPath !== undefined) {
        expect(error.dbPath).toBe(expectedDbPath);
        expect(error.message).toContain(expectedDbPath);
      }

      return error;
    }
  }

  throw new Error(`Expected RunStoreError(${expectedReason}) to be thrown.`);
};

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-run-store-test-"));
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

const makeIssueSnapshot = (
  overrides: Partial<RunIssueSnapshot> = {}
): RunIssueSnapshot => ({
  number: 42,
  title: "Add Run Store persistence",
  url: "https://github.com/Acme/Hopper/issues/42",
  labels: ["feature", "ready-for-agent"],
  issueType: "Feature",
  parentNumber: 10,
  ...overrides,
});

const makeCreateRunInput = (
  overrides: Partial<Extract<CreateRunInput, { trigger: "issue" }>> = {}
): CreateRunInput => ({
  repo: "Acme/Hopper",
  projectRoot: "/tmp/work/hopper",
  pipelineName: "default",
  conversation: "isolated",
  trigger: "issue",
  issue: makeIssueSnapshot(),
  ...overrides,
});

const makeFlowCreateRunInput = (
  flowId: string,
  overrides: Partial<
    Omit<Extract<CreateRunInput, { trigger: "flow" }>, "trigger" | "flowId">
  > = {}
): CreateRunInput => ({
  repo: "Acme/Hopper",
  projectRoot: "/tmp/work/hopper",
  pipelineName: "default",
  conversation: "isolated",
  trigger: "flow",
  flowId,
  issue: makeIssueSnapshot(),
  ...overrides,
});

const makePromptStepInput = (
  overrides: Partial<UpsertRunStepInput> = {}
): UpsertRunStepInput => ({
  sequence: 1,
  stepName: "plan",
  stepType: "prompt",
  visit: 1,
  status: "succeeded",
  startedAt: "2026-05-01T12:00:00.000Z",
  finishedAt: "2026-05-01T12:00:02.000Z",
  durationMs: 2000,
  detail: {
    stepType: "prompt",
    model: "claude-sonnet",
    permissions: "plan",
    promptSource: { source: "inline" },
    slashCommands: [],
    includedPreamble: true,
    conversationId: "conv-123",
    response: { text: "Looks good", truncated: false, omittedChars: 0 },
    stderr: { text: "", truncated: false, omittedChars: 0 },
    humanWaitMs: 0,
    activeExecutionMs: 2000,
    agentQuestions: [],
    failure: null,
    summarization: null,
  },
  ...overrides,
});

const seedLegacyV1Database = (dbPath: string): void => {
  const legacyDb = new Database(dbPath, { create: true, readwrite: true });

  try {
    legacyDb.run(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        repo TEXT NOT NULL,
        project_root TEXT NOT NULL,
        pipeline_name TEXT NOT NULL,
        conversation TEXT NOT NULL CHECK (conversation IN ('isolated', 'shared')),
        shared_conversation_id TEXT,
        trigger TEXT NOT NULL CHECK (trigger IN ('issue', 'flow')),
        flow_id TEXT,
        issue_number INTEGER NOT NULL,
        issue_title TEXT NOT NULL,
        issue_url TEXT NOT NULL,
        issue_labels_json TEXT NOT NULL,
        issue_type TEXT,
        issue_parent_number INTEGER,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        failure_json TEXT
      )
    `);

    legacyDb.run(`
      CREATE TABLE run_steps (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        step_name TEXT NOT NULL,
        step_type TEXT NOT NULL CHECK (step_type IN ('prompt', 'command')),
        visit_number INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        detail_json TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      )
    `);

    legacyDb.run(
      `
      INSERT INTO runs (
        id, repo_key, repo, project_root, pipeline_name, conversation,
        shared_conversation_id, trigger, flow_id, issue_number, issue_title,
        issue_url, issue_labels_json, issue_type, issue_parent_number,
        status, started_at, finished_at, duration_ms, failure_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        "20260401-100000-aaaaaa",
        "acme/hopper",
        "acme/hopper",
        "/tmp/project",
        "default",
        "isolated",
        null,
        "issue",
        null,
        42,
        "Legacy run",
        "https://github.com/acme/hopper/issues/42",
        "[]",
        null,
        null,
        "succeeded",
        "2026-04-01T10:00:00.000Z",
        "2026-04-01T10:00:20.000Z",
        20_000,
        null,
      ]
    );

    const legacySucceededPromptDetail = {
      stepType: "prompt",
      model: "claude-sonnet",
      permissions: "accept-edits",
      promptSource: { source: "inline" },
      includedPreamble: true,
      conversationId: "conv-legacy-1",
      response: { text: "Implemented", truncated: false, omittedChars: 0 },
      stderr: { text: "", truncated: false, omittedChars: 0 },
      durationSeconds: 12,
      numTurns: 2,
      failure: null,
      summarization: {
        status: "succeeded",
        model: "gemini-flash",
        startedAt: "2026-04-01T10:00:12.000Z",
        finishedAt: "2026-04-01T10:00:15.000Z",
        summary: { text: "Summary", truncated: false, omittedChars: 0 },
        stderr: { text: "", truncated: false, omittedChars: 0 },
        durationSeconds: 3,
        numTurns: 1,
      },
    };

    const legacyRunningPromptDetail = {
      stepType: "prompt",
      model: "claude-sonnet",
      permissions: "plan",
      promptSource: { source: "inline" },
      includedPreamble: null,
      conversationId: null,
      response: null,
      stderr: null,
      durationSeconds: null,
      numTurns: null,
      failure: null,
      summarization: null,
    };

    const legacyCommandDetail = {
      stepType: "command",
      maxRetries: 1,
      attempts: [
        {
          attempt: 1,
          maxAttempts: 2,
          command: "bun test",
          startedAt: "2026-04-01T10:00:15.000Z",
          finishedAt: "2026-04-01T10:00:16.000Z",
          durationMs: 1000,
          outcome: {
            status: "failed",
            exitCode: 1,
            signal: null,
            stdout: { text: "", truncated: false, omittedChars: 0 },
            stderr: { text: "fail", truncated: false, omittedChars: 0 },
          },
          outcomeHandler: {
            handlerAction: "prompt",
            branch: "onFail",
            model: "claude-sonnet",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            startedAt: "2026-04-01T10:00:16.000Z",
            finishedAt: "2026-04-01T10:00:20.000Z",
            durationMs: 4000,
            status: "succeeded",
            includedPreamble: false,
            conversationId: "conv-legacy-fix",
            response: { text: "Fixed", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
            durationSeconds: 4,
            numTurns: 1,
            failure: null,
            nextAction: { action: "retry", maxRetries: 1 },
          },
        },
      ],
      transition: { action: "continue", branch: "onSuccess" },
    };

    const insertStepSql = `
      INSERT INTO run_steps (
        run_id, sequence, step_name, step_type, visit_number,
        status, started_at, finished_at, duration_ms, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    legacyDb.run(insertStepSql, [
      "20260401-100000-aaaaaa",
      1,
      "implement",
      "prompt",
      1,
      "succeeded",
      "2026-04-01T10:00:00.000Z",
      "2026-04-01T10:00:12.000Z",
      12_000,
      JSON.stringify(legacySucceededPromptDetail),
    ]);

    legacyDb.run(insertStepSql, [
      "20260401-100000-aaaaaa",
      2,
      "plan",
      "prompt",
      1,
      "running",
      "2026-04-01T10:00:12.000Z",
      null,
      null,
      JSON.stringify(legacyRunningPromptDetail),
    ]);

    legacyDb.run(insertStepSql, [
      "20260401-100000-aaaaaa",
      3,
      "test",
      "command",
      1,
      "succeeded",
      "2026-04-01T10:00:15.000Z",
      "2026-04-01T10:00:20.000Z",
      5000,
      JSON.stringify(legacyCommandDetail),
    ]);

    legacyDb.run("PRAGMA user_version = 1");
  } finally {
    legacyDb.close();
  }
};

describe("resolveRunStorePath", () => {
  it("resolves $XDG_STATE_HOME/hopper/runs.db and falls back to ~/.local/state/hopper/runs.db", () => {
    expect(
      resolveRunStorePath({
        env: { XDG_STATE_HOME: "/custom/state" },
        homeDir: "/Users/tester",
      })
    ).toBe("/custom/state/hopper/runs.db");

    expect(
      resolveRunStorePath({
        env: {},
        homeDir: "/Users/tester",
      })
    ).toBe("/Users/tester/.local/state/hopper/runs.db");
  });
});

describe("createRunStore", () => {
  it("never creates runs.db or its parent directory on read or delete when absent", async () => {
    const dir = await createTempDir();
    const stateRoot = path.join(dir, "state");
    const expectedDbPath = path.join(stateRoot, "hopper", "runs.db");

    using store = createRunStore({
      env: { XDG_STATE_HOME: stateRoot },
    });

    expect(store.dbPath).toBe(expectedDbPath);
    expect(store.listRuns()).toEqual([]);
    expect(store.getRun("20260501-120000-abcdef")).toBeNull();
    expect(
      store.getRunHeaders(["20260501-120000-abcdef", "20260501-120000-abcdef"])
    ).toEqual({
      found: [],
      missingIds: ["20260501-120000-abcdef"],
    });
    expect(store.deleteRuns(["20260501-120000-abcdef"])).toEqual({
      deleted: false,
      missingIds: ["20260501-120000-abcdef"],
    });
    expect(store.deleteRuns([])).toEqual({
      deleted: true,
      deletedCount: 0,
    });

    expect(existsSync(expectedDbPath)).toBe(false);
    expect(existsSync(path.join(stateRoot, "hopper"))).toBe(false);
  });

  it("lazily creates runs.db with 0o700 dir, 0o600 file, expected pragmas, and UTC Run IDs with PK collision retry", async () => {
    const dir = await createTempDir();
    const stateDir = path.join(dir, "hopper-state");
    const dbPath = path.join(stateDir, "runs.db");
    const fixedDate = new Date("2026-05-01T09:08:07.123Z");

    let calls = 0;

    const store = createRunStore({
      dbPath,
      now: () => fixedDate,
      generateRunId: () => {
        calls += 1;

        return calls <= 2 ? "20260501-090807-aaaaaa" : "20260501-090807-bbbbbb";
      },
    });

    try {
      const first = store.createRun(makeCreateRunInput());
      expect(first.id).toBe("20260501-090807-aaaaaa");
      expect(first.repo).toBe("Acme/Hopper");
      expect(first.repoKey).toBe("acme/hopper");
      expect(first.status).toBe("running");
      expect(first.startedAt).toBe("2026-05-01T09:08:07.123Z");
      expect(first.finishedAt).toBeNull();
      expect(first.durationMs).toBeNull();
      expect(first.humanWaitMs).toBe(0);
      expect(first.failure).toBeNull();

      const second = store.createRun(makeCreateRunInput());
      expect(second.id).toBe("20260501-090807-bbbbbb");
      expect(calls).toBe(3);

      const dirMode = statSync(stateDir).mode % 0o1000;
      const fileMode = statSync(dbPath).mode % 0o1000;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);

      const inspectDb = new Database(dbPath, { readonly: true });

      try {
        const journalMode = inspectDb
          .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
          .get();

        const autoVacuum = inspectDb
          .query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum")
          .get();

        const userVersion = inspectDb
          .query<{ user_version: number }, []>("PRAGMA user_version")
          .get();

        expect(journalMode?.journal_mode.toLowerCase()).toBe("wal");
        expect(autoVacuum?.auto_vacuum).toBe(2);
        expect(userVersion?.user_version).toBe(3);
      } finally {
        inspectDb.close();
      }
    } finally {
      store.close();
    }
  });

  it("generates default UTC YYYYMMDD-HHMMSS-<6-hex> Run IDs", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({
      dbPath,
      now: () => new Date("2026-12-23T04:05:06.000Z"),
    });

    const created = store.createRun(makeCreateRunInput());
    expect(created.id).toMatch(/^20261223-040506-[0-9a-f]{6}$/u);
  });

  it("persists shared conversation ID, upserts steps, completes runs, and throws run-not-found on 0-row updates", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({
      dbPath,
      now: () => new Date("2026-05-01T12:00:00.000Z"),
    });

    const run = store.createRun(makeCreateRunInput({ conversation: "shared" }));

    store.setSharedConversationId(run.id, "shared-conv-1");
    store.setHumanWaitMs(run.id, 1500);
    expect(store.getRun(run.id)?.humanWaitMs).toBe(1500);

    store.upsertRunStep(
      run.id,
      makePromptStepInput({
        sequence: 1,
        status: "running",
        finishedAt: null,
        durationMs: null,
        detail: {
          stepType: "prompt",
          model: "claude-sonnet",
          permissions: "plan",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-123",
          response: null,
          stderr: null,
          humanWaitMs: 1500,
          activeExecutionMs: null,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      })
    );

    store.upsertRunStep(run.id, makePromptStepInput({ sequence: 1 }));

    store.completeRun(run.id, {
      status: "failed",
      finishedAt: "2026-05-01T12:00:05.000Z",
      durationMs: 5000,
      humanWaitMs: 2500,
      failure: {
        kind: "prompt-step-failed",
        stepName: "plan",
        message: "Model returned an error",
      },
    });

    const loaded = store.getRun(run.id);
    expect(loaded).not.toBeNull();
    expect(loaded?.sharedConversationId).toBe("shared-conv-1");
    expect(loaded?.status).toBe("failed");
    expect(loaded?.finishedAt).toBe("2026-05-01T12:00:05.000Z");
    expect(loaded?.durationMs).toBe(5000);
    expect(loaded?.humanWaitMs).toBe(2500);
    expect(loaded?.failure).toEqual({
      kind: "prompt-step-failed",
      stepName: "plan",
      message: "Model returned an error",
    });
    expect(loaded?.steps).toHaveLength(1);
    expect(loaded?.steps[0]?.status).toBe("succeeded");

    expectRunStoreError(() => {
      store.setSharedConversationId("missing-id", "conv");
    }, "run-not-found");

    expectRunStoreError(() => {
      store.setHumanWaitMs("missing-id", 100);
    }, "run-not-found");

    expectRunStoreError(() => {
      store.completeRun("missing-id", {
        status: "succeeded",
        finishedAt: "2026-05-01T12:00:05.000Z",
        durationMs: 1000,
      });
    }, "run-not-found");

    expectRunStoreError(() => {
      store.upsertRunStep("missing-id", makePromptStepInput());
    }, "run-not-found");
  });

  it("filters and orders runs by started_at DESC, id DESC and supports getRunHeaders", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    let currentTime = new Date("2026-05-01T10:00:00.000Z");
    let seq = 0;

    const ids = [
      "20260501-100000-000001",
      "20260501-100000-000002",
      "20260501-110000-000003",
    ];

    using store = createRunStore({
      dbPath,
      now: () => currentTime,
      generateRunId: () => {
        const next = ids[seq] ?? "20260501-999999-ffffff";
        seq += 1;

        return next;
      },
    });

    const run1 = store.createRun(
      makeCreateRunInput({
        repo: "Acme/Hopper",
        pipelineName: "default",
        issue: makeIssueSnapshot({ number: 1 }),
      })
    );

    store.completeRun(run1.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 60_000,
    });

    const run2 = store.createRun(
      makeCreateRunInput({
        repo: "acme/hopper",
        pipelineName: "fast",
        issue: makeIssueSnapshot({ number: 2 }),
      })
    );

    currentTime = new Date("2026-05-01T11:00:00.000Z");

    const run3 = store.createRun(
      makeCreateRunInput({
        repo: "Other/Repo",
        pipelineName: "default",
        issue: makeIssueSnapshot({ number: 1 }),
      })
    );

    expect(store.listRuns().map((r) => r.id)).toEqual([
      run3.id,
      run2.id,
      run1.id,
    ]);
    expect(store.listRuns({ repo: "ACME/HOPPER" }).map((r) => r.id)).toEqual([
      run2.id,
      run1.id,
    ]);
    expect(store.listRuns({ status: "succeeded" }).map((r) => r.id)).toEqual([
      run1.id,
    ]);
    expect(store.listRuns({ issueNumber: 1 }).map((r) => r.id)).toEqual([
      run3.id,
      run1.id,
    ]);
    expect(store.listRuns({ pipelineName: "fast" }).map((r) => r.id)).toEqual([
      run2.id,
    ]);
    expect(store.listRuns({ limit: 2 }).map((r) => r.id)).toEqual([
      run3.id,
      run2.id,
    ]);

    const headersResult = store.getRunHeaders([
      run1.id,
      "missing-1",
      run3.id,
      run1.id,
    ]);

    expect(headersResult.found.map((r) => r.id)).toEqual([run1.id, run3.id]);
    expect(headersResult.missingIds).toEqual(["missing-1"]);
  });

  it("filters listRuns by flowId and trigger while preserving started_at DESC, id DESC order", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    let currentTime = new Date("2026-05-01T10:00:00.000Z");
    let seq = 0;

    const ids = [
      "20260501-100000-000001",
      "20260501-100000-000002",
      "20260501-110000-000003",
      "20260501-120000-000004",
    ];

    using store = createRunStore({
      dbPath,
      now: () => currentTime,
      generateRunId: () => {
        const next = ids[seq] ?? "20260501-999999-ffffff";
        seq += 1;

        return next;
      },
    });

    const issueRun = store.createRun(
      makeCreateRunInput({
        repo: "Acme/Hopper",
        trigger: "issue",
        issue: makeIssueSnapshot({ number: 1 }),
      })
    );

    const flowARun1 = store.createRun(
      makeFlowCreateRunInput("flow-20260501-100000-aaaaaa", {
        repo: "Acme/Hopper",
        issue: makeIssueSnapshot({ number: 2 }),
      })
    );

    currentTime = new Date("2026-05-01T11:00:00.000Z");

    const flowARun2 = store.createRun(
      makeFlowCreateRunInput("flow-20260501-100000-aaaaaa", {
        repo: "Other/Repo",
        issue: makeIssueSnapshot({ number: 3 }),
      })
    );

    currentTime = new Date("2026-05-01T12:00:00.000Z");

    const flowBRun = store.createRun(
      makeFlowCreateRunInput("flow-20260501-120000-bbbbbb", {
        repo: "Acme/Hopper",
        issue: makeIssueSnapshot({ number: 4 }),
      })
    );

    expect(
      store.listRuns({ flowId: "flow-20260501-100000-aaaaaa" }).map((r) => r.id)
    ).toEqual([flowARun2.id, flowARun1.id]);

    expect(
      store
        .listRuns({
          flowId: "flow-20260501-100000-aaaaaa",
          repo: "acme/hopper",
        })
        .map((r) => r.id)
    ).toEqual([flowARun1.id]);

    expect(store.listRuns({ trigger: "issue" }).map((r) => r.id)).toEqual([
      issueRun.id,
    ]);

    expect(store.listRuns({ trigger: "flow" }).map((r) => r.id)).toEqual([
      flowBRun.id,
      flowARun2.id,
      flowARun1.id,
    ]);

    expect(
      store
        .listRuns({
          flowId: "flow-20260501-100000-aaaaaa",
          trigger: "flow",
        })
        .map((r) => r.id)
    ).toEqual([flowARun2.id, flowARun1.id]);

    expect(
      store.listRuns({
        flowId: "flow-20260501-100000-aaaaaa",
        trigger: "issue",
      })
    ).toEqual([]);
  });

  it("deletes runs atomically with cascading run_steps and never performs partial deletes", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });
    const run1 = store.createRun(makeCreateRunInput());
    const run2 = store.createRun(makeCreateRunInput());
    store.upsertRunStep(run1.id, makePromptStepInput({ sequence: 1 }));
    store.upsertRunStep(run2.id, makePromptStepInput({ sequence: 1 }));

    const missingResult = store.deleteRuns([run1.id, "does-not-exist"]);
    expect(missingResult).toEqual({
      deleted: false,
      missingIds: ["does-not-exist"],
    });
    expect(store.getRun(run1.id)).not.toBeNull();
    expect(store.getRun(run2.id)).not.toBeNull();

    const deletedResult = store.deleteRuns([run1.id, run2.id, run1.id]);
    expect(deletedResult).toEqual({
      deleted: true,
      deletedCount: 2,
    });
    expect(store.listRuns()).toEqual([]);

    const inspectDb = new Database(dbPath, { readonly: true });

    try {
      const stepCount = inspectDb
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_steps")
        .get();

      expect(stepCount?.count).toBe(0);
    } finally {
      inspectDb.close();
    }
  });

  it("refuses newer schema user_version without wiping the database", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    const seedDb = new Database(dbPath, { create: true });
    seedDb.run("CREATE TABLE sentinel (val TEXT NOT NULL)");
    seedDb.run("INSERT INTO sentinel (val) VALUES ('keep-me')");
    seedDb.run("PRAGMA user_version = 99");
    seedDb.close();

    using store = createRunStore({ dbPath });

    expectRunStoreError(
      () => {
        store.listRuns();
      },
      "unsupported-schema-version",
      dbPath
    );

    const verifyDb = new Database(dbPath, { readonly: true });

    try {
      const row = verifyDb
        .query<{ val: string }, []>("SELECT val FROM sentinel")
        .get();

      expect(row?.val).toBe("keep-me");
    } finally {
      verifyDb.close();
    }
  });

  it("refuses corrupt database files without wiping or overwriting them", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    const corruptPayload = "not a sqlite database at all";
    await writeFile(dbPath, corruptPayload, "utf-8");

    using store = createRunStore({ dbPath });

    expectRunStoreError(
      () => {
        store.listRuns();
      },
      "corrupt-database",
      dbPath
    );

    expect(await readFile(dbPath, "utf-8")).toBe(corruptPayload);
  });

  it("throws invalid-record when persisted detail_json fails Zod validation", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });
    const run = store.createRun(makeCreateRunInput());
    store.upsertRunStep(run.id, makePromptStepInput({ sequence: 1 }));
    store.close();

    const rawDb = new Database(dbPath);
    rawDb.run(
      "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = 1",
      [JSON.stringify({ stepType: "prompt", broken: true }), run.id]
    );
    rawDb.close();

    expectRunStoreError(() => {
      store.getRun(run.id);
    }, "invalid-record");
  });

  it("rejects unknown keys in detail_json via strict Zod validation", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });
    const run = store.createRun(makeCreateRunInput());
    const step = makePromptStepInput({ sequence: 1 });
    store.upsertRunStep(run.id, step);
    store.close();

    const rawDb = new Database(dbPath);
    rawDb.run(
      "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = 1",
      [JSON.stringify({ ...step.detail, unexpectedKey: "nope" }), run.id]
    );
    rawDb.close();

    expectRunStoreError(() => {
      store.getRun(run.id);
    }, "invalid-record");
  });

  it("persists permission-denied failures with structured deniedActions and preserves v1 backwards compatibility for legacy rows omitting deniedActions", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });
    const run = store.createRun(makeCreateRunInput());

    store.upsertRunStep(
      run.id,
      makePromptStepInput({
        sequence: 1,
        stepName: "implement",
        status: "failed",
        detail: {
          stepType: "prompt",
          model: "claude-sonnet",
          permissions: "auto",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: null,
          response: null,
          stderr: null,
          humanWaitMs: 0,
          activeExecutionMs: 500,
          agentQuestions: [],
          failure: {
            kind: "permission-denied",
            message:
              '`agy` prompt turn denied actions under `permissions: "auto"`: command (Bash).',
            exitCode: 0,
            status: "SUCCESS",
            finishedReason: null,
            agyError: null,
            deniedActions: [
              {
                action: "command",
                display_name: "Bash",
                extraField: "preserved",
              },
            ],
            stdout: { text: "{}", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
          summarization: null,
        },
      })
    );

    store.upsertRunStep(
      run.id,
      makePromptStepInput({
        sequence: 2,
        stepName: "legacy-step",
        status: "failed",
      })
    );
    store.close();

    // Simulate a legacy v1 SQLite row whose serialized failure JSON omits `deniedActions`.
    const rawDb = new Database(dbPath);

    const legacyDetail = {
      stepType: "prompt",
      model: "claude-sonnet",
      permissions: "auto",
      promptSource: { source: "inline" },
      includedPreamble: true,
      conversationId: null,
      response: null,
      stderr: null,
      humanWaitMs: 0,
      activeExecutionMs: 500,
      agentQuestions: [],
      failure: {
        kind: "agy-error",
        message: "legacy failure without deniedActions key",
        exitCode: 1,
        status: "ERROR",
        finishedReason: null,
        agyError: null,
        stdout: { text: "", truncated: false, omittedChars: 0 },
        stderr: { text: "boom", truncated: false, omittedChars: 0 },
      },
      summarization: null,
    };

    rawDb.run(
      "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = 2",
      [JSON.stringify(legacyDetail), run.id]
    );

    const userVersion = rawDb
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get();

    rawDb.close();

    expect(userVersion?.user_version).toBe(3);

    const loaded = store.getRun(run.id);
    expect(loaded).not.toBeNull();

    const step1 = loaded?.steps[0];
    const step2 = loaded?.steps[1];

    expect(step1?.detail.stepType).toBe("prompt");

    if (step1?.detail.stepType === "prompt") {
      expect(step1.detail.failure?.kind).toBe("permission-denied");
      expect(step1.detail.failure?.deniedActions).toEqual([
        { action: "command", display_name: "Bash", extraField: "preserved" },
      ]);
    }

    expect(step2?.detail.stepType).toBe("prompt");

    if (step2?.detail.stepType === "prompt") {
      expect(step2.detail.failure?.kind).toBe("agy-error");
      expect(step2.detail.failure?.deniedActions).toEqual([]);
    }
  });

  it("persists slashCommands on prompt Steps and prompt Outcome Handlers without bumping user_version and defaults legacy rows omitting slashCommands to []", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });
    const run = store.createRun(makeCreateRunInput());

    store.upsertRunStep(
      run.id,
      makePromptStepInput({
        sequence: 1,
        stepName: "browser-verify",
        detail: {
          stepType: "prompt",
          model: "claude-sonnet",
          permissions: "auto",
          promptSource: { source: "inline" },
          slashCommands: ["/tdd", "/browser"],
          includedPreamble: true,
          conversationId: "conv-1",
          response: { text: "Verified", truncated: false, omittedChars: 0 },
          stderr: { text: "", truncated: false, omittedChars: 0 },
          humanWaitMs: 0,
          activeExecutionMs: 1200,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      })
    );

    store.upsertRunStep(run.id, {
      sequence: 2,
      stepName: "web-build",
      stepType: "command",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-05-01T12:00:02.000Z",
      finishedAt: "2026-05-01T12:00:04.000Z",
      durationMs: 2000,
      detail: {
        stepType: "command",
        maxRetries: 0,
        attempts: [
          {
            attempt: 1,
            maxAttempts: 1,
            command: "bun run build",
            startedAt: "2026-05-01T12:00:02.000Z",
            finishedAt: "2026-05-01T12:00:03.000Z",
            durationMs: 1000,
            outcome: {
              status: "succeeded",
              exitCode: 0,
              stdout: { text: "ok", truncated: false, omittedChars: 0 },
              stderr: { text: "", truncated: false, omittedChars: 0 },
            },
            outcomeHandler: {
              handlerAction: "prompt",
              branch: "onSuccess",
              model: "claude-sonnet",
              permissions: "auto",
              promptSource: { source: "inline" },
              slashCommands: ["/browser"],
              startedAt: "2026-05-01T12:00:03.000Z",
              finishedAt: "2026-05-01T12:00:04.000Z",
              durationMs: 1000,
              status: "succeeded",
              includedPreamble: false,
              conversationId: "conv-2",
              response: { text: "Checked", truncated: false, omittedChars: 0 },
              stderr: { text: "", truncated: false, omittedChars: 0 },
              humanWaitMs: 0,
              activeExecutionMs: 1000,
              agentQuestions: [],
              failure: null,
              nextAction: { action: "continue" },
            },
          },
        ],
        transition: { action: "continue", branch: "onSuccess" },
      },
    });

    // Seed two placeholder rows that we overwrite directly in SQLite with legacy JSON omitting `slashCommands`.
    store.upsertRunStep(
      run.id,
      makePromptStepInput({
        sequence: 3,
        stepName: "legacy-prompt",
      })
    );
    store.upsertRunStep(run.id, {
      sequence: 4,
      stepName: "legacy-command",
      stepType: "command",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-05-01T12:00:05.000Z",
      finishedAt: "2026-05-01T12:00:06.000Z",
      durationMs: 1000,
      detail: {
        stepType: "command",
        maxRetries: 0,
        attempts: [],
        transition: { action: "continue", branch: "onSuccess" },
      },
    });
    store.close();

    const rawDb = new Database(dbPath);

    const legacyPromptDetail = {
      stepType: "prompt",
      model: "claude-sonnet",
      permissions: "plan",
      promptSource: { source: "inline" },
      includedPreamble: true,
      conversationId: "conv-legacy",
      response: { text: "Legacy ok", truncated: false, omittedChars: 0 },
      stderr: { text: "", truncated: false, omittedChars: 0 },
      humanWaitMs: 0,
      activeExecutionMs: 500,
      agentQuestions: [],
      failure: null,
      summarization: null,
    };

    const legacyCommandDetail = {
      stepType: "command",
      maxRetries: 0,
      attempts: [
        {
          attempt: 1,
          maxAttempts: 1,
          command: "bun test",
          startedAt: "2026-05-01T12:00:05.000Z",
          finishedAt: "2026-05-01T12:00:05.500Z",
          durationMs: 500,
          outcome: {
            status: "succeeded",
            exitCode: 0,
            stdout: { text: "", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
          outcomeHandler: {
            handlerAction: "prompt",
            branch: "onFail",
            model: "claude-sonnet",
            permissions: "accept-edits",
            promptSource: { source: "inline" },
            slashCommands: [],
            startedAt: "2026-05-01T12:00:05.500Z",
            finishedAt: "2026-05-01T12:00:06.000Z",
            durationMs: 500,
            status: "succeeded",
            includedPreamble: false,
            conversationId: "conv-legacy-handler",
            response: { text: "Fixed", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
            humanWaitMs: 0,
            activeExecutionMs: 500,
            agentQuestions: [],
            failure: null,
            nextAction: { action: "continue" },
          },
        },
      ],
      transition: { action: "continue", branch: "onFail" },
    };

    rawDb.run(
      "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = 3",
      [JSON.stringify(legacyPromptDetail), run.id]
    );
    rawDb.run(
      "UPDATE run_steps SET detail_json = ? WHERE run_id = ? AND sequence = 4",
      [JSON.stringify(legacyCommandDetail), run.id]
    );

    const userVersion = rawDb
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get();

    rawDb.close();

    expect(userVersion?.user_version).toBe(3);

    const loaded = store.getRun(run.id);

    expect(loaded?.steps).toMatchObject([
      {
        sequence: 1,
        detail: {
          stepType: "prompt",
          slashCommands: ["/tdd", "/browser"],
        },
      },
      {
        sequence: 2,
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
        sequence: 3,
        detail: {
          stepType: "prompt",
          slashCommands: [],
        },
      },
      {
        sequence: 4,
        detail: {
          stepType: "command",
          attempts: [
            {
              outcomeHandler: {
                handlerAction: "prompt",
                slashCommands: [],
              },
            },
          ],
        },
      },
    ]);
  });

  it("validates all 5 strict RunAgentQuestionRound variants, extended failure kinds, and removes dead ACP durationSeconds/numTurns while keeping them on summarization", async () => {
    const baseQuestion = {
      prompt: "Which auth strategy?",
      selectionMode: "single" as const,
      options: ["JWT", "Session cookies"],
      allowOther: true,
    };

    const rounds: RunAgentQuestionRound[] = [
      {
        round: 1,
        askedAt: "2026-05-01T12:00:01.000Z",
        precedingContext: {
          text: "Reviewing auth options...",
          truncated: false,
          omittedChars: 0,
        },
        outcome: "waiting",
        questions: [{ ...baseQuestion, answer: { status: "unanswered" } }],
      },
      {
        round: 2,
        askedAt: "2026-05-01T12:00:02.000Z",
        resolvedAt: "2026-05-01T12:00:10.000Z",
        waitMs: 8000,
        precedingContext: null,
        outcome: "answered",
        questions: [
          {
            ...baseQuestion,
            answer: {
              status: "answered",
              selectedOptions: ["JWT"],
              otherText: null,
            },
          },
          {
            prompt: "Include rate limiting?",
            selectionMode: "multi",
            options: ["Per-IP", "Per-user"],
            allowOther: false,
            answer: { status: "skipped" },
          },
        ],
      },
      {
        round: 3,
        askedAt: "2026-05-01T12:00:12.000Z",
        resolvedAt: "2026-05-01T12:00:15.000Z",
        waitMs: 3000,
        precedingContext: null,
        outcome: "declined",
        questions: [{ ...baseQuestion, answer: { status: "skipped" } }],
      },
      {
        round: 4,
        askedAt: "2026-05-01T12:00:16.000Z",
        resolvedAt: "2026-05-01T12:00:16.050Z",
        precedingContext: null,
        outcome: "unattended-rejected",
        questions: [{ ...baseQuestion, answer: { status: "unanswered" } }],
      },
      {
        round: 5,
        askedAt: "2026-05-01T12:00:20.000Z",
        resolvedAt: "2026-05-01T12:00:25.000Z",
        waitMs: 5000,
        precedingContext: null,
        outcome: "interrupted",
        questions: [{ ...baseQuestion, answer: { status: "unanswered" } }],
      },
    ];

    for (const round of rounds) {
      expect(RunAgentQuestionRoundSchema.safeParse(round).success).toBe(true);
    }

    // Strict rejections across variants
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[0],
        resolvedAt: "2026-05-01T12:00:05.000Z",
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[0],
        waitMs: 1000,
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[0],
        questions: [{ ...baseQuestion, answer: { status: "skipped" } }],
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[1],
        questions: [{ ...baseQuestion, answer: { status: "unanswered" } }],
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[2],
        questions: [
          {
            ...baseQuestion,
            answer: {
              status: "answered",
              selectedOptions: ["JWT"],
              otherText: null,
            },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[3],
        waitMs: 0,
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[4],
        questions: [{ ...baseQuestion, answer: { status: "skipped" } }],
      }).success
    ).toBe(false);
    expect(
      RunAgentQuestionRoundSchema.safeParse({
        ...rounds[0],
        round: 0,
      }).success
    ).toBe(false);

    // Extended failure kinds
    for (const kind of ["unattended-agent-question", "timeout"] as const) {
      expect(
        RunPromptFailureSchema.safeParse({
          kind,
          message: `Failed with ${kind}`,
          exitCode: 1,
          status: null,
          finishedReason: "cancelled",
          agyError: null,
          deniedActions: [],
          stdout: { text: "", truncated: false, omittedChars: 0 },
          stderr: { text: "", truncated: false, omittedChars: 0 },
        }).success
      ).toBe(true);
    }

    // Dead print-mode fields rejected on prompt step and prompt outcome handler
    expect(
      RunStepDetailSchema.safeParse({
        stepType: "prompt",
        model: "claude-sonnet",
        permissions: "plan",
        promptSource: { source: "inline" },
        slashCommands: [],
        includedPreamble: true,
        conversationId: "conv-1",
        response: null,
        stderr: null,
        durationSeconds: 10,
        numTurns: 2,
        humanWaitMs: 0,
        activeExecutionMs: 10_000,
        agentQuestions: [],
        failure: null,
        summarization: null,
      }).success
    ).toBe(false);

    expect(
      RunOutcomeHandlerSchema.safeParse({
        handlerAction: "prompt",
        branch: "onFail",
        model: "claude-sonnet",
        permissions: "auto",
        promptSource: { source: "inline" },
        slashCommands: [],
        startedAt: "2026-05-01T12:00:00.000Z",
        finishedAt: "2026-05-01T12:00:05.000Z",
        durationMs: 5000,
        status: "succeeded",
        includedPreamble: false,
        conversationId: "conv-1",
        response: null,
        stderr: null,
        durationSeconds: 5,
        numTurns: 1,
        humanWaitMs: 0,
        activeExecutionMs: 5000,
        agentQuestions: [],
        failure: null,
        nextAction: null,
      }).success
    ).toBe(false);

    // Round-trip persistence with all 5 variants + summarization retaining durationSeconds/numTurns
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    using store = createRunStore({ dbPath });
    const run = store.createRun(makeCreateRunInput());

    store.upsertRunStep(
      run.id,
      makePromptStepInput({
        sequence: 1,
        durationMs: 24_000,
        detail: {
          stepType: "prompt",
          model: "claude-sonnet",
          permissions: "accept-edits",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-1",
          response: { text: "Done", truncated: false, omittedChars: 0 },
          stderr: { text: "", truncated: false, omittedChars: 0 },
          humanWaitMs: 16_000,
          activeExecutionMs: 8000,
          agentQuestions: rounds,
          failure: null,
          summarization: {
            status: "succeeded",
            model: "gemini-flash",
            startedAt: "2026-05-01T12:00:25.000Z",
            finishedAt: "2026-05-01T12:00:28.000Z",
            summary: { text: "Summary", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
            durationSeconds: 3,
            numTurns: 1,
          },
        },
      })
    );
    store.completeRun(run.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T12:00:28.000Z",
      durationMs: 28_000,
      humanWaitMs: 16_000,
    });

    const loaded = store.getRun(run.id);
    expect(loaded?.humanWaitMs).toBe(16_000);
    expect(loaded?.steps[0]?.detail.stepType).toBe("prompt");

    if (loaded?.steps[0]?.detail.stepType === "prompt") {
      expect(loaded.steps[0].detail.humanWaitMs).toBe(16_000);
      expect(loaded.steps[0].detail.activeExecutionMs).toBe(8000);
      expect(loaded.steps[0].detail.agentQuestions).toEqual(rounds);
      expect(loaded.steps[0].detail.summarization?.status).toBe("succeeded");

      if (loaded.steps[0].detail.summarization?.status === "succeeded") {
        expect(loaded.steps[0].detail.summarization.durationSeconds).toBe(3);
        expect(loaded.steps[0].detail.summarization.numTurns).toBe(1);
      }
    }

    // activeExecutionMs nullability invariant on prompt Outcome Handler and prompt Step
    expect(
      RunOutcomeHandlerSchema.safeParse({
        handlerAction: "prompt",
        branch: "onFail",
        model: "claude-sonnet",
        permissions: "auto",
        promptSource: { source: "inline" },
        slashCommands: [],
        startedAt: "2026-05-01T12:00:00.000Z",
        finishedAt: "2026-05-01T12:00:05.000Z",
        durationMs: 5000,
        status: "succeeded",
        includedPreamble: false,
        conversationId: "conv-1",
        response: null,
        stderr: null,
        humanWaitMs: 0,
        activeExecutionMs: null,
        agentQuestions: [],
        failure: null,
        nextAction: null,
      }).success
    ).toBe(false);

    expect(
      RunOutcomeHandlerSchema.safeParse({
        handlerAction: "prompt",
        branch: "onFail",
        model: "claude-sonnet",
        permissions: "auto",
        promptSource: { source: "inline" },
        slashCommands: [],
        startedAt: "2026-05-01T12:00:00.000Z",
        finishedAt: null,
        durationMs: null,
        status: "running",
        includedPreamble: null,
        conversationId: null,
        response: null,
        stderr: null,
        humanWaitMs: 0,
        activeExecutionMs: 1000,
        agentQuestions: [],
        failure: null,
        nextAction: null,
      }).success
    ).toBe(false);

    const invalidStepRun = store.createRun(makeCreateRunInput());
    store.upsertRunStep(
      invalidStepRun.id,
      makePromptStepInput({
        sequence: 1,
        status: "succeeded",
        detail: {
          stepType: "prompt",
          model: "claude-sonnet",
          permissions: "plan",
          promptSource: { source: "inline" },
          slashCommands: [],
          includedPreamble: true,
          conversationId: "conv-1",
          response: null,
          stderr: null,
          humanWaitMs: 0,
          activeExecutionMs: null,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      })
    );

    expectRunStoreError(() => {
      store.getRun(invalidStepRun.id);
    }, "invalid-record");
  });

  it("reports io-error when parent path is not writable", async () => {
    const dir = await createTempDir();
    const lockedDir = path.join(dir, "locked");
    await mkdir(lockedDir, { recursive: true });
    await chmod(lockedDir, 0o555);

    const dbPath = path.join(lockedDir, "sub", "runs.db");

    using store = createRunStore({ dbPath });

    try {
      expectRunStoreError(
        () => {
          store.createRun(makeCreateRunInput());
        },
        "io-error",
        dbPath
      );
    } finally {
      await chmod(lockedDir, 0o755);
    }
  });

  it("migrates legacy v1 runs.db missing human_wait_ms and upgrades legacy prompt step details to v2", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    seedLegacyV1Database(dbPath);

    using store = createRunStore({ dbPath });

    const created = store.createRun(
      makeFlowCreateRunInput("flow-20260501-120000-abcdef")
    );

    expect(created.humanWaitMs).toBe(0);

    store.setHumanWaitMs(created.id, 2500);
    store.completeRun(created.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T12:00:10.000Z",
      durationMs: 10_000,
      humanWaitMs: 2500,
    });

    const runs = store.listRuns({ repo: "acme/hopper" });
    expect(runs).toHaveLength(2);
    expect(
      runs.find((run) => run.id === "20260401-100000-aaaaaa")?.humanWaitMs
    ).toBe(0);
    expect(runs.find((run) => run.id === created.id)?.humanWaitMs).toBe(2500);

    const legacyLoaded = store.getRun("20260401-100000-aaaaaa");
    expect(legacyLoaded).not.toBeNull();
    expect(legacyLoaded?.humanWaitMs).toBe(0);
    expect(legacyLoaded?.steps).toHaveLength(3);

    expect(legacyLoaded?.steps[0]?.detail).toMatchObject({
      stepType: "prompt",
      humanWaitMs: 0,
      activeExecutionMs: 12_000,
      agentQuestions: [],
      summarization: {
        status: "succeeded",
        durationSeconds: 3,
        numTurns: 1,
      },
    });
    expect(legacyLoaded?.steps[1]?.detail).toMatchObject({
      stepType: "prompt",
      humanWaitMs: 0,
      activeExecutionMs: null,
      agentQuestions: [],
    });
    expect(legacyLoaded?.steps[2]?.detail).toMatchObject({
      stepType: "command",
      attempts: [
        {
          outcomeHandler: {
            handlerAction: "prompt",
            humanWaitMs: 0,
            activeExecutionMs: 4000,
            agentQuestions: [],
          },
        },
      ],
    });

    const inspectDb = new Database(dbPath, { readonly: true });

    try {
      const version = inspectDb
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get();

      expect(version?.user_version).toBe(3);
    } finally {
      inspectDb.close();
    }
  });

  it("migrates post-#157 v1 runs.db that already has human_wait_ms cleanly to v2", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    {
      using initialStore = createRunStore({ dbPath });
      const run = initialStore.createRun(makeCreateRunInput());
      initialStore.upsertRunStep(
        run.id,
        makePromptStepInput({
          sequence: 1,
          detail: {
            stepType: "prompt",
            model: "claude-sonnet",
            permissions: "plan",
            promptSource: { source: "inline" },
            slashCommands: [],
            includedPreamble: true,
            conversationId: "conv-modern",
            response: { text: "ok", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
            humanWaitMs: 3000,
            activeExecutionMs: 2000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        })
      );
      initialStore.completeRun(run.id, {
        status: "succeeded",
        finishedAt: "2026-05-01T12:00:05.000Z",
        durationMs: 5000,
        humanWaitMs: 3000,
      });
    }

    const rawDb = new Database(dbPath, { readwrite: true });

    try {
      rawDb.run("PRAGMA user_version = 1");
    } finally {
      rawDb.close();
    }

    using upgradedStore = createRunStore({ dbPath });
    const runs = upgradedStore.listRuns();
    expect(runs).toHaveLength(1);
    const [firstRun] = runs;
    expect(firstRun?.humanWaitMs).toBe(3000);

    const loaded = firstRun ? upgradedStore.getRun(firstRun.id) : null;
    expect(loaded?.steps[0]?.detail.stepType).toBe("prompt");

    if (loaded?.steps[0]?.detail.stepType === "prompt") {
      expect(loaded.steps[0].detail.humanWaitMs).toBe(3000);
      expect(loaded.steps[0].detail.activeExecutionMs).toBe(2000);
    }

    const inspectDb = new Database(dbPath, { readonly: true });

    try {
      const version = inspectDb
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get();

      expect(version?.user_version).toBe(3);
    } finally {
      inspectDb.close();
    }
  });

  it("wraps SQLite prepare errors in createRun as RunStoreError instead of throwing raw SQLiteError", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    const brokenDb = new Database(dbPath, { create: true, readwrite: true });

    try {
      brokenDb.run("CREATE TABLE runs (id TEXT PRIMARY KEY)");
      brokenDb.run("PRAGMA user_version = 3");
    } finally {
      brokenDb.close();
    }

    using store = createRunStore({ dbPath });

    expectRunStoreError(
      () => {
        store.createRun(makeCreateRunInput());
      },
      "io-error",
      dbPath
    );
  });

  it("migrates legacy v2 runs.db to v3 with nullable lineage and workspace columns while preserving project_root", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    const v2Db = new Database(dbPath, { create: true, readwrite: true });

    try {
      v2Db.run(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          repo_key TEXT NOT NULL,
          repo TEXT NOT NULL,
          project_root TEXT NOT NULL,
          pipeline_name TEXT NOT NULL,
          conversation TEXT NOT NULL CHECK (conversation IN ('isolated', 'shared')),
          shared_conversation_id TEXT,
          trigger TEXT NOT NULL CHECK (trigger IN ('issue', 'flow')),
          flow_id TEXT,
          issue_number INTEGER NOT NULL,
          issue_title TEXT NOT NULL,
          issue_url TEXT NOT NULL,
          issue_labels_json TEXT NOT NULL,
          issue_type TEXT,
          issue_parent_number INTEGER,
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          duration_ms INTEGER,
          human_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (human_wait_ms >= 0),
          failure_json TEXT
        )
      `);

      v2Db.run(`
        CREATE TABLE run_steps (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL,
          step_name TEXT NOT NULL,
          step_type TEXT NOT NULL CHECK (step_type IN ('prompt', 'command')),
          visit_number INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'interrupted')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          duration_ms INTEGER,
          detail_json TEXT NOT NULL,
          PRIMARY KEY (run_id, sequence)
        )
      `);

      v2Db.run(
        `
        INSERT INTO runs (
          id, repo_key, repo, project_root, pipeline_name, conversation,
          shared_conversation_id, trigger, flow_id, issue_number, issue_title,
          issue_url, issue_labels_json, issue_type, issue_parent_number,
          status, started_at, finished_at, duration_ms, human_wait_ms, failure_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          "20260501-120000-v2aaaa",
          "acme/hopper",
          "Acme/Hopper",
          "/tmp/main-repo",
          "implement",
          "shared",
          "conv-v2",
          "issue",
          null,
          42,
          "Legacy v2 run",
          "https://github.com/Acme/Hopper/issues/42",
          '["ready"]',
          "Feature",
          null,
          "failed",
          "2026-05-01T12:00:00.000Z",
          "2026-05-01T12:01:00.000Z",
          60_000,
          0,
          JSON.stringify({
            kind: "prompt-step-failed",
            stepName: "ship",
            message: "quota",
          }),
        ]
      );

      v2Db.run("PRAGMA user_version = 2");
    } finally {
      v2Db.close();
    }

    using store = createRunStore({ dbPath });
    const legacyRun = store.getRun("20260501-120000-v2aaaa");

    expect(legacyRun).not.toBeNull();
    expect(legacyRun?.projectRoot).toBe("/tmp/main-repo");
    expect(legacyRun?.resumedFromRunId).toBeNull();
    expect(legacyRun?.resumedFromStep).toBeNull();
    expect(legacyRun?.workspaceMode).toBeNull();
    expect(legacyRun?.worktreePath).toBeNull();
    expect(legacyRun?.baseBranch).toBeNull();

    const inspectDb = new Database(dbPath, { readonly: true });

    try {
      const version = inspectDb
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get();

      expect(version?.user_version).toBe(3);
    } finally {
      inspectDb.close();
    }
  });

  it("persists lineage and workspace metadata via createRun and setWorkspaceMetadata", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });

    const rootRun = store.createRun(
      makeCreateRunInput({
        projectRoot: "/tmp/main-checkout",
        workspace: { mode: "worktree" },
      })
    );

    expect(rootRun.projectRoot).toBe("/tmp/main-checkout");
    expect(rootRun.workspaceMode).toBe("worktree");
    expect(rootRun.worktreePath).toBeNull();
    expect(rootRun.baseBranch).toBeNull();

    store.setWorkspaceMetadata(rootRun.id, {
      workspaceMode: "worktree",
      worktreePath: "/tmp/state/worktrees/acme-hopper/issue-42-root",
      baseBranch: "main",
    });

    const reloadedRoot = store.getRun(rootRun.id);
    expect(reloadedRoot?.projectRoot).toBe("/tmp/main-checkout");
    expect(reloadedRoot?.workspaceMode).toBe("worktree");
    expect(reloadedRoot?.worktreePath).toBe(
      "/tmp/state/worktrees/acme-hopper/issue-42-root"
    );
    expect(reloadedRoot?.baseBranch).toBe("main");

    const resumedRun = store.createRun(
      makeCreateRunInput({
        projectRoot: "/tmp/main-checkout",
        resumedFrom: { runId: rootRun.id, stepName: "review" },
        workspace: {
          mode: "worktree",
          attached: {
            worktreePath: "/tmp/state/worktrees/acme-hopper/issue-42-root",
            baseBranch: "main",
          },
        },
      })
    );

    expect(resumedRun.resumedFromRunId).toBe(rootRun.id);
    expect(resumedRun.resumedFromStep).toBe("review");

    expectRunStoreError(
      () => {
        store.setWorkspaceMetadata("missing-run", {
          workspaceMode: "in-place",
        });
      },
      "run-not-found",
      dbPath
    );
  });

  it("finds the latest resumable Run for an issue and walks chained lineage safely", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    let seq = 0;

    using store = createRunStore({
      dbPath,
      generateRunId: () => {
        seq += 1;

        return `run-${seq}`;
      },
    });

    const run1 = store.createRun(
      makeCreateRunInput({ startedAt: "2026-05-01T10:00:00.000Z" })
    );

    store.completeRun(run1.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 60_000,
      failure: {
        kind: "prompt-step-failed",
        stepName: "step2",
        message: "boom",
      },
    });

    const run2 = store.createRun(
      makeCreateRunInput({
        startedAt: "2026-05-01T11:00:00.000Z",
        resumedFrom: { runId: run1.id, stepName: "step2" },
      })
    );

    store.completeRun(run2.id, {
      status: "interrupted",
      finishedAt: "2026-05-01T11:01:00.000Z",
      durationMs: 60_000,
    });

    // A newer running Run must not be auto-selected when statuses exclude "running".
    const run3 = store.createRun(
      makeCreateRunInput({
        startedAt: "2026-05-01T12:00:00.000Z",
        resumedFrom: { runId: run2.id, stepName: "step2" },
      })
    );

    const latestResumable = store.findLatestRunForIssue({
      repo: "acme/hopper",
      issueNumber: 42,
      statuses: ["failed", "interrupted"],
    });

    expect(latestResumable?.id).toBe(run2.id);

    const lineage = store.getRunLineage(run3.id);
    expect(lineage.map((r) => r.id)).toEqual([run1.id, run2.id, run3.id]);

    // Deleting the root ancestor still returns the remaining reachable chain cleanly.
    store.deleteRuns([run1.id]);
    const truncatedLineage = store.getRunLineage(run3.id);
    expect(truncatedLineage.map((r) => r.id)).toEqual([run2.id, run3.id]);

    expect(store.getRunLineage("does-not-exist")).toEqual([]);
  });

  it("lists Flow runs chronologically and finds the latest incomplete Flow for a repository", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");
    let seq = 0;

    using store = createRunStore({
      dbPath,
      generateRunId: () => {
        seq += 1;

        return `run-${String(seq).padStart(2, "0")}`;
      },
    });

    // Empty store returns null / [].
    expect(store.findLatestIncompleteFlowId("acme/hopper")).toBeNull();
    expect(store.listRunsForFlow("flow-missing")).toEqual([]);

    // Flow 1: issue #1 succeeded, issue #2 failed (incomplete).
    const f1r1 = store.createRun({
      ...makeCreateRunInput({
        startedAt: "2026-05-01T10:00:00.000Z",
        issue: {
          number: 1,
          title: "Issue 1",
          url: "https://github.com/acme/hopper/issues/1",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      }),
      trigger: "flow",
      flowId: "flow-1",
    });

    store.completeRun(f1r1.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T10:01:00.000Z",
      durationMs: 60_000,
    });

    const f1r2 = store.createRun({
      ...makeCreateRunInput({
        startedAt: "2026-05-01T10:02:00.000Z",
        issue: {
          number: 2,
          title: "Issue 2",
          url: "https://github.com/acme/hopper/issues/2",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      }),
      trigger: "flow",
      flowId: "flow-1",
    });

    store.completeRun(f1r2.id, {
      status: "failed",
      finishedAt: "2026-05-01T10:03:00.000Z",
      durationMs: 60_000,
      failure: {
        kind: "command-step-failed",
        stepName: "check",
        message: "boom",
      },
    });

    // Flow 2 (newer): issue #3 failed, then later succeeded in the same Flow (complete).
    const f2r1 = store.createRun({
      ...makeCreateRunInput({
        startedAt: "2026-05-01T11:00:00.000Z",
        issue: {
          number: 3,
          title: "Issue 3",
          url: "https://github.com/acme/hopper/issues/3",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      }),
      trigger: "flow",
      flowId: "flow-2",
    });

    store.completeRun(f2r1.id, {
      status: "failed",
      finishedAt: "2026-05-01T11:01:00.000Z",
      durationMs: 60_000,
      failure: {
        kind: "command-step-failed",
        stepName: "check",
        message: "transient",
      },
    });

    const f2r2 = store.createRun({
      ...makeCreateRunInput({
        startedAt: "2026-05-01T11:05:00.000Z",
        resumedFrom: { runId: f2r1.id, stepName: "check" },
        issue: {
          number: 3,
          title: "Issue 3",
          url: "https://github.com/acme/hopper/issues/3",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      }),
      trigger: "flow",
      flowId: "flow-2",
    });

    store.completeRun(f2r2.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T11:06:00.000Z",
      durationMs: 60_000,
    });

    // Flow 3 in a DIFFERENT repo (newest, failed) must not match acme/hopper.
    const f3r1 = store.createRun({
      ...makeCreateRunInput({
        repo: "other/repo",
        startedAt: "2026-05-01T12:00:00.000Z",
      }),
      trigger: "flow",
      flowId: "flow-other-repo",
    });

    store.completeRun(f3r1.id, {
      status: "interrupted",
      finishedAt: "2026-05-01T12:01:00.000Z",
      durationMs: 60_000,
    });

    // Standalone issue Run (no flowId) must be ignored.
    const standalone = store.createRun(
      makeCreateRunInput({
        trigger: "issue",
        startedAt: "2026-05-01T13:00:00.000Z",
      })
    );

    store.completeRun(standalone.id, {
      status: "failed",
      finishedAt: "2026-05-01T13:01:00.000Z",
      durationMs: 60_000,
      failure: {
        kind: "command-step-failed",
        stepName: "check",
        message: "boom",
      },
    });

    // listRunsForFlow returns runs in chronological order (ASC).
    expect(store.listRunsForFlow("flow-1").map((r) => r.id)).toEqual([
      f1r1.id,
      f1r2.id,
    ]);
    expect(store.listRunsForFlow("flow-2").map((r) => r.id)).toEqual([
      f2r1.id,
      f2r2.id,
    ]);

    // Flow 2 is resolved (succeeded), Flow 3 is another repo -> Flow 1 is latest incomplete.
    expect(store.findLatestIncompleteFlowId("ACME/HOPPER")).toBe("flow-1");
    expect(store.findLatestIncompleteFlowId("other/repo")).toBe(
      "flow-other-repo"
    );

    // Once Flow 1's issue #2 succeeds, acme/hopper has no incomplete Flows left.
    const f1r3 = store.createRun({
      ...makeCreateRunInput({
        startedAt: "2026-05-01T14:00:00.000Z",
        resumedFrom: { runId: f1r2.id, stepName: "check" },
        issue: {
          number: 2,
          title: "Issue 2",
          url: "https://github.com/acme/hopper/issues/2",
          labels: ["ready"],
          issueType: "Task",
          parentNumber: null,
        },
      }),
      trigger: "flow",
      flowId: "flow-1",
    });

    store.completeRun(f1r3.id, {
      status: "succeeded",
      finishedAt: "2026-05-01T14:01:00.000Z",
      durationMs: 60_000,
    });

    expect(store.findLatestIncompleteFlowId("acme/hopper")).toBeNull();
  });

  it("persists optional per-step conversation on prompt step details without bumping schema version and parses legacy rows omitting it", async () => {
    const dir = await createTempDir();
    const dbPath = path.join(dir, "runs.db");

    using store = createRunStore({ dbPath });

    const run = store.createRun(
      makeCreateRunInput({
        conversation: "shared",
        startedAt: "2026-05-01T15:00:00.000Z",
      })
    );

    store.upsertRunStep(run.id, {
      sequence: 1,
      stepName: "implement",
      stepType: "prompt",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-05-01T15:00:01.000Z",
      finishedAt: "2026-05-01T15:00:10.000Z",
      durationMs: 9000,
      detail: {
        stepType: "prompt",
        conversation: "shared",
        model: "gemini-4-neon-high",
        permissions: "auto",
        promptSource: { source: "inline" },
        slashCommands: [],
        includedPreamble: true,
        conversationId: "shared-conv-1",
        response: truncateHead("Implemented"),
        stderr: truncateTail(""),
        humanWaitMs: 0,
        activeExecutionMs: 9000,
        agentQuestions: [],
        failure: null,
        summarization: null,
      },
    });

    store.upsertRunStep(run.id, {
      sequence: 2,
      stepName: "ship",
      stepType: "prompt",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-05-01T15:00:11.000Z",
      finishedAt: "2026-05-01T15:00:20.000Z",
      durationMs: 9000,
      detail: {
        stepType: "prompt",
        conversation: "isolated",
        model: "gemini-4-carbon-low",
        permissions: "dangerously-skip",
        promptSource: { source: "inline" },
        slashCommands: [],
        includedPreamble: true,
        conversationId: "isolated-ship-conv",
        response: truncateHead("Shipped"),
        stderr: truncateTail(""),
        humanWaitMs: 0,
        activeExecutionMs: 9000,
        agentQuestions: [],
        failure: null,
        summarization: null,
      },
    });

    // Legacy row omitting conversation in detail_json
    store.upsertRunStep(run.id, {
      sequence: 3,
      stepName: "legacy-step",
      stepType: "prompt",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-05-01T15:00:21.000Z",
      finishedAt: "2026-05-01T15:00:25.000Z",
      durationMs: 4000,
      detail: {
        stepType: "prompt",
        model: "gemini-4-neon-high",
        permissions: "plan",
        promptSource: { source: "inline" },
        slashCommands: [],
        includedPreamble: false,
        conversationId: "shared-conv-1",
        response: truncateHead("Legacy"),
        stderr: truncateTail(""),
        humanWaitMs: 0,
        activeExecutionMs: 4000,
        agentQuestions: [],
        failure: null,
        summarization: null,
      },
    });

    const persisted = store.getRun(run.id);
    expect(persisted?.steps).toHaveLength(3);

    const [step1, step2, step3] = persisted?.steps ?? [];

    expect(step1?.detail.stepType).toBe("prompt");

    if (step1?.detail.stepType === "prompt") {
      expect(step1.detail.conversation).toBe("shared");
    }

    expect(step2?.detail.stepType).toBe("prompt");

    if (step2?.detail.stepType === "prompt") {
      expect(step2.detail.conversation).toBe("isolated");
    }

    expect(step3?.detail.stepType).toBe("prompt");

    if (step3?.detail.stepType === "prompt") {
      expect(step3.detail.conversation).toBeUndefined();
    }

    // Confirm SQLite user_version remains 3 (no schema bump)
    const db = new Database(dbPath, { readonly: true });

    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: 3,
      });
    } finally {
      db.close();
    }
  });
});

describe("generateFlowId", () => {
  it("formats UTC timestamp and 6-char hex suffix with flow- prefix", () => {
    const fixedDate = new Date("2026-05-09T07:08:09.000Z");
    const flowId = generateFlowId(fixedDate);

    expect(flowId).toMatch(/^flow-20260509-070809-[0-9a-f]{6}$/u);
  });

  it("generates distinct Flow IDs across calls with the same timestamp", () => {
    const fixedDate = new Date("2026-05-09T07:08:09.000Z");

    const generated = new Set(
      Array.from({ length: 32 }, () => generateFlowId(fixedDate))
    );

    expect(generated.size).toBeGreaterThan(1);
  });
});
