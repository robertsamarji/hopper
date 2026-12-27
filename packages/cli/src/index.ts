#!/usr/bin/env -S bun --no-env-file
import { createCLI } from "@bunli/core";
import {
  consumeInterruptedExitCode,
  createUpgradeCommand,
  flowCommand,
  HOPPER_CLI_NAME,
  initCommand,
  INTERNAL_UPDATE_CHECK_ENV,
  issueCommand,
  refreshUpdateCheckCache,
  resetInterruptedExitCode,
  runPeriodicUpdateCheck,
  setupCommand,
  uninstallCommand,
} from "@hopper/core";
import { logger } from "@hopper/utils";

import pkg from "../package.json" with { type: "json" };
import { interactiveRunsCommand } from "./commands/runs.tsx";

const getInvokedCommandName = (argv: readonly string[]): string | undefined => {
  for (const arg of argv) {
    if (!arg.startsWith("-")) {
      return arg;
    }
  }

  return undefined;
};

export const runCliWithExitCodePreservation = async (
  run: () => Promise<void>
): Promise<void> => {
  resetInterruptedExitCode();

  try {
    await run();
  } catch (error) {
    const interruptedExitCode = consumeInterruptedExitCode();

    if (interruptedExitCode !== null) {
      process.exitCode = interruptedExitCode;

      return;
    }

    throw error;
  }

  const interruptedExitCode = consumeInterruptedExitCode();

  if (interruptedExitCode !== null) {
    process.exitCode = interruptedExitCode;
  }
};

const runMain = async (): Promise<void> => {
  if (process.env[INTERNAL_UPDATE_CHECK_ENV] === "1") {
    await refreshUpdateCheckCache();
    process.exit(0);
  }

  const cli = await createCLI({
    name: HOPPER_CLI_NAME,
    version: pkg.version,
    description: pkg.description,
    plugins: [],
  });

  cli.command(setupCommand);

  cli.command(initCommand);

  cli.command(issueCommand);

  cli.command(flowCommand);

  cli.command(interactiveRunsCommand);

  cli.command(createUpgradeCommand(pkg.version));

  cli.command(uninstallCommand);

  try {
    await runCliWithExitCodePreservation(async () => {
      await cli.run();
    });
  } catch (error) {
    logger.error("CLI failed:", error);
    process.exit(1);
  }

  const updateCheck = runPeriodicUpdateCheck({
    currentVersion: pkg.version,
    commandName: getInvokedCommandName(process.argv.slice(2)),
  });

  if (updateCheck.notice !== null) {
    process.stderr.write(`${updateCheck.notice}\n`);
  }
};

if (import.meta.main) {
  await runMain();
}
