import { describe, expect, it } from "bun:test";
import path from "node:path";

import { createCLI, defineCommand } from "@bunli/core";

import { createRunExitCodeHandoff } from "../../core/src/run-orchestration.ts";
import { EXIT_CANCELLED, EXIT_TERMINATED } from "../../core/src/runtime.ts";
import { runCliWithExitCodePreservation } from "./index.ts";

const CLI_ENTRYPOINT = path.resolve(import.meta.dir, "index.ts");

const runCliHelp = async (args: readonly string[]) => {
  const proc = Bun.spawn(["bun", "--no-env-file", CLI_ENTRYPOINT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOPPER_NO_UPDATE_CHECK: "1",
    },
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { stdout, stderr, exitCode };
};

const ESCAPED_NEWLINE_PATTERN = /\\n/gu;
const WHITESPACE_PATTERN = /\s+/gu;

const normalizeHelpOutput = (text: string): string =>
  text.replace(ESCAPED_NEWLINE_PATTERN, " ").replace(WHITESPACE_PATTERN, " ");

describe("CLI --help prose updates", () => {
  it("documents hopper issue --yes without adding any new flags", async () => {
    const result = await runCliHelp(["issue", "--help"]);
    const normalized = normalizeHelpOutput(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(normalized).toContain(
      "Proceed without prompting when an issue is closed or excluded by the Flow Filter (does not suppress mid-step Agent Questions)"
    );
    expect(normalized).toContain("--pipeline");
    expect(normalized).toContain("--yes");
    expect(normalized).toContain("--resume");
    expect(normalized).toContain("--run");
    expect(normalized).toContain("--from-step");
    expect(normalized).toContain("--in-place");
    expect(normalized).toContain("--keep-worktree");
    expect(normalized).not.toContain("--interactive");
    expect(normalized).not.toContain("--unattended");
  });

  it("documents hopper flow as unattended for mid-step Agent Questions without adding any new flags", async () => {
    const result = await runCliHelp(["flow", "--help"]);
    const normalized = normalizeHelpOutput(result.stdout);

    expect(result.exitCode).toBe(0);
    expect(normalized).toContain(
      "Run a Hopper Pipeline sequentially across eligible open GitHub issues (unattended for mid-step Agent Questions)"
    );
    expect(normalized).toContain(
      "Skip the interactive confirmation prompt (required in non-interactive mode)"
    );
    expect(normalized).toContain("--resume");
    expect(normalized).toContain("--flow");
    expect(normalized).toContain("--run");
    expect(normalized).toContain("--from-step");
    expect(normalized).toContain("--in-place");
    expect(normalized).toContain("--keep-worktree");
    expect(normalized).not.toContain("--interactive");
    expect(normalized).not.toContain("--unattended");
  });
});

const runSimulatedInterruptCli = async (
  expectedCode: number
): Promise<number | string | undefined> => {
  const previousExitCode = process.exitCode;
  const handoff = createRunExitCodeHandoff();

  try {
    const cli = await createCLI({
      name: "hopper-test",
      version: "0.0.0",
      description: "Exit code preservation test",
      plugins: [],
    });

    cli.command(
      defineCommand({
        name: "simulate-interrupt",
        description: "Simulates an interrupted Run",
        handler: () => {
          handoff.record(expectedCode);
          // Simulate @bunli/core's interruptController resetting exitCode to 0 before cli.run() resolves.
          process.exitCode = 0;
        },
      })
    );

    process.exitCode = 0;

    await runCliWithExitCodePreservation(handoff, async () => {
      await cli.run(["simulate-interrupt"]);
    });

    return process.exitCode;
  } finally {
    process.exitCode = previousExitCode ?? 0;
  }
};

describe("CLI interrupted exit-code preservation", () => {
  it("re-applies 130 (SIGINT/cancel) after cli.run() even if process.exitCode is reset to 0", async () => {
    expect(await runSimulatedInterruptCli(EXIT_CANCELLED)).toBe(130);
  });

  it("re-applies 143 (SIGTERM) after cli.run() even if process.exitCode is reset to 0", async () => {
    expect(await runSimulatedInterruptCli(EXIT_TERMINATED)).toBe(143);
  });
});
