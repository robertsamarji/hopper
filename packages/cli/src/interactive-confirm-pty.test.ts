import { describe, expect, test } from "bun:test";

import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import { HIDE_CURSOR, SHOW_CURSOR } from "../../core/src/raw-tty-session.ts";
import { createRunStore } from "../../core/src/run-store.ts";
import {
  buildIsolatedCliEnv,
  createFakeGhStub,
  createTempGitProject,
  DEFAULT_E2E_FLOW_FILTER,
  spawnHopperInPty,
} from "./testing/pty-e2e-harness.ts";
import type { PtySessionResult } from "./testing/pty-e2e-harness.ts";

const SCREEN_CLEAR_SEQUENCE = "\u001B[H\u001B[J";

const makeFlowConfig = (): HopperConfig => ({
  version: 1,
  defaultPipeline: "work",
  workspace: { mode: "in-place" },
  flow: DEFAULT_E2E_FLOW_FILTER,
  pipelines: {
    work: {
      conversation: "isolated",
      steps: [
        {
          name: "check",
          type: "command",
          command: "echo confirm-e2e-check",
          timeoutSeconds: 30,
          addToContext: { mode: "none" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
  },
});

const assertNoScreenClearAndRestoredTerminal = (
  result: PtySessionResult
): void => {
  expect(result.rawOutput).not.toContain(SCREEN_CLEAR_SEQUENCE);
  expect(result.rawOutput).toContain(HIDE_CURSOR);

  const lastHide = result.rawOutput.lastIndexOf(HIDE_CURSOR);
  const lastShow = result.rawOutput.lastIndexOf(SHOW_CURSOR);
  expect(lastShow).toBeGreaterThan(lastHide);
  expect(result.localFlags).toBe(result.initialLocalFlags);
};

const runInteractiveFlowConfirmInPty = async (
  prefix: string,
  inputKey: string
): Promise<PtySessionResult> => {
  const project = createTempGitProject(makeFlowConfig(), prefix);

  const gh = createFakeGhStub([
    {
      number: 101,
      title: "Interactive confirm flow issue",
      labels: ["ready-for-agent"],
    },
  ]);

  const env = buildIsolatedCliEnv({
    prependPathDirs: [gh.binDir],
    xdgStateHome: project.xdgStateHome,
    xdgConfigHome: project.xdgConfigHome,
    homeDir: project.homeDir,
  });

  const pty = spawnHopperInPty({
    args: ["flow"],
    cwd: project.projectDir,
    env,
  });

  try {
    await pty.waitForOutput("(y/N)");
    pty.write(inputKey);

    return await pty.waitForExit();
  } finally {
    pty.close();
    gh.cleanup();
    project.cleanup();
  }
};

const runInteractiveRunsDeleteInPty = async (
  prefix: string,
  inputKey: string
): Promise<{
  result: PtySessionResult;
  runId: string;
  stillExists: boolean;
}> => {
  const project = createTempGitProject(makeFlowConfig(), prefix);
  const seedStore = createRunStore({ dbPath: project.runsDbPath });
  let runId: string;

  try {
    const created = seedStore.createRun({
      repo: "acme/hopper",
      projectRoot: project.projectDir,
      pipelineName: "work",
      conversation: "isolated",
      trigger: "issue",
      startedAt: "2026-12-29T09:00:00.000Z",
      issue: {
        number: 42,
        title: "Recorded run to delete",
        url: "https://github.com/acme/hopper/issues/42",
        labels: ["ready-for-agent"],
        issueType: "Task",
        parentNumber: null,
      },
    });

    seedStore.completeRun(created.id, {
      status: "succeeded",
      finishedAt: "2026-12-29T09:01:00.000Z",
      durationMs: 60_000,
    });
    runId = created.id;
  } finally {
    seedStore.close();
  }

  const env = buildIsolatedCliEnv({
    xdgStateHome: project.xdgStateHome,
    xdgConfigHome: project.xdgConfigHome,
    homeDir: project.homeDir,
  });

  const pty = spawnHopperInPty({
    args: ["runs", "delete", runId],
    cwd: project.projectDir,
    env,
  });

  try {
    await pty.waitForOutput("Delete 1 run? (y/N)");
    pty.write(inputKey);

    const result = await pty.waitForExit();
    const verifyStore = createRunStore({ dbPath: project.runsDbPath });

    try {
      const stillExists = verifyStore.getRun(runId) !== null;

      return { result, runId, stillExists };
    } finally {
      verifyStore.close();
    }
  } finally {
    pty.close();
    project.cleanup();
  }
};

describe.skipIf(process.platform === "win32")(
  "interactive confirm prompts POSIX PTY regression",
  () => {
    test("hopper flow decline via 'n' preserves output with no screen clear and exits 0", async () => {
      const result = await runInteractiveFlowConfirmInPty(
        "hopper-flow-confirm-decline-",
        "n"
      );

      expect(result.exitCode).toBe(0);
      expect(result.strippedOutput).toContain(
        "#101  Interactive confirm flow issue"
      );
      expect(result.strippedOutput).toContain("No");
      expect(result.strippedOutput).toContain("Flow cancelled.");
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("hopper flow cancel via Ctrl+C preserves preview with no screen clear and exits 130", async () => {
      const result = await runInteractiveFlowConfirmInPty(
        "hopper-flow-confirm-ctrlc-",
        "\u0003"
      );

      expect(result.exitCode).toBe(130);
      expect(result.strippedOutput).toContain(
        "#101  Interactive confirm flow issue"
      );
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("hopper flow cancel via Escape preserves preview with no screen clear and exits 130", async () => {
      const result = await runInteractiveFlowConfirmInPty(
        "hopper-flow-confirm-esc-",
        "\u001B"
      );

      expect(result.exitCode).toBe(130);
      expect(result.strippedOutput).toContain(
        "#101  Interactive confirm flow issue"
      );
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("hopper runs delete confirm via 'y' deletes run with no screen clear and exits 0", async () => {
      const { result, runId, stillExists } =
        await runInteractiveRunsDeleteInPty("hopper-runs-delete-confirm-", "y");

      expect(result.exitCode).toBe(0);
      expect(stillExists).toBe(false);
      expect(result.strippedOutput).toContain("? Delete 1 run? Yes");
      expect(result.strippedOutput).toContain(`Deleted 1 run: ${runId}`);
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("hopper runs delete decline via 'n' keeps run with no screen clear and exits 0", async () => {
      const { result, stillExists } = await runInteractiveRunsDeleteInPty(
        "hopper-runs-delete-decline-",
        "n"
      );

      expect(result.exitCode).toBe(0);
      expect(stillExists).toBe(true);
      expect(result.strippedOutput).toContain("? Delete 1 run? No");
      expect(result.strippedOutput).toContain("Deletion cancelled.");
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("hopper runs delete cancel via Ctrl+C keeps run, prints Deletion cancelled., emits no screen clear, and exits 130", async () => {
      const { result, stillExists } = await runInteractiveRunsDeleteInPty(
        "hopper-runs-delete-ctrlc-",
        "\u0003"
      );

      expect(result.exitCode).toBe(130);
      expect(stillExists).toBe(true);
      expect(result.strippedOutput).toContain("Deletion cancelled.");
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("hopper runs delete cancel via Escape keeps run, prints Deletion cancelled., emits no screen clear, and exits 130", async () => {
      const { result, stillExists } = await runInteractiveRunsDeleteInPty(
        "hopper-runs-delete-esc-",
        "\u001B"
      );

      expect(result.exitCode).toBe(130);
      expect(stillExists).toBe(true);
      expect(result.strippedOutput).toContain("Deletion cancelled.");
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);
  }
);
