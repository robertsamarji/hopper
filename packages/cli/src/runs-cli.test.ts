import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRunStore } from "@hopper/core";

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
});
