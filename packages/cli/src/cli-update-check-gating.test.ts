import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { defineCommand, option } from "@bunli/core";
import type { StandardSchemaV1 } from "@bunli/core";

import { createRunExitCodeHandoff } from "../../core/src/run-orchestration.ts";
import { EXIT_CANCELLED, EXIT_TERMINATED } from "../../core/src/runtime.ts";
import { runPeriodicUpdateCheck } from "../../core/src/update-check.ts";
import { runHopperCli } from "./index.ts";

const readProcessExitCode = (): number | string | null | undefined =>
  process.exitCode;

const booleanFlagSchema: StandardSchemaV1<unknown, boolean> = {
  "~standard": {
    version: 1,
    vendor: "hopper-test",
    validate: (value) => ({ value: Boolean(value) }),
  },
};

const createStubCommands = () => [
  defineCommand({
    name: "upgrade",
    description: "Stub upgrade command",
    handler: () => {
      // No-op stub for CLI runner tests.
    },
  }),
  defineCommand({
    name: "uninstall",
    description: "Stub uninstall command",
    options: {
      yes: option(booleanFlagSchema, {
        short: "y",
        description: "Skip confirmation",
        argumentKind: "flag",
      }),
    },
    handler: () => {
      // No-op stub for CLI runner tests.
    },
  }),
];

const createStubRunsCommand = () =>
  defineCommand({
    name: "runs",
    description: "Stub runs command",
    handler: () => {
      // Successful exit-0 command.
    },
  });

const withTempUpdateCache = async (
  latestVersion: string | undefined,
  run: (cachePath: string) => Promise<void>
): Promise<void> => {
  const tempDir = mkdtempSync(
    path.join(os.tmpdir(), "hopper-cli-update-gate-")
  );

  const cachePath = path.join(tempDir, "update-check.json");

  if (latestVersion !== undefined) {
    writeFileSync(
      cachePath,
      JSON.stringify({
        lastCheckedAt: new Date().toISOString(),
        latestVersion,
      }),
      "utf-8"
    );
  }

  try {
    await run(cachePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
};

describe("CLI command tracking and update-check gating", () => {
  let previousExitCode: number | string | null | undefined;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = previousExitCode ?? 0;
  });

  describe("global flags before upgrade and uninstall", () => {
    const cases: readonly {
      label: string;
      argv: string[];
      expected: string;
    }[] = [
      {
        label: "space-separated --format before uninstall",
        argv: ["--format", "toon", "uninstall", "-y"],
        expected: "uninstall",
      },
      {
        label: "equals-delimited --format= before uninstall",
        argv: ["--format=toon", "uninstall", "-y"],
        expected: "uninstall",
      },
      {
        label: "space-separated --image-mode before uninstall",
        argv: ["--image-mode", "off", "uninstall", "-y"],
        expected: "uninstall",
      },
      {
        label: "equals-delimited --image-mode= before uninstall",
        argv: ["--image-mode=off", "uninstall", "-y"],
        expected: "uninstall",
      },
      {
        label: "space-separated --format before upgrade",
        argv: ["--format", "toon", "upgrade"],
        expected: "upgrade",
      },
      {
        label: "space-separated --image-mode before upgrade",
        argv: ["--image-mode", "off", "upgrade"],
        expected: "upgrade",
      },
      {
        label: "combined global flags before upgrade",
        argv: ["--image-mode", "off", "--format", "toon", "upgrade"],
        expected: "upgrade",
      },
      {
        label: "combined equals-delimited global flags before uninstall",
        argv: ["--image-mode=off", "--format=toon", "uninstall", "-y"],
        expected: "uninstall",
      },
    ];

    it.each(cases)(
      'resolves canonical "$expected" and suppresses update check for $label',
      async (testCase) => {
        await withTempUpdateCache(undefined, async (cachePath) => {
          const observedCommandNames: string[] = [];
          const stderrChunks: string[] = [];
          let spawnCount = 0;

          const exitCode = await runHopperCli({
            argv: testCase.argv,
            version: "0.5.0",
            commands: createStubCommands(),
            runUpdateCheck: ({ currentVersion, commandName }) => {
              observedCommandNames.push(commandName);

              return runPeriodicUpdateCheck({
                currentVersion,
                commandName,
                isStandalone: true,
                stderrIsTTY: true,
                env: {},
                cachePath,
                spawnBackgroundRefresh: () => {
                  spawnCount += 1;
                },
              });
            },
            writeStderr: (chunk) => {
              stderrChunks.push(chunk);
            },
          });

          expect(exitCode).toBe(0);
          expect(observedCommandNames).toEqual([testCase.expected]);
          expect(spawnCount).toBe(0);
          expect(stderrChunks).toEqual([]);
        });
      }
    );
  });

  describe("non-command invocations", () => {
    const cases: readonly { label: string; argv: string[] }[] = [
      { label: "--help", argv: ["--help"] },
      { label: "-h", argv: ["-h"] },
      { label: "--version", argv: ["--version"] },
      { label: "-v", argv: ["-v"] },
      { label: "--llms", argv: ["--llms"] },
      { label: "--llms-full", argv: ["--llms-full"] },
      { label: "bare invocation", argv: [] },
      { label: "subcommand --help", argv: ["uninstall", "--help"] },
    ];

    it.each(cases)(
      "skips the periodic update check for $label",
      async (testCase) => {
        const stdoutSpy = spyOn(process.stdout, "write").mockReturnValue(true);

        const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {
          // Silence help output during test.
        });

        let updateCheckCalls = 0;

        try {
          const exitCode = await runHopperCli({
            argv: testCase.argv,
            version: "0.5.0",
            commands: createStubCommands(),
            runUpdateCheck: () => {
              updateCheckCalls += 1;

              return { notice: "Update available", refreshed: true };
            },
          });

          expect(exitCode).toBe(0);
          expect(updateCheckCalls).toBe(0);
        } finally {
          stdoutSpy.mockRestore();
          consoleLogSpy.mockRestore();
        }
      }
    );
  });

  describe("non-zero and interrupted exit codes", () => {
    it("skips the periodic update check when a command sets process.exitCode to 1", async () => {
      let updateCheckCalls = 0;

      const exitCode = await runHopperCli({
        argv: ["issue"],
        version: "0.5.0",
        commands: [
          defineCommand({
            name: "issue",
            description: "Failing issue command",
            handler: () => {
              process.exitCode = 1;
            },
          }),
        ],
        runUpdateCheck: () => {
          updateCheckCalls += 1;

          return { notice: "Update available", refreshed: true };
        },
      });

      expect(exitCode).toBe(1);
      expect(readProcessExitCode()).toBe(1);
      expect(updateCheckCalls).toBe(0);
    });

    const interruptCases: readonly {
      label: string;
      commandName: string;
      expectedCode: number;
    }[] = [
      { label: "SIGINT", commandName: "issue", expectedCode: EXIT_CANCELLED },
      { label: "SIGTERM", commandName: "flow", expectedCode: EXIT_TERMINATED },
    ];

    it.each(interruptCases)(
      "skips the periodic update check and preserves exit code $expectedCode when interrupted by $label",
      async (testCase) => {
        const handoff = createRunExitCodeHandoff();
        let updateCheckCalls = 0;

        const exitCode = await runHopperCli({
          argv: [testCase.commandName],
          version: "0.5.0",
          exitCodeHandoff: handoff,
          commands: [
            defineCommand({
              name: testCase.commandName,
              description: `Interrupted ${testCase.commandName} command`,
              handler: () => {
                handoff.record(testCase.expectedCode);
                process.exitCode = 0;
              },
            }),
          ],
          runUpdateCheck: () => {
            updateCheckCalls += 1;

            return { notice: "Update available", refreshed: true };
          },
        });

        expect(exitCode).toBe(testCase.expectedCode);
        expect(readProcessExitCode()).toBe(testCase.expectedCode);
        expect(updateCheckCalls).toBe(0);
      }
    );
  });

  describe("successful exit-0 commands", () => {
    const noticeCases: readonly { label: string; argv: string[] }[] = [
      { label: "default invocation", argv: ["runs"] },
      { label: "explicit --format json", argv: ["--format", "json", "runs"] },
    ];

    it.each(noticeCases)(
      "runs the periodic update check with canonical command name and writes stderr notice for $label",
      async (testCase) => {
        await withTempUpdateCache("0.9.0", async (cachePath) => {
          const observedCalls: {
            currentVersion: string;
            commandName: string;
          }[] = [];

          const stderrChunks: string[] = [];

          const exitCode = await runHopperCli({
            argv: testCase.argv,
            version: "0.5.0",
            commands: [createStubRunsCommand()],
            runUpdateCheck: ({ currentVersion, commandName }) => {
              observedCalls.push({ currentVersion, commandName });

              return runPeriodicUpdateCheck({
                currentVersion,
                commandName,
                isStandalone: true,
                stderrIsTTY: true,
                env: {},
                cachePath,
                spawnBackgroundRefresh: () => {
                  // No-op in test.
                },
              });
            },
            writeStderr: (chunk) => {
              stderrChunks.push(chunk);
            },
          });

          expect(exitCode).toBe(0);
          expect(observedCalls).toEqual([
            { currentVersion: "0.5.0", commandName: "runs" },
          ]);
          expect(stderrChunks).toEqual([
            "Update available: 0.5.0 → 0.9.0. Run `hopper upgrade` to update.\n",
          ]);
        });
      }
    );

    const suppressionCases: readonly {
      label: string;
      isStandalone: boolean;
      stderrIsTTY: boolean;
      env: NodeJS.ProcessEnv;
    }[] = [
      {
        label: "non-standalone install",
        isStandalone: false,
        stderrIsTTY: true,
        env: {},
      },
      {
        label: "non-TTY stderr",
        isStandalone: true,
        stderrIsTTY: false,
        env: {},
      },
      {
        label: "CI environment",
        isStandalone: true,
        stderrIsTTY: true,
        env: { CI: "true" },
      },
      {
        label: "HOPPER_NO_UPDATE_CHECK",
        isStandalone: true,
        stderrIsTTY: true,
        env: { HOPPER_NO_UPDATE_CHECK: "1" },
      },
    ];

    it.each(suppressionCases)(
      "preserves existing suppression rule for $label",
      async (suppressionCase) => {
        await withTempUpdateCache("0.9.0", async (cachePath) => {
          const stderrChunks: string[] = [];
          let spawnCount = 0;

          const exitCode = await runHopperCli({
            argv: ["runs"],
            version: "0.5.0",
            commands: [createStubRunsCommand()],
            runUpdateCheck: ({ currentVersion, commandName }) =>
              runPeriodicUpdateCheck({
                currentVersion,
                commandName,
                isStandalone: suppressionCase.isStandalone,
                stderrIsTTY: suppressionCase.stderrIsTTY,
                env: suppressionCase.env,
                cachePath,
                spawnBackgroundRefresh: () => {
                  spawnCount += 1;
                },
              }),
            writeStderr: (chunk) => {
              stderrChunks.push(chunk);
            },
          });

          expect(exitCode).toBe(0);
          expect(spawnCount).toBe(0);
          expect(stderrChunks).toEqual([]);
        });
      }
    );
  });
});
