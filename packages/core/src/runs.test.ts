import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRunStore } from "./run-store.ts";
import { executeRunsDelete, executeRunsList, executeRunsShow } from "./runs.ts";
import type { RunsStructuredOutput } from "./runs.ts";

const hasAnsiEscape = (text: string): boolean => text.includes("\u001B[");

const noop = (): void => {
  // intentionally ignored in test
};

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
});
