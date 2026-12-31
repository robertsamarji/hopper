#!/usr/bin/env -S bun --no-env-file
import { createCLI } from "@bunli/core";
import type { CLI } from "@bunli/core";
import { createPlugin } from "@bunli/core/plugin";
import {
  createFlowCommand,
  createIssueCommand,
  createRunExitCodeHandoff,
  createUpgradeCommand,
  HOPPER_CLI_NAME,
  initCommand,
  INTERNAL_UPDATE_CHECK_ENV,
  refreshUpdateCheckCache,
  runPeriodicUpdateCheck,
  setupCommand,
  uninstallCommand,
} from "@hopper/core";
import type { RunExitCodeHandoff } from "@hopper/core";

import pkg from "../package.json" with { type: "json" };
import { interactiveRunsCommand } from "./commands/runs.tsx";

export type CliCommand = Parameters<CLI["command"]>[0];

export type PeriodicUpdateCheckRunner = (options: {
  currentVersion: string;
  commandName: string;
}) => {
  notice: string | null;
  refreshed: boolean;
};

export interface RunHopperCliOptions {
  argv?: string[];
  version?: string;
  exitCodeHandoff?: RunExitCodeHandoff;
  commands?: readonly CliCommand[];
  runUpdateCheck?: PeriodicUpdateCheckRunner;
  writeStderr?: (chunk: string) => void;
}

const createDefaultCommands = (
  exitCodeHandoff: RunExitCodeHandoff,
  version: string
): readonly CliCommand[] => [
  setupCommand,
  initCommand,
  createIssueCommand(exitCodeHandoff),
  createFlowCommand(exitCodeHandoff),
  interactiveRunsCommand,
  createUpgradeCommand(version),
  uninstallCommand,
];

const resolveExitCode = (
  exitCode: number | string | null | undefined
): number => {
  if (exitCode === undefined || exitCode === null) {
    return 0;
  }

  const numeric = Number(exitCode);

  return Number.isNaN(numeric) ? 1 : numeric;
};

export const runCliWithExitCodePreservation = async (
  handoff: RunExitCodeHandoff,
  run: () => Promise<void>
): Promise<void> => {
  handoff.reset();

  try {
    await run();
  } catch (error) {
    const interruptedExitCode = handoff.consume();

    if (interruptedExitCode !== null) {
      process.exitCode = interruptedExitCode;

      return;
    }

    throw error;
  }

  const interruptedExitCode = handoff.consume();

  if (interruptedExitCode !== null) {
    process.exitCode = interruptedExitCode;
  }
};

export const runHopperCli = async (
  options: RunHopperCliOptions = {}
): Promise<number> => {
  const version = options.version ?? pkg.version;
  const exitCodeHandoff = options.exitCodeHandoff ?? createRunExitCodeHandoff();

  const commands =
    options.commands ?? createDefaultCommands(exitCodeHandoff, version);

  const runUpdateCheck = options.runUpdateCheck ?? runPeriodicUpdateCheck;

  const writeStderr =
    options.writeStderr ??
    ((chunk: string) => {
      process.stderr.write(chunk);
    });

  let invokedCommandName: string | undefined;

  const commandTrackerPlugin = createPlugin({
    name: "hopper-command-tracker",
    beforeCommand: (context) => {
      invokedCommandName = context.command;
    },
  });

  const cli = await createCLI({
    name: HOPPER_CLI_NAME,
    version,
    description: pkg.description,
    plugins: [commandTrackerPlugin],
  });

  for (const command of commands) {
    cli.command(command);
  }

  try {
    await runCliWithExitCodePreservation(exitCodeHandoff, async () => {
      await cli.run(options.argv);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`CLI failed: ${message}\n`);
    process.exitCode = 1;

    return 1;
  }

  const exitCode = resolveExitCode(process.exitCode);

  if (invokedCommandName !== undefined && exitCode === 0) {
    const updateCheck = runUpdateCheck({
      currentVersion: version,
      commandName: invokedCommandName,
    });

    if (updateCheck.notice !== null) {
      writeStderr(`${updateCheck.notice}\n`);
    }
  }

  return exitCode;
};

const runMain = async (): Promise<void> => {
  if (process.env[INTERNAL_UPDATE_CHECK_ENV] === "1") {
    await refreshUpdateCheckCache();
    process.exit(0);
  }

  await runHopperCli();
};

if (import.meta.main) {
  await runMain();
}
