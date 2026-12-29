import { describe, expect, test } from "bun:test";

import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import {
  buildIsolatedCliEnv,
  createFakeGhStub,
  createTempGitProject,
  DEFAULT_E2E_FLOW_FILTER,
  spawnHopperInPty,
} from "./testing/pty-e2e-harness.ts";
import type {
  FakeGhIssueFixture,
  FakeGhStubOptions,
  PtySessionResult,
} from "./testing/pty-e2e-harness.ts";

const SCREEN_CLEAR_SEQUENCE = "\u001B[H\u001B[J";
const CLEAR_LINE_SEQUENCE = "\r\u001B[2K";
const HIDE_CURSOR = "\u001B[?25l";
const SHOW_CURSOR = "\u001B[?25h";

const makeDryRunConfig = (): HopperConfig => ({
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
          command: "echo dry-run-check",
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
  expect(result.rawOutput).toContain(CLEAR_LINE_SEQUENCE);
  expect(result.rawOutput).toContain(HIDE_CURSOR);

  const lastHide = result.rawOutput.lastIndexOf(HIDE_CURSOR);
  const lastShow = result.rawOutput.lastIndexOf(SHOW_CURSOR);
  expect(lastShow).toBeGreaterThan(lastHide);
  expect(result.localFlags).toBe(result.initialLocalFlags);
};

const runFlowDryRunInPty = async (options: {
  prefix: string;
  issues: readonly FakeGhIssueFixture[];
  ghOptions?: FakeGhStubOptions;
}): Promise<PtySessionResult> => {
  const project = createTempGitProject(makeDryRunConfig(), options.prefix);

  const gh = createFakeGhStub(options.issues, {
    delayMs: 120,
    ...options.ghOptions,
  });

  const env = buildIsolatedCliEnv({
    prependPathDirs: [gh.binDir],
    xdgStateHome: project.xdgStateHome,
    xdgConfigHome: project.xdgConfigHome,
    homeDir: project.homeDir,
  });

  const pty = spawnHopperInPty({
    args: ["flow", "--dry-run"],
    cwd: project.projectDir,
    env,
  });

  try {
    return await pty.waitForExit();
  } finally {
    pty.close();
    gh.cleanup();
    project.cleanup();
  }
};

describe.skipIf(process.platform === "win32")(
  "hopper flow --dry-run POSIX PTY regression",
  () => {
    test("preserves eligible issues Flow Filter report without clearing the screen", async () => {
      const result = await runFlowDryRunInPty({
        prefix: "hopper-flow-dry-run-eligible-",
        issues: [
          {
            number: 101,
            title: "Ship native inline TTY spinner",
            labels: ["ready-for-agent"],
          },
          {
            number: 102,
            title: "Blocked follow-up issue",
            labels: ["ready-for-agent", "blocked"],
          },
        ],
      });

      expect(result.exitCode).toBe(0);
      expect(result.strippedOutput).toContain(
        "#101  Ship native inline TTY spinner"
      );
      expect(result.strippedOutput).toContain("Dry run");
      expect(result.strippedOutput).toContain("Excluded:");
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("preserves empty-queue notice without clearing the screen", async () => {
      const result = await runFlowDryRunInPty({
        prefix: "hopper-flow-dry-run-empty-",
        issues: [
          {
            number: 201,
            title: "Excluded epic issue",
            labels: ["ready-for-agent"],
            issueType: "Epic",
          },
        ],
      });

      expect(result.exitCode).toBe(0);
      expect(result.strippedOutput).toContain(
        "No eligible issues found in acme/hopper"
      );
      expect(result.strippedOutput).toContain("Excluded:");
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);

    test("preserves GitHub fetch failure message without clearing the screen", async () => {
      const result = await runFlowDryRunInPty({
        prefix: "hopper-flow-dry-run-error-",
        issues: [],
        ghOptions: {
          failFetchOpenIssuesMessage:
            "gh: simulated network failure while fetching open issues",
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.strippedOutput).toContain(
        "simulated network failure while fetching open issues"
      );
      assertNoScreenClearAndRestoredTerminal(result);
    }, 20_000);
  }
);
